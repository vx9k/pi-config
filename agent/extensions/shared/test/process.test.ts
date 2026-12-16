import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_PROCESS_CONFIG,
  buildSystemdKillArgs,
  buildSystemdProbeArgs,
  buildSystemdScopeArgs,
  canUseSystemdUserScope,
  makeScopeUnit,
  parseProcessConfig,
  sanitizeUnitPart,
  terminateWithGrace,
} from "../process.ts";

test("process config defaults, validation and clamping", () => {
  assert.deepEqual(parseProcessConfig(undefined), DEFAULT_PROCESS_CONFIG);
  const cfg = parseProcessConfig({
    backend: "systemd",
    memoryMaxMb: 4096,
    cpuQuotaPercent: 250,
    tasksMax: 512,
    graceMs: 2000,
  });
  assert.deepEqual(cfg, {
    backend: "systemd",
    memoryMaxMb: 4096,
    cpuQuotaPercent: 250,
    tasksMax: 512,
    graceMs: 2000,
  });
  const fallback = parseProcessConfig({
    backend: "bogus",
    memoryMaxMb: -5,
    cpuQuotaPercent: "lots",
    tasksMax: 5_000_000,
    graceMs: 999_999,
  });
  assert.equal(fallback.backend, "auto");
  assert.equal(fallback.memoryMaxMb, 0);
  assert.equal(fallback.cpuQuotaPercent, 0);
  assert.equal(fallback.tasksMax, 1_000_000);
  assert.equal(fallback.graceMs, 30_000);
});

test("unit names are sanitized and scope args carry limits", () => {
  assert.equal(sanitizeUnitPart("LSP/C++ server!"), "lsp-c-server");
  assert.equal(sanitizeUnitPart("!!!"), "tool");
  const unit = makeScopeUnit("lsp-typescript", 1234, 7);
  assert.equal(unit, "pi-lsp-typescript-1234-7.scope");

  const args = buildSystemdScopeArgs({
    unit,
    description: "pi checks sandbox",
    config: { memoryMaxMb: 2048, cpuQuotaPercent: 150, tasksMax: 256, graceMs: 1500 },
    argv: ["/bin/bwrap", "--", "true"],
  });
  assert.deepEqual(args.slice(0, 5), [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    `--unit=${unit}`,
  ]);
  assert.ok(args.includes("MemoryMax=2048M"));
  assert.ok(args.includes("CPUQuota=150%"));
  assert.ok(args.includes("TasksMax=256"));
  assert.ok(args.includes("KillMode=control-group"));
  assert.ok(args.includes("TimeoutStopSec=2"));
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", "/bin/bwrap", "--", "true"]);

  const unlimited = buildSystemdScopeArgs({
    unit,
    config: { memoryMaxMb: 0, cpuQuotaPercent: 0, tasksMax: 0, graceMs: 0 },
    argv: ["true"],
  });
  assert.ok(!unlimited.some((a) => a.startsWith("MemoryMax=")));
  assert.ok(!unlimited.some((a) => a.startsWith("CPUQuota=")));
  assert.ok(!unlimited.some((a) => a.startsWith("TasksMax=")));
  assert.ok(unlimited.includes("TimeoutStopSec=1"));
  assert.throws(() => buildSystemdScopeArgs({ unit: "bad/unit", config: DEFAULT_PROCESS_CONFIG, argv: ["true"] }));
});

test("systemctl kill and probe args", () => {
  assert.deepEqual(buildSystemdKillArgs("pi-tool-1-1.scope", "SIGTERM"), [
    "--user",
    "kill",
    "--signal=SIGTERM",
    "--kill-whom=all",
    "pi-tool-1-1.scope",
  ]);
  assert.throws(() => buildSystemdKillArgs("bad unit", "SIGKILL"));
  assert.throws(() => buildSystemdKillArgs("pi-tool-1-1.scope", "TERM" as NodeJS.Signals));
  assert.deepEqual(buildSystemdProbeArgs("/bin/true"), [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "--",
    "/bin/true",
  ]);
});

test("systemd availability pre-check rejects private /tmp runtime dirs", () => {
  const all = { executableExists: () => true, pathExists: () => true };
  assert.equal(
    canUseSystemdUserScope({ XDG_RUNTIME_DIR: "/run/user/1000" }, all),
    true,
  );
  assert.equal(
    canUseSystemdUserScope({ XDG_RUNTIME_DIR: "/tmp/pi-runtime" }, all),
    false,
  );
  assert.equal(
    canUseSystemdUserScope({ XDG_RUNTIME_DIR: "/run/user/1000" }, { ...all, executableExists: (n) => n === "systemd-run" }),
    false,
  );
  const socketMissing = {
    executableExists: () => true,
    pathExists: (p: string) => !p.endsWith("/systemd/private") && !p.endsWith("/bus"),
  };
  assert.equal(canUseSystemdUserScope({ XDG_RUNTIME_DIR: "/run/user/1000" }, socketMissing), false);
  assert.equal(
    canUseSystemdUserScope(
      { XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      socketMissing,
    ),
    true,
  );
});

test("terminateWithGrace is graceful when the process exits on SIGTERM", async () => {
  const signals: NodeJS.Signals[] = [];
  const result = await terminateWithGrace({
    graceMs: 50,
    signalProcess: (sig) => signals.push(sig),
    waitExited: () => Promise.resolve(true),
  });
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(result.forced, false);
});

test("terminateWithGrace escalates to SIGKILL for the group and systemd unit", async () => {
  const signals: NodeJS.Signals[] = [];
  const unitSignals: NodeJS.Signals[] = [];
  const result = await terminateWithGrace({
    graceMs: 10,
    signalProcess: (sig) => signals.push(sig),
    signalUnit: (sig) => unitSignals.push(sig),
    waitExited: () => Promise.resolve(signals.includes("SIGKILL")),
  });
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(unitSignals, ["SIGTERM", "SIGKILL"]);
  assert.equal(result.forced, true);
});

test("terminateWithGrace ignores already-gone errors and zero grace", async () => {
  const signals: NodeJS.Signals[] = [];
  const result = await terminateWithGrace({
    graceMs: 0,
    signalProcess: (sig) => {
      signals.push(sig);
      if (sig === "SIGTERM") throw new Error("ESRCH");
    },
    waitExited: () => Promise.resolve(true),
  });
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(result.forced, true);
});

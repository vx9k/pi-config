// toolchains.ts — host toolchain passthrough for sandboxed processes.
//
// The sandbox home is a private tmpfs, so a rustup-backed `cargo` used to
// download the whole toolchain again on every command (`/usr/bin/cargo` is a
// rustup proxy and `~/.rustup` was empty). This module plans what to reuse from
// the host instead:
//
//   • read-only mounts for toolchains that already exist on the host
//     (`~/.rustup`, `~/.nvm`, `~/.pyenv`, `~/.ghcup`, …), and
//   • a persistent, sandbox-owned home for caches (`~/.cargo/registry`,
//     `~/.cache`, `node_modules` caches, …) so downloads happen once.
//
// These mounts belong to the *process* sandbox only: they are not added to the
// permission policy, so the file tools still deny-by-default. Pure Node (no pi
// imports) so `node --test` can import it.

import { posix } from "node:path";
import type { PlatformInfo } from "./platform.ts";

export interface ToolchainsSettings {
  /** Mount existing host toolchains read-only into sandboxed processes. */
  enabled: boolean;
  /** Extra host roots to mount read-only (already expanded by the caller). */
  extraReadOnly: readonly string[];
}

export interface ToolchainMount {
  /** Host tree bound read-only into the process sandbox. */
  source: string;
  /** Path where the sandbox sees it (differs from source for install-target bin dirs). */
  destination: string;
}

export interface ToolchainPlan {
  mounts: ToolchainMount[];
  env: [string, string][];
  /** Bin directories prepended to the sandbox PATH, highest priority first. */
  path: string[];
  /** Sandbox-visible HOME when a Linux sandbox home replaces the private tmpfs. */
  home?: string | undefined;
  /** Host directory bound at `home` (Linux). */
  homeMount?: string | undefined;
  /** Host directory of the sandbox home (Seatbelt writable root on macOS). */
  stateDir?: string | undefined;
  /** Human-readable names of the detected toolchains (for `/sandbox status`). */
  detected: string[];
}

export interface PlanToolchainsOptions {
  platform: PlatformInfo;
  /** Host home directory (for `~` defaults and host env vars). */
  home: string;
  /** Host path of the sandbox home (session temp dir or persistent state). */
  stateHome?: string | undefined;
  settings: ToolchainsSettings;
  exists: (path: string) => boolean;
  /** Directory listing that returns an empty array when the path is unreadable. */
  readdir: (path: string) => readonly string[];
}

/** Sandbox root for host bin directories that must not shadow install targets. */
export const SANDBOX_TOOLCHAIN_BIN_ROOT = "/run/pi-toolchains";

function envValue(platform: PlatformInfo, name: string): string | undefined {
  const value = platform.env[name];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Newest first, enough ordering for nvm version directory names. */
function compareVersionsDesc(a: string, b: string): number {
  const split = (value: string): number[] =>
    value.split(/[.-]/).map((part) => Number.parseInt(part.replace(/^\D+/, ""), 10) || 0);
  const left = split(a);
  const right = split(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (right[index] ?? 0) - (left[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

/**
 * Plan read-only host toolchain mounts, PATH/env entries, and the persistent
 * home. Windows policy mode cannot bind mounts, so it gets an empty plan.
 */
export function planToolchains(options: PlanToolchainsOptions): ToolchainPlan {
  const plan: ToolchainPlan = { mounts: [], env: [], path: [], detected: [] };
  const { platform, home, settings } = options;
  if (!settings.enabled || platform.isWindows) return plan;

  const mounted = new Set<string>();
  const detected = new Set<string>();
  const mount = (source: string, destination = source): void => {
    if (source === "" || mounted.has(destination) || !options.exists(source)) return;
    mounted.add(destination);
    plan.mounts.push({ source, destination });
  };
  const bin = (path: string): void => {
    if (path !== "" && !plan.path.includes(path)) plan.path.push(path);
  };
  const env = (key: string, value: string): void => {
    if (!plan.env.some(([existing]) => existing === key)) plan.env.push([key, value]);
  };
  const binMount = (source: string, name: string): void => {
    const destination = platform.isLinux ? posix.join(SANDBOX_TOOLCHAIN_BIN_ROOT, name) : source;
    mount(source, destination);
    bin(destination);
  };
  const hit = (name: string): void => {
    detected.add(name);
  };

  // A sandbox-owned home (session temp dir or persistent state) replaces the
  // private tmpfs on Linux: the host HOME path stays, the directory is bound
  // there, so `~` and the mounted git/ssh dotfiles keep working. macOS keeps
  // the real HOME (Seatbelt allows only granted roots) and points cache env
  // vars at the state directory instead.
  if (options.stateHome !== undefined) {
    plan.stateDir = options.stateHome;
    if (platform.isLinux) {
      plan.home = home;
      plan.homeMount = options.stateHome;
    }
  }

  // Rust: the rustup home holds the toolchains; the cargo home is the install
  // target, so only its `bin` directory is exposed (read-only, on PATH) and
  // `CARGO_HOME` stays inside the sandbox home.
  const rustupHome = envValue(platform, "RUSTUP_HOME") ?? posix.join(home, ".rustup");
  if (options.exists(rustupHome)) {
    mount(rustupHome);
    env("RUSTUP_HOME", rustupHome);
    hit("rust");
  }
  const cargoHome = envValue(platform, "CARGO_HOME") ?? posix.join(home, ".cargo");
  binMount(posix.join(cargoHome, "bin"), "cargo-bin");

  // macOS cache env: HOME stays the real home, so route writable caches into
  // the sandbox state directory (the Seatbelt profile allows it).
  if (!platform.isLinux && options.stateHome !== undefined) {
    const stateDir = options.stateHome;
    env("CARGO_HOME", posix.join(stateDir, ".cargo"));
    env("RUSTUP_HOME", posix.join(stateDir, ".rustup"));
    env("XDG_CACHE_HOME", posix.join(stateDir, ".cache"));
    env("npm_config_cache", posix.join(stateDir, ".npm"));
    env("PIP_CACHE_DIR", posix.join(stateDir, ".cache", "pip"));
    env("UV_CACHE_DIR", posix.join(stateDir, ".cache", "uv"));
    env("GOCACHE", posix.join(stateDir, ".cache", "go-build"));
    env("GOMODCACHE", posix.join(stateDir, ".go", "pkg", "mod"));
    env("GRADLE_USER_HOME", posix.join(stateDir, ".gradle"));
    env("NUGET_PACKAGES", posix.join(stateDir, ".nuget", "packages"));
    env("CCACHE_DIR", posix.join(stateDir, ".cache", "ccache"));
    env("DENO_DIR", posix.join(stateDir, ".cache", "deno"));
  }

  // Node.js version managers and runtimes.
  const nvmDir = envValue(platform, "NVM_DIR") ?? posix.join(home, ".nvm");
  if (options.exists(nvmDir)) {
    mount(nvmDir);
    env("NVM_DIR", nvmDir);
    const versionsDir = posix.join(nvmDir, "versions", "node");
    const newest = options
      .readdir(versionsDir)
      .filter((name) => options.exists(posix.join(versionsDir, name, "bin", "node")))
      .sort(compareVersionsDesc)[0];
    if (newest !== undefined) bin(posix.join(versionsDir, newest, "bin"));
    hit("node");
  }
  const voltaHome = envValue(platform, "VOLTA_HOME") ?? posix.join(home, ".volta");
  if (options.exists(voltaHome)) {
    mount(voltaHome);
    env("VOLTA_HOME", voltaHome);
    bin(posix.join(voltaHome, "bin"));
    hit("node");
  }
  const bunInstall = envValue(platform, "BUN_INSTALL") ?? posix.join(home, ".bun");
  if (options.exists(bunInstall)) {
    mount(bunInstall);
    env("BUN_INSTALL", bunInstall);
    bin(posix.join(bunInstall, "bin"));
    hit("bun");
  }
  const denoInstall = envValue(platform, "DENO_INSTALL") ?? posix.join(home, ".deno");
  if (options.exists(denoInstall)) {
    mount(denoInstall);
    env("DENO_INSTALL", denoInstall);
    bin(posix.join(denoInstall, "bin"));
    hit("deno");
  }

  // Python, including user installs.
  const pyenvRoot = envValue(platform, "PYENV_ROOT") ?? posix.join(home, ".pyenv");
  if (options.exists(pyenvRoot)) {
    mount(pyenvRoot);
    env("PYENV_ROOT", pyenvRoot);
    bin(posix.join(pyenvRoot, "shims"));
    bin(posix.join(pyenvRoot, "bin"));
    hit("python");
  }
  binMount(posix.join(home, ".local", "bin"), "local-bin");

  // Go: `go install` writes to GOPATH/bin, so the host bin is a separate mount.
  const goPathRaw = envValue(platform, "GOPATH") ?? posix.join(home, "go");
  const goPath = goPathRaw.split(":")[0] ?? goPathRaw;
  binMount(posix.join(goPath, "bin"), "go-bin");
  if (options.exists("/usr/local/go/bin")) bin("/usr/local/go/bin");

  // Haskell, JVM, Ruby, OCaml, .NET, asdf/mise.
  const ghcupPrefix = envValue(platform, "GHCUP_INSTALL_BASE_PREFIX");
  const ghcupDir = posix.join(ghcupPrefix ?? home, ".ghcup");
  if (options.exists(ghcupDir)) {
    mount(ghcupDir);
    if (ghcupPrefix !== undefined) env("GHCUP_INSTALL_BASE_PREFIX", ghcupPrefix);
    bin(posix.join(ghcupDir, "bin"));
    hit("haskell");
  }
  const sdkmanDir = envValue(platform, "SDKMAN_DIR") ?? posix.join(home, ".sdkman");
  if (options.exists(sdkmanDir)) {
    mount(sdkmanDir);
    env("SDKMAN_DIR", sdkmanDir);
    for (const candidate of options.readdir(posix.join(sdkmanDir, "candidates"))) {
      const currentBin = posix.join(sdkmanDir, "candidates", candidate, "current", "bin");
      if (options.exists(currentBin)) bin(currentBin);
    }
    hit("java");
  }
  const rbenvRoot = envValue(platform, "RBENV_ROOT") ?? posix.join(home, ".rbenv");
  if (options.exists(rbenvRoot)) {
    mount(rbenvRoot);
    env("RBENV_ROOT", rbenvRoot);
    bin(posix.join(rbenvRoot, "shims"));
    hit("ruby");
  }
  const opamRoot = envValue(platform, "OPAMROOT") ?? posix.join(home, ".opam");
  if (options.exists(opamRoot)) {
    mount(opamRoot);
    env("OPAMROOT", opamRoot);
    bin(posix.join(opamRoot, "default", "bin"));
    hit("ocaml");
  }
  const dotnetRoot = envValue(platform, "DOTNET_ROOT") ?? posix.join(home, ".dotnet");
  if (options.exists(dotnetRoot)) {
    mount(dotnetRoot);
    env("DOTNET_ROOT", dotnetRoot);
    bin(dotnetRoot);
    hit("dotnet");
  }
  const asdfData = envValue(platform, "ASDF_DATA_DIR") ?? posix.join(home, ".asdf");
  if (options.exists(asdfData)) {
    mount(asdfData);
    env("ASDF_DATA_DIR", asdfData);
    bin(posix.join(asdfData, "shims"));
    hit("asdf");
  }
  const miseData = posix.join(home, ".local", "share", "mise");
  if (options.exists(miseData)) {
    mount(miseData);
    env("MISE_DATA_DIR", miseData);
    bin(posix.join(miseData, "shims"));
    hit("mise");
  }

  // User additions are mounted at the same path; env is intentionally not
  // guessed for them.
  for (const source of settings.extraReadOnly) mount(source.trim());

  // Sandbox-installed tools come after the host ones so a sandbox `cargo
  // install` or `pip --user` never shadows a host toolchain by accident.
  const installHome = plan.home ?? plan.stateDir;
  if (installHome !== undefined) {
    for (const dir of [".local/bin", ".cargo/bin", "go/bin", ".bun/bin"]) bin(posix.join(installHome, dir));
  }

  plan.detected = [...detected];
  return plan;
}

#!/usr/bin/env node
// net-bridge.mjs — tiny helper run inside the isolated sandbox network namespace.
//
// Modes:
//   proxy <hostUnixSocket> <loopbackPort> -- <command...> [args...]
//     Starts a loopback TCP listener whose connections are bridged to the
//     host-side allowlist proxy over a Unix socket, then runs the command.
//   ssh-proxy <hostUnixSocket> <host> <port>
//     OpenSSH ProxyCommand helper: sends HTTP CONNECT through the host proxy
//     and pipes stdin/stdout.
import net from "node:net";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);

function fail(message) {
  process.stderr.write(`net-bridge: ${message}\n`);
  process.exit(1);
}

async function runProxyMode() {
  const socketPath = args[1];
  const portText = args[2];
  const sep = args.indexOf("--");
  if (!socketPath || !portText || sep < 0 || sep + 1 >= args.length) {
    fail("usage: proxy <socket> <port> -- <command...>");
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail(`invalid port: ${portText}`);
  const command = args.slice(sep + 1);

  const server = net.createServer((client) => {
    const upstream = net.connect(socketPath);
    const destroyBoth = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", destroyBoth);
    upstream.on("error", () => {
      if (!client.destroyed) {
        client.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
      destroyBoth();
    });
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  server.on("error", (err) => {
    process.stderr.write(`net-bridge: listener failed: ${err.message}\n`);
    process.exit(1);
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));

  const child = spawn(command[0], command.slice(1), {
    stdio: ["inherit", "inherit", "inherit"],
    env: process.env,
  });
  let shuttingDown = false;
  const forwardSignal = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      child.kill(signal);
    } catch {
      // child already gone
    }
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => forwardSignal(signal));
  }
  child.on("error", (err) => {
    process.stderr.write(`net-bridge: failed to spawn: ${err.message}\n`);
    server.close();
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    server.close();
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 1);
    }
  });
}

async function runSshProxyMode() {
  const socketPath = args[1];
  const host = args[2];
  const port = Number(args[3]);
  if (!socketPath || !host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    fail("usage: ssh-proxy <socket> <host> <port>");
  }
  const socket = net.connect(socketPath);
  let buffered = Buffer.alloc(0);
  let connected = false;
  socket.on("error", (err) => {
    process.stderr.write(`net-bridge: proxy connection failed: ${err.message}\n`);
    process.exit(1);
  });
  socket.on("close", () => {
    if (!connected) process.exit(1);
  });
  socket.on("connect", () => {
    socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
  });
  const onData = (chunk) => {
    if (connected) return;
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf("\r\n\r\n");
    if (end < 0) return;
    socket.off("data", onData);
    const header = buffered.subarray(0, end).toString("utf8");
    const rest = buffered.subarray(end + 4);
    const status = header.split("\r\n")[0] ?? "";
    if (!/^HTTP\/1\.[01]\s+200\b/.test(status)) {
      process.stderr.write(`net-bridge: proxy CONNECT failed: ${status}\n`);
      socket.destroy();
      process.exit(1);
    }
    connected = true;
    if (rest.length > 0) process.stdout.write(rest);
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
    process.stdin.on("error", () => socket.destroy());
    socket.on("close", () => process.exit(0));
  };
  socket.on("data", onData);
}

if (args[0] === "proxy") {
  await runProxyMode();
} else if (args[0] === "ssh-proxy") {
  await runSshProxyMode();
} else {
  fail("unknown mode (expected proxy or ssh-proxy)");
}

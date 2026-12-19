import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import os from "node:os";
import { dirname, join } from "node:path";
import type { VerifiedAcpxCommandLease, VerifiedAcpxSandboxLaunch } from "./installation-integrity.js";

export const LOCAL_SANDBOX_ENV = "PAPERCLIP_RUNNER_LOCAL_SANDBOX";

const BWRAP_PATH = "/usr/bin/bwrap";
const PROXY_PORT = 31_337;
const PROVIDER_HOSTS: Readonly<Record<string, readonly string[]>> = { claude: ["api.anthropic.com:443"] };
const SYSTEM_READ_PATHS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/ssl", "/etc/ca-certificates",
  "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/localtime"];

export function localSandboxRequested(environment: NodeJS.ProcessEnv | undefined): boolean {
  const raw = environment?.[LOCAL_SANDBOX_ENV];
  if (raw === undefined || raw === "") return false;
  if (raw !== "1") throw new Error("local_sandbox_policy_invalid: the local sandbox policy must be 1");
  return true;
}

const BRIDGE_SOURCE = `
const fs = require("node:fs");
const net = require("node:net");
const { spawn } = require("node:child_process");
const [socketPath, fdCount, executable, ...args] = process.argv.slice(1);
const stdio = Array.from({ length: Number(fdCount) }, (_, fd) => fd);
const hostDirectories = stdio.slice(3).filter((fd) => { try { return fs.fstatSync(fd).isDirectory(); } catch { return false; } });
const reopened = hostDirectories.map((fd) => {
  const host = fs.fstatSync(fd);
  const inside = fs.openSync(fs.readlinkSync("/proc/self/fd/" + fd), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const check = fs.fstatSync(inside);
  if (check.dev !== host.dev || check.ino !== host.ino) throw new Error("local_sandbox_directory_mismatch");
  fs.closeSync(fd);
  stdio[fd] = inside;
  return inside;
});
const server = net.createServer((client) => {
  const upstream = net.connect(socketPath);
  client.pipe(upstream).pipe(client);
  const close = () => { client.destroy(); upstream.destroy(); };
  client.on("error", close); upstream.on("error", close);
});
server.listen(${PROXY_PORT}, "127.0.0.1", () => {
  const child = spawn(executable, args, { stdio, env: process.env });
  for (const fd of reopened) fs.closeSync(fd);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => {
    server.close();
    if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1);
  });
});`;

function startAllowlistProxy(socketPath: string, allowed: ReadonlySet<string>) {
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    if (sockets.has(socket)) return;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => socket.destroy());
  };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    track(request.socket);
    let target: URL;
    try {
      target = new URL(request.url ?? "");
    } catch {
      response.writeHead(400).end();
      return;
    }
    const port = target.port || (target.protocol === "https:" ? "443" : "80");
    if (target.protocol !== "http:" || !allowed.has(`${target.hostname.toLowerCase()}:${port}`)) {
      response.writeHead(403).end();
      return;
    }
    const headers = { ...request.headers };
    for (const name of Object.keys(headers)) if (name.startsWith("proxy-")) delete headers[name];
    const upstream = httpRequest({
      host: target.hostname, port: Number(port), method: request.method,
      path: `${target.pathname}${target.search}`, headers,
    }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.rawHeaders);
      reply.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
    track(client);
    const [host, port] = (request.url ?? "").toLowerCase().split(":");
    if (!host || !port || !allowed.has(`${host}:${port}`)) {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = connect({ host, port: Number(port) }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    track(upstream);
    upstream.on("error", () => client.destroy());
  });
  return new Promise<{ close(): Promise<void> }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve({
      close: () => new Promise((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
    }));
  });
}

function bindArgs(flag: "--ro-bind" | "--bind", paths: readonly string[]): string[] {
  return [...new Set(paths)].filter((path) => existsSync(path)).flatMap((path) => [flag, path, path]);
}

export async function openLocalSandbox(input: {
  agent: string;
  writablePaths: readonly string[];
  readablePaths?: readonly string[];
  toolBridgeUrl?: string | null;
}): Promise<VerifiedAcpxSandboxLaunch & { close(): Promise<void> }> {
  if (process.platform !== "linux" || !existsSync(BWRAP_PATH)) {
    throw new Error("local_sandbox_unavailable: a low-trust local run requires bubblewrap (/usr/bin/bwrap) on Linux");
  }
  const providerHosts = PROVIDER_HOSTS[input.agent];
  if (!providerHosts) throw new Error(`local_sandbox_unsupported: the local sandbox does not support ${input.agent}`);
  const allowed = new Set(providerHosts);
  if (input.toolBridgeUrl) {
    const bridge = new URL(input.toolBridgeUrl);
    allowed.add(`${bridge.hostname}:${bridge.port || (bridge.protocol === "https:" ? "443" : "80")}`);
  }
  const directory = await mkdtemp(join(os.tmpdir(), "paperclip-sandbox-"));
  const socketPath = join(directory, "proxy.sock");
  const runtimeDirectory = join(directory, "runtime");
  const proxy = await startAllowlistProxy(socketPath, allowed).catch(async (error) => {
    await rm(directory, { recursive: true, force: true });
    throw error;
  });
  const args = [
    "--die-with-parent", "--new-session", "--unshare-all", "--cap-drop", "ALL",
    ...bindArgs("--ro-bind", [...SYSTEM_READ_PATHS, ...(input.readablePaths ?? [])]),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    ...bindArgs("--bind", [directory, ...input.writablePaths]),
  ];
  return {
    command: BWRAP_PATH,
    runtime(executable: string): string {
      if (!/^\/proc\/self\/fd\/[0-9]+$/.test(executable)) return realpathSync(executable);
      const copy = join(runtimeDirectory, "node");
      if (!existsSync(copy)) {
        mkdirSync(runtimeDirectory, { mode: 0o700 });
        writeFileSync(copy, readFileSync(executable), { mode: 0o500 });
        chmodSync(copy, 0o500);
      }
      return copy;
    },
    args: (fdCount: number, readablePaths: readonly string[], runtimeExecutable: string) => [
      ...args, ...bindArgs("--ro-bind", [...readablePaths, dirname(runtimeExecutable)]),
      "--", runtimeExecutable, "-e", BRIDGE_SOURCE, socketPath, String(fdCount),
    ],
    env: {
      HTTP_PROXY: `http://127.0.0.1:${PROXY_PORT}`, HTTPS_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
      http_proxy: `http://127.0.0.1:${PROXY_PORT}`, https_proxy: `http://127.0.0.1:${PROXY_PORT}`,
      NO_PROXY: "", no_proxy: "", ALL_PROXY: "", all_proxy: "",
    },
    async close() {
      await proxy.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export function withLocalSandbox(
  command: VerifiedAcpxCommandLease,
  sandbox: VerifiedAcpxSandboxLaunch & { close(): Promise<void> },
): VerifiedAcpxCommandLease {
  return {
    spawn: (args, options, lifetime) => command.spawn(args, options, lifetime, sandbox),
    async close() {
      try {
        await command.close();
      } finally {
        await sandbox.close();
      }
    },
  };
}

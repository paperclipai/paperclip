import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { Agent as HttpAgent, type ClientRequest, createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, type Socket } from "node:net";
import os, { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { CERTIFICATE_ENVIRONMENT_KEYS } from "../../configured-environment.js";
import { absoluteRoots, gitFilesystemRoots, usesExternalRunnerSandbox } from "../../sandbox-roots.js";
import { codexNetworkAccess, codexNetworkReadOnlyRoots } from "../codex/codex-security-config.js";
import { stdioMcpLaunchBindings } from "../stdio-mcp.js";
import type { VerifiedAcpxCommandLease, VerifiedAcpxSandboxLaunch } from "./installation-integrity.js";

const BWRAP_PATH = "/usr/bin/bwrap";
/** The loopback port inside a network-off sandbox where the bridge relays to the allowlist proxy. */
const PROXY_PORT = 31_337;
const ANTHROPIC_API = "api.anthropic.com:443";
/** The values for which Claude Code turns a CLAUDE_CODE_USE_* switch on. */
const CLAUDE_TRUE_VALUES = ["1", "true", "yes", "on"];
const SYSTEM_READ_PATHS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/ssl", "/etc/ca-certificates",
  // localhost resolves through /etc/hosts with or without network access.
  "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/localtime", "/etc/hosts"];
/** Name resolution happens inside the sandbox only when it shares the host network. */
const NETWORK_READ_PATHS = ["/etc/resolv.conf", "/etc/host.conf", "/etc/gai.conf", "/run/systemd/resolve"];
const SANDBOX_FLAGS = ["--die-with-parent", "--new-session", "--unshare-all",
  "--unshare-user", "--disable-userns", "--cap-drop", "ALL"];

/**
 * Claude through ACPX runs inside bubblewrap on Linux, as Codex runs its commands
 * inside its own sandbox. A Runner that is already inside an external sandbox keeps
 * that boundary instead.
 */
export function claudeSandboxRequired(agent: string, environment: NodeJS.ProcessEnv | undefined): boolean {
  return agent === "claude" && process.platform === "linux" && !usesExternalRunnerSandbox(environment ?? {});
}

const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const SANDBOX_FORWARDED_SIGNALS = new Set<number>(FORWARDED_SIGNALS.map((signal) => osConstants.signals[signal]));

// Reopens inherited host directory descriptors inside the sandbox, so /proc/<pid>/fd
// cannot reach host directories, then starts Claude. Without Runner network access it
// first relays a loopback port to the allowlist proxy's socket.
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
  if (check.dev !== host.dev || check.ino !== host.ino) throw new Error("claude_sandbox_directory_mismatch");
  fs.closeSync(fd);
  stdio[fd] = inside;
  return inside;
});
const start = () => {
  // The guardian leads its own process group, as it does outside the sandbox.
  const child = spawn(executable, args, { stdio, env: process.env, detached: true });
  for (const fd of reopened) fs.closeSync(fd);
  // Keep no copy of the guardian's pipes and fences: their EOF is the guardian's proof.
  for (let fd = 3; fd < stdio.length; fd++) {
    if (!hostDirectories.includes(fd)) { try { fs.closeSync(fd); } catch {} }
  }
  const forwarded = ${JSON.stringify(FORWARDED_SIGNALS)};
  for (const signal of forwarded) process.on(signal, () => { try { child.kill(signal); } catch {} });
  child.on("exit", (code, signal) => {
    for (const name of forwarded) process.removeAllListeners(name);
    if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1);
  });
};
if (!socketPath) start();
else {
  const server = net.createServer((client) => {
    const upstream = net.connect(socketPath);
    client.pipe(upstream).pipe(client);
    const close = () => { client.destroy(); upstream.destroy(); };
    client.on("error", close); upstream.on("error", close);
  });
  server.listen(${PROXY_PORT}, "127.0.0.1", start);
}`;

function parsedUrl(value: string, setting: string): URL {
  const parsed = URL.parse(value);
  if (parsed === null || !["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error(`claude_sandbox_invalid_url: ${setting} is not an http or https URL`);
  }
  return parsed;
}

/** How the allowlist names a URL's endpoint: lowercase host, with brackets for IPv6, and port. */
function allowKey(url: URL): string {
  return `${url.hostname.toLowerCase()}:${urlPort(url)}`;
}

type UpstreamProxy = { http: URL | null; https: URL | null; bypass(host: string, port: number): boolean };

/** The proxy the Runner host itself uses, from the launch environment, so allowed traffic still leaves the host the usual way. */
function hostUpstreamProxy(environment: NodeJS.ProcessEnv): UpstreamProxy {
  const setting = (...names: string[]) => names.map((name) => environment[name]?.trim()).find(Boolean);
  // As curl does, a proxy given as host:port is an http:// proxy. Other schemes, such as
  // socks5://, are not supported, so allowed traffic then connects directly.
  const proxy = (name: string, value: string | undefined) => {
    if (!value) return null;
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value)?.[1]?.toLowerCase();
    if (scheme !== undefined && scheme !== "http" && scheme !== "https") return null;
    const url = parsedUrl(scheme === undefined ? `http://${value}` : value, name);
    // Decoded now, so bad credentials fail the launch rather than a later request.
    try { proxyAuthorization(url); } catch { throw new Error(`claude_sandbox_invalid_url: ${name} has malformed credentials`); }
    return url;
  };
  const http = proxy("HTTP_PROXY", setting("http_proxy", "HTTP_PROXY"));
  // As curl and Node do, HTTP_PROXY carries only plain HTTP.
  const https = proxy("HTTPS_PROXY", setting("https_proxy", "HTTPS_PROXY"));
  // Each NO_PROXY entry is a host, domain suffix or "*", with an optional port as curl allows.
  const exclusions = (setting("no_proxy", "NO_PROXY") ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean)
    .map((entry) => {
      const [, host = entry, port] = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(entry) ?? [];
      return { name: dialHost(host).replace(/^\*?\./, ""), port: port === undefined ? undefined : Number(port) };
    });
  return {
    http,
    https,
    bypass(host, port) {
      const name = dialHost(host).toLowerCase();
      if (name === "localhost" || name === "::1" || name.startsWith("127.")) return true;
      return exclusions.some((entry) => (entry.port === undefined || entry.port === port)
        && (entry.name === "*" || name === entry.name || name.endsWith(`.${entry.name}`)));
    },
  };
}

function proxyAuthorization(proxy: URL): Record<string, string> {
  if (!proxy.username) return {};
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return { "proxy-authorization": `Basic ${Buffer.from(credentials).toString("base64")}` };
}

/** A URL hostname as node:net dials it: an IPv6 address without its brackets. */
function dialHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "");
}

function urlPort(url: URL): number {
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

/** Tunnels the client to host:port, through the host's own proxy when it has one. */
function openTunnel(upstream: UpstreamProxy, host: string, port: number, client: Socket, head: Buffer): void {
  const established = (socket: Socket, received?: Buffer) => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (received?.length) client.write(received);
    if (head.length) socket.write(head);
    client.pipe(socket).pipe(client);
    socket.on("error", () => client.destroy()).on("close", () => client.destroy());
    client.on("close", () => socket.destroy());
  };
  const proxy = upstream.https;
  if (proxy === null || upstream.bypass(host, port)) {
    const socket = connect({ host: dialHost(host), port }, () => established(socket));
    socket.on("error", () => client.destroy());
    client.on("close", () => socket.destroy());
    return;
  }
  const authority = `${host}:${port}`;
  const request = (proxy.protocol === "https:" ? httpsRequest : httpRequest)({
    method: "CONNECT", host: dialHost(proxy.hostname), port: urlPort(proxy), path: authority, agent: false,
    headers: { host: authority, ...proxyAuthorization(proxy) },
  });
  request.on("connect", (reply: IncomingMessage, socket: Socket, received: Buffer) => {
    if (reply.statusCode === 200) established(socket, received);
    else { socket.destroy(); client.destroy(); }
  }).on("error", () => client.destroy()).end();
  client.on("close", () => request.destroy());
}

/**
 * An HTTP proxy on a Unix socket that reaches only the allowed host:port pairs:
 * CONNECT tunnels for HTTPS, plain forwarding for HTTP. Allowed traffic leaves
 * through the host's own proxy when the launch environment names one.
 */
function startAllowlistProxy(socketPath: string, allowed: ReadonlySet<string>, upstream: UpstreamProxy): Promise<{ close(): Promise<void> }> {
  // Node's own proxy agent carries plain HTTP through the host's HTTP_PROXY, with its credentials.
  const httpAgent = upstream.http === null ? undefined : new HttpAgent({ proxyEnv: { HTTP_PROXY: upstream.http.href } });
  const sockets = new Set<Socket>();
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const target = URL.parse(request.url ?? "");
    if (target === null) {
      response.writeHead(400).end();
      return;
    }
    if (target.protocol !== "http:" || !allowed.has(allowKey(target))) {
      response.writeHead(403).end();
      return;
    }
    const headers = { ...request.headers };
    // Node sets Host from the target, and refuses a request whose Host names another authority.
    for (const name of Object.keys(headers)) if (name === "host" || name.startsWith("proxy-")) delete headers[name];
    let forwarded: ClientRequest;
    try {
      forwarded = httpRequest(target, { method: request.method, headers, agent: upstream.bypass(target.hostname, urlPort(target)) ? undefined : httpAgent }, (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.rawHeaders);
        reply.pipe(response);
      });
    } catch {
      // Node checks some request values as it builds the request; a bad one must not stop the Runner.
      response.writeHead(400).end();
      return;
    }
    forwarded.on("error", () => response.destroy());
    response.on("close", () => forwarded.destroy());
    request.pipe(forwarded);
  });
  server.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
    // A scheme with no default port keeps every port, and an IPv6 host keeps its brackets as in the allowlist.
    const target = URL.parse(`x://${request.url ?? ""}`);
    if (target === null || !target.port || !allowed.has(allowKey(target))) {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    openTunnel(upstream, target.hostname.toLowerCase(), urlPort(target), client, head);
  });
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => socket.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve({
      close: () => new Promise((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
    }));
  });
}

/** The absolute paths among these, each followed by its resolved target. */
function withRealPaths(paths: readonly unknown[]): string[] {
  return absoluteRoots(paths).flatMap((path) => [path, realOrSelf(path)]);
}

function realOrSelf(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * Binds parents before children, so each folder keeps its own mode whatever its
 * parent's is. A folder listed both ways is writable. A read-only folder is bound
 * read-only again under every writable folder it can be reached through.
 */
function nestedBindArgs(read: readonly unknown[], write: readonly unknown[]): string[] {
  const modes = new Map<string, "--ro-bind" | "--bind">();
  for (const path of absoluteRoots(read)) modes.set(path, "--ro-bind");
  const writeRoots = absoluteRoots(write);
  for (const path of writeRoots) modes.set(path, "--bind");
  const writable = writeRoots.map((path) => [path, realOrSelf(path)] as const);
  for (const [path, flag] of [...modes]) {
    if (flag !== "--ro-bind") continue;
    const real = realOrSelf(path);
    for (const [alias, target] of writable) {
      if (!real.startsWith(`${target}/`)) continue;
      const dest = alias + real.slice(target.length);
      if (!modes.has(dest)) modes.set(dest, "--ro-bind");
    }
  }
  return [...modes].filter(([path]) => existsSync(path))
    .sort(([a], [b]) => a.split("/").length - b.split("/").length)
    .flatMap(([path, flag]) => [flag, path, path]);
}

/** The folders a sandboxed Claude may read and write, beyond the run's own directories. */
function claudeSandboxEnvironmentRoots(environment: NodeJS.ProcessEnv, readOnly: boolean): { read: string[]; write: unknown[] } {
  const git = gitFilesystemRoots(environment);
  const network = codexNetworkAccess(environment);
  // A read-only task starts no stdio MCP servers, and reads Git metadata without changing it.
  const mcp = readOnly ? [] : stdioMcpLaunchBindings(environment);
  return {
    read: withRealPaths([
      ...(network ? NETWORK_READ_PATHS : []), ...codexNetworkReadOnlyRoots(environment), ...git.read, ...(readOnly ? git.write : []), environment.PAPERCLIP_GITHUB_LAUNCHER_DIR,
      ...CERTIFICATE_ENVIRONMENT_KEYS.map((key) => environment[key]),
      environment.PAPERCLIP_NATIVE_MCP_PROXY ? dirname(environment.PAPERCLIP_NATIVE_MCP_PROXY) : undefined,
      // Claude starts the assigned stdio MCP servers through the proxy, inside the sandbox.
      ...mcp.map((binding) => dirname(binding.command)),
    ]),
    write: [
      ...(readOnly ? [] : git.write),
      environment.PAPERCLIP_GITHUB_BROKER_TOKEN ? environment.GH_CONFIG_DIR : undefined,
      // The proxy locks each MCP server's socket with a file beside it.
      ...mcp.map((binding) => dirname(binding.serialResource)),
    ],
  };
}

/** Arguments every sandbox starts with, before its own folders. */
function baseArgs(networkAccess: boolean): string[] {
  return [...SANDBOX_FLAGS, ...(networkAccess ? ["--share-net"] : []), ...SYSTEM_READ_PATHS.filter((path) => existsSync(path)).flatMap((path) => ["--ro-bind", path, path]),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"];
}

async function probeSandbox(networkAccess: boolean): Promise<string | null> {
  if (!existsSync(BWRAP_PATH)) return "Claude on the Paperclip Runner requires bubblewrap (/usr/bin/bwrap) on Linux";
  const probe = await new Promise<{ status: number | null; stderr: string; error?: Error }>((resolve) => {
    const child = spawn(BWRAP_PATH, [...baseArgs(networkAccess), "--", "/usr/bin/true"],
      { stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => resolve({ status: null, stderr, error }));
    child.once("close", (status) => resolve({ status, stderr }));
  });
  if (probe.status === 0) return null;
  return `bubblewrap cannot start the Claude sandbox here: ${(probe.stderr || probe.error?.message || `exit ${probe.status}`).trim()}`;
}

const sandboxProbes = new Map<boolean, Promise<string | null>>();

/**
 * Why bubblewrap cannot start this sandbox here, with or without the host network,
 * or null if it can. Concurrent callers share one probe; a failure is probed again next time.
 */
function sandboxUnavailableReason(networkAccess: boolean): Promise<string | null> {
  let probe = sandboxProbes.get(networkAccess);
  if (probe === undefined) {
    probe = probeSandbox(networkAccess).then((reason) => {
      if (reason !== null) sandboxProbes.delete(networkAccess);
      return reason;
    });
    sandboxProbes.set(networkAccess, probe);
  }
  return probe;
}

export async function claudeSandboxAvailable(networkAccess = false): Promise<boolean> {
  return (await sandboxUnavailableReason(networkAccess)) === null;
}

/** One launch inside the sandbox; `release` removes its runtime copy once its process has exited. */
type ClaudeSandboxLaunch = VerifiedAcpxSandboxLaunch & { release(child: ChildProcess | null): void };

type ClaudeSandbox = {
  launch(): ClaudeSandboxLaunch;
  close(): Promise<void>;
};

export async function openClaudeSandbox(input: {
  environment: NodeJS.ProcessEnv;
  /** Writable unless the task is read-only. */
  workspacePath?: string;
  /** Absolute paths; anything else is left out. */
  writablePaths: readonly (string | null | undefined)[];
  readablePaths?: readonly (string | null | undefined)[];
  /** Whether the task may only read its workspace and Git metadata. */
  readOnly?: boolean;
  /** Reached through the allowlist proxy when the Runner has no network access. */
  toolBridgeUrl?: string | null;
}): Promise<ClaudeSandbox> {
  const environment = input.environment;
  const networkAccess = codexNetworkAccess(environment);
  const unavailable = await sandboxUnavailableReason(networkAccess);
  if (unavailable !== null) throw new Error(`claude_sandbox_unavailable: ${unavailable}`);
  if (!networkAccess && CLAUDE_TRUE_VALUES.includes((environment.CLAUDE_CODE_USE_BEDROCK ?? "").trim().toLowerCase())) {
    throw new Error("claude_sandbox_network_required: Claude on Bedrock needs Runner network access");
  }
  const readOnly = input.readOnly ?? false;
  const roots = claudeSandboxEnvironmentRoots(environment, readOnly);
  const read = [...roots.read, ...(input.readablePaths ?? []), readOnly ? input.workspacePath : undefined];
  const write = [...input.writablePaths, ...roots.write, readOnly ? undefined : input.workspacePath];
  const writeRoots = withRealPaths(write);
  const writable = (value: string | undefined) =>
    withRealPaths([value]).some((path) => writeRoots.some((root) => path === root || path.startsWith(`${root}/`)));
  // A temporary folder the sandbox hides is replaced by its private /tmp; a writable one is kept.
  const temporary = ["TMPDIR", "TMP", "TEMP"].filter((name) => !writable(environment[name]))
    .flatMap((name) => ["--setenv", name, "/tmp"]);
  const directory = await mkdtemp(join(os.tmpdir(), "paperclip-claude-sandbox-"));
  let socketDirectory: string | null = null;
  const removeDirectories = () => Promise.all([directory, socketDirectory].map((path) => path && rm(path, { recursive: true, force: true })));
  let proxy: { close(): Promise<void> } | null = null;
  let socketPath = "";
  let base = [...baseArgs(networkAccess), ...temporary];
  if (!networkAccess) {
    try {
      // Without Runner network access Claude still reaches its own API and the Runner tool bridge.
      const allowed = new Set([ANTHROPIC_API]);
      const baseUrl = environment.ANTHROPIC_BASE_URL?.trim();
      if (baseUrl) allowed.add(allowKey(parsedUrl(baseUrl, "ANTHROPIC_BASE_URL")));
      if (input.toolBridgeUrl) allowed.add(allowKey(parsedUrl(input.toolBridgeUrl, "the tool bridge URL")));
      // Under /tmp, not TMPDIR, so the socket path stays within the Unix socket length limit.
      socketDirectory = await mkdtemp("/tmp/paperclip-claude-proxy-");
      socketPath = join(socketDirectory, "proxy.sock");
      proxy = await startAllowlistProxy(socketPath, allowed, hostUpstreamProxy(environment));
    } catch (error) {
      await removeDirectories();
      throw error;
    }
    const proxyUrl = `http://127.0.0.1:${PROXY_PORT}`;
    base = [...base, ...Object.entries({
      HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl,
      NO_PROXY: "", no_proxy: "", ALL_PROXY: "", all_proxy: "",
    }).flatMap(([name, value]) => ["--setenv", name, value])];
  }
  let launches = 0;
  const args = (fdCount: number, readablePaths: readonly string[], runtimeExecutable: string) => [
    ...base, ...nestedBindArgs([...read, ...readablePaths, dirname(runtimeExecutable), socketPath], write),
    "--", runtimeExecutable, "-e", BRIDGE_SOURCE, socketPath, String(fdCount), runtimeExecutable,
  ];
  return {
    launch() {
      let copy: string | undefined;
      return {
        command: BWRAP_PATH,
        args,
        kill: sandboxedKill,
        runtime(executable, sourceFd) {
          if (sourceFd === null) return realpathSync(executable);
          // The verified runtime is a sealed memfd, which bubblewrap cannot execute on Ubuntu,
          // so each launch gets its own fresh copy of the verified bytes.
          copy = join(directory, `node-${++launches}`);
          copyFileSync(`/proc/self/fd/${sourceFd}`, copy, constants.COPYFILE_EXCL);
          chmodSync(copy, 0o500);
          return copy;
        },
        release(child) {
          if (copy === undefined) return;
          const path = copy;
          const remove = () => { try { rmSync(path, { force: true }); } catch { /* Removed with the sandbox at close. */ } };
          if (child === null) remove(); else child.once("exit", remove);
        },
      };
    },
    async close() {
      try {
        await proxy?.close();
      } finally {
        await removeDirectories();
      }
    },
  };
}

/** Host PIDs below a process, from the kernel's per-thread child lists. */
export function processDescendants(pid: number): number[] {
  const found: number[] = [];
  const visit = (parent: number) => {
    let tasks: string[] = [];
    try { tasks = readdirSync(`/proc/${parent}/task`); } catch { return; }
    for (const task of tasks) {
      let children = "";
      try { children = readFileSync(`/proc/${parent}/task/${task}/children`, "utf8"); } catch { continue; }
      for (const child of children.split(" ").filter(Boolean).map(Number)) {
        found.push(child);
        visit(child);
      }
    }
  };
  visit(pid);
  return found;
}

/** The sandbox bridge: the first process below bubblewrap that bubblewrap did not start for itself. */
function sandboxBridgePid(pid: number): number | null {
  for (const descendant of processDescendants(pid)) {
    try {
      if (readFileSync(`/proc/${descendant}/comm`, "utf8").trim() !== "bwrap") return descendant;
    } catch { /* Already exited. */ }
  }
  return null;
}

/**
 * Bubblewrap forwards no signals. Stop signals go to the sandbox bridge, which
 * passes them to the guardian, and SIGCONT resumes every process inside.
 */
function sandboxedKill(child: ChildProcess): ChildProcess["kill"] {
  const kill = child.kill.bind(child);
  return (signal?: NodeJS.Signals | number): boolean => {
    const pid = child.pid;
    if (pid === undefined) return kill(signal);
    const requested = typeof signal === "number" ? signal : osConstants.signals[signal ?? "SIGTERM"];
    if (SANDBOX_FORWARDED_SIGNALS.has(requested)) {
      const bridge = sandboxBridgePid(pid);
      if (bridge !== null) {
        try {
          process.kill(bridge, requested);
          return true;
        } catch { /* The bridge exited: signal bubblewrap instead. */ }
      }
    }
    const sent = kill(signal);
    if (requested === osConstants.signals.SIGCONT) {
      for (const descendant of processDescendants(pid)) {
        try { process.kill(descendant, "SIGCONT"); } catch { /* Already exited. */ }
      }
    }
    return sent;
  };
}

export function withClaudeSandbox(
  command: VerifiedAcpxCommandLease,
  sandbox: ClaudeSandbox,
): VerifiedAcpxCommandLease {
  return {
    spawn: (args, options, lifetime) => {
      const launch = sandbox.launch();
      let child: ChildProcess | null = null;
      try {
        child = command.spawn(args, options, lifetime, launch);
        return child;
      } finally {
        launch.release(child);
      }
    },
    async close() {
      try {
        await command.close();
      } finally {
        await sandbox.close();
      }
    },
  };
}

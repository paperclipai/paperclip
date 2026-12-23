import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os, { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { CERTIFICATE_ENVIRONMENT_KEYS } from "../../configured-environment.js";
import { absoluteRoots, gitFilesystemRoots, usesExternalRunnerSandbox } from "../../sandbox-roots.js";
import { stdioMcpLaunchBindings } from "../stdio-mcp.js";
import type { VerifiedAcpxCommandLease, VerifiedAcpxSandboxLaunch } from "./installation-integrity.js";

const BWRAP_PATH = "/usr/bin/bwrap";
const SYSTEM_READ_PATHS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/ssl", "/etc/ca-certificates",
  "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/localtime",
  // Claude shares the host network, so name resolution happens inside the sandbox.
  "/etc/resolv.conf", "/etc/hosts", "/etc/host.conf", "/etc/gai.conf", "/run/systemd/resolve"];
const SANDBOX_FLAGS = ["--die-with-parent", "--new-session", "--unshare-all", "--share-net",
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
// cannot reach host directories, then starts Claude.
const BRIDGE_SOURCE = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const [fdCount, executable, ...args] = process.argv.slice(1);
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
});`;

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
  // A read-only task starts no stdio MCP servers, and reads Git metadata without changing it.
  const mcp = readOnly ? [] : stdioMcpLaunchBindings(environment);
  return {
    read: withRealPaths([
      ...git.read, ...(readOnly ? git.write : []), environment.PAPERCLIP_GITHUB_LAUNCHER_DIR,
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
function baseArgs(): string[] {
  return [...SANDBOX_FLAGS, ...SYSTEM_READ_PATHS.filter((path) => existsSync(path)).flatMap((path) => ["--ro-bind", path, path]),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"];
}

async function probeSandbox(): Promise<string | null> {
  if (!existsSync(BWRAP_PATH)) return "Claude on the Paperclip Runner requires bubblewrap (/usr/bin/bwrap) on Linux";
  const probe = await new Promise<{ status: number | null; stderr: string; error?: Error }>((resolve) => {
    const child = spawn(BWRAP_PATH, [...baseArgs(), "--", "/usr/bin/true"],
      { stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => resolve({ status: null, stderr, error }));
    child.once("close", (status) => resolve({ status, stderr }));
  });
  if (probe.status === 0) return null;
  return `bubblewrap cannot start the Claude sandbox here: ${(probe.stderr || probe.error?.message || `exit ${probe.status}`).trim()}`;
}

let sandboxProbe: Promise<string | null> | null = null;

/**
 * Why bubblewrap cannot start this sandbox here, or null if it can. Concurrent
 * callers share one probe; a failure is probed again next time.
 */
function sandboxUnavailableReason(): Promise<string | null> {
  sandboxProbe ??= probeSandbox().then((reason) => {
    if (reason !== null) sandboxProbe = null;
    return reason;
  });
  return sandboxProbe;
}

export async function claudeSandboxAvailable(): Promise<boolean> {
  return (await sandboxUnavailableReason()) === null;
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
}): Promise<ClaudeSandbox> {
  const unavailable = await sandboxUnavailableReason();
  if (unavailable !== null) throw new Error(`claude_sandbox_unavailable: ${unavailable}`);
  const readOnly = input.readOnly ?? false;
  const roots = claudeSandboxEnvironmentRoots(input.environment, readOnly);
  const read = [...roots.read, ...(input.readablePaths ?? []), readOnly ? input.workspacePath : undefined];
  const write = [...input.writablePaths, ...roots.write, readOnly ? undefined : input.workspacePath];
  const writeRoots = withRealPaths(write);
  const writable = (value: string | undefined) =>
    withRealPaths([value]).some((path) => writeRoots.some((root) => path === root || path.startsWith(`${root}/`)));
  // A temporary folder the sandbox hides is replaced by its private /tmp; a writable one is kept.
  const base = [...baseArgs(), ...["TMPDIR", "TMP", "TEMP"].filter((name) => !writable(input.environment[name]))
    .flatMap((name) => ["--setenv", name, "/tmp"])];
  const directory = await mkdtemp(join(os.tmpdir(), "paperclip-claude-sandbox-"));
  let launches = 0;
  const args = (fdCount: number, readablePaths: readonly string[], runtimeExecutable: string) => [
    ...base, ...nestedBindArgs([...read, ...readablePaths, dirname(runtimeExecutable)], write),
    "--", runtimeExecutable, "-e", BRIDGE_SOURCE, String(fdCount), runtimeExecutable,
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
    close: () => rm(directory, { recursive: true, force: true }),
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

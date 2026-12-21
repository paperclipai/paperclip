import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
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
// Bubblewrap forwards no signals, so the Runner signals this bridge, which passes them on.
const forwarded = ["SIGTERM", "SIGINT", "SIGHUP"];
for (const signal of forwarded) process.on(signal, () => { try { child.kill(signal); } catch {} });
child.on("exit", (code, signal) => {
  for (const name of forwarded) process.removeAllListeners(name);
  if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1);
});`;

function bindArgs(flag: "--ro-bind" | "--bind", paths: readonly string[]): string[] {
  return [...new Set(paths)].filter((path) => existsSync(path)).flatMap((path) => [flag, path, path]);
}

/**
 * Binds parents before children, so each folder keeps its own mode whatever its
 * parent's is. A folder listed both ways is writable.
 */
function nestedBindArgs(read: readonly string[], write: readonly string[]): string[] {
  const modes = new Map<string, "--ro-bind" | "--bind">();
  for (const path of read) modes.set(path, "--ro-bind");
  for (const path of write) modes.set(path, "--bind");
  return [...modes].filter(([path]) => existsSync(path))
    .sort(([a], [b]) => a.split("/").length - b.split("/").length)
    .flatMap(([path, flag]) => [flag, path, path]);
}

function withTargets(paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    try { return [path, realpathSync(path)]; } catch { return [path]; }
  });
}

/** The folders a sandboxed Claude may read and write, beyond the run's own directories. */
function claudeSandboxEnvironmentRoots(environment: NodeJS.ProcessEnv, readOnly: boolean): { read: string[]; write: string[] } {
  const git = gitFilesystemRoots(environment);
  // A read-only task starts no stdio MCP servers, and reads Git metadata without changing it.
  const mcp = readOnly ? [] : stdioMcpLaunchBindings(environment);
  return {
    read: withTargets(absoluteRoots([
      ...git.read, ...(readOnly ? git.write : []), environment.PAPERCLIP_GITHUB_LAUNCHER_DIR,
      ...CERTIFICATE_ENVIRONMENT_KEYS.map((key) => environment[key]),
      environment.PAPERCLIP_NATIVE_MCP_PROXY ? dirname(environment.PAPERCLIP_NATIVE_MCP_PROXY) : undefined,
      // Claude starts the assigned stdio MCP servers through the proxy, inside the sandbox.
      ...mcp.map((binding) => dirname(binding.command)),
    ])),
    write: absoluteRoots([
      ...(readOnly ? [] : git.write),
      environment.PAPERCLIP_GITHUB_BROKER_TOKEN ? environment.GH_CONFIG_DIR : undefined,
      // The proxy locks each MCP server's socket with a file beside it.
      ...mcp.map((binding) => dirname(binding.serialResource)),
    ]),
  };
}

async function probeSandbox(): Promise<string | null> {
  if (!existsSync(BWRAP_PATH)) return "Claude on the Paperclip Runner requires bubblewrap (/usr/bin/bwrap) on Linux";
  const probe = await new Promise<{ status: number | null; stderr: string; error?: Error }>((resolve) => {
    const child = spawn(BWRAP_PATH, [...SANDBOX_FLAGS, ...bindArgs("--ro-bind", SYSTEM_READ_PATHS), "--", "/usr/bin/true"],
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

type ClaudeSandbox = Omit<VerifiedAcpxSandboxLaunch, "runtime"> & {
  launch(): ClaudeSandboxLaunch;
  close(): Promise<void>;
};

export async function openClaudeSandbox(input: {
  environment: NodeJS.ProcessEnv;
  /** Writable unless the task is read-only. */
  workspacePath?: string;
  writablePaths: readonly string[];
  readablePaths?: readonly string[];
  /** Whether the task may only read its workspace and Git metadata. */
  readOnly?: boolean;
}): Promise<ClaudeSandbox> {
  const unavailable = await sandboxUnavailableReason();
  if (unavailable !== null) throw new Error(`claude_sandbox_unavailable: ${unavailable}`);
  const readOnly = input.readOnly ?? false;
  const roots = claudeSandboxEnvironmentRoots(input.environment, readOnly);
  const workspace = input.workspacePath === undefined ? [] : [input.workspacePath];
  const read = [...roots.read, ...(input.readablePaths ?? []), ...(readOnly ? workspace : [])];
  const write = [...input.writablePaths, ...roots.write, ...(readOnly ? [] : workspace)];
  const baseArgs = [
    ...SANDBOX_FLAGS,
    ...bindArgs("--ro-bind", SYSTEM_READ_PATHS),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
  ];
  const directory = await mkdtemp(join(os.tmpdir(), "paperclip-claude-sandbox-"));
  const runtimeDirectory = join(directory, "runtime");
  let launches = 0;
  const args = (fdCount: number, readablePaths: readonly string[], runtimeExecutable: string) => [
    ...baseArgs, ...nestedBindArgs([...read, ...readablePaths, dirname(runtimeExecutable)], write),
    "--", runtimeExecutable, "-e", BRIDGE_SOURCE, String(fdCount),
  ];
  return {
    command: BWRAP_PATH,
    args,
    launch() {
      let copy: string | undefined;
      return {
        command: BWRAP_PATH,
        args,
        runtime(executable, sourceFd) {
          if (sourceFd === null) return realpathSync(executable);
          // The verified runtime is a sealed memfd, which bubblewrap cannot execute on Ubuntu,
          // so each launch gets its own fresh copy of the verified bytes.
          copy = join(runtimeDirectory, `node-${++launches}`);
          mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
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

import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CERTIFICATE_ENVIRONMENT_KEYS } from "../../configured-environment.js";
import { gitFilesystemRoots, usesExternalRunnerSandbox } from "../../sandbox-roots.js";
import { stdioMcpLaunchBindings } from "../stdio-mcp.js";
import type { VerifiedAcpxCommandLease, VerifiedAcpxSandboxLaunch } from "./installation-integrity.js";

const BWRAP_PATH = "/usr/bin/bwrap";
const SYSTEM_READ_PATHS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/ssl", "/etc/ca-certificates",
  "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/localtime",
  // Claude shares the host network, so name resolution happens inside the sandbox.
  "/etc/resolv.conf", "/etc/hosts", "/etc/host.conf", "/etc/gai.conf", "/run/systemd/resolve"];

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
const child = spawn(executable, args, { stdio, env: process.env });
for (const fd of reopened) fs.closeSync(fd);
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1);
});`;

function bindArgs(flag: "--ro-bind" | "--bind", paths: readonly string[]): string[] {
  return [...new Set(paths)].filter((path) => existsSync(path)).flatMap((path) => [flag, path, path]);
}

function absolute(paths: ReadonlyArray<string | undefined>): string[] {
  return paths.filter((path): path is string => typeof path === "string" && isAbsolute(path) && resolve(path) !== "/")
    .map((path) => resolve(path));
}

function withTargets(paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    try { return [path, realpathSync(path)]; } catch { return [path]; }
  });
}

/** The folders a sandboxed Claude may read and write, beyond the run's own directories. */
export function claudeSandboxEnvironmentRoots(environment: NodeJS.ProcessEnv): { read: string[]; write: string[] } {
  const git = gitFilesystemRoots(environment);
  const mcp = stdioMcpLaunchBindings(environment);
  return {
    read: withTargets(absolute([
      ...git.read, environment.PAPERCLIP_GITHUB_LAUNCHER_DIR,
      ...CERTIFICATE_ENVIRONMENT_KEYS.map((key) => environment[key]),
      environment.PAPERCLIP_NATIVE_MCP_PROXY ? dirname(environment.PAPERCLIP_NATIVE_MCP_PROXY) : undefined,
      // Claude starts the assigned stdio MCP servers through the proxy, inside the sandbox.
      ...mcp.map((binding) => dirname(binding.command)),
    ])),
    write: absolute([
      ...git.write,
      ...(environment.PAPERCLIP_GITHUB_BROKER_TOKEN ? [environment.GH_CONFIG_DIR] : []),
      // The proxy locks each MCP server's socket with a file beside it.
      ...mcp.map((binding) => dirname(binding.serialResource)),
    ]),
  };
}

export async function openClaudeSandbox(input: {
  environment: NodeJS.ProcessEnv;
  writablePaths: readonly string[];
  readablePaths?: readonly string[];
}): Promise<VerifiedAcpxSandboxLaunch & { close(): Promise<void> }> {
  if (!existsSync(BWRAP_PATH)) {
    throw new Error("claude_sandbox_unavailable: Claude on the Paperclip Runner requires bubblewrap (/usr/bin/bwrap) on Linux");
  }
  const roots = claudeSandboxEnvironmentRoots(input.environment);
  const directory = await mkdtemp(join(os.tmpdir(), "paperclip-claude-sandbox-"));
  const runtimeDirectory = join(directory, "runtime");
  const args = [
    "--die-with-parent", "--new-session", "--unshare-all", "--share-net",
    "--unshare-user", "--disable-userns", "--cap-drop", "ALL",
    ...bindArgs("--ro-bind", SYSTEM_READ_PATHS),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    ...bindArgs("--ro-bind", [...roots.read, ...(input.readablePaths ?? [])]),
    ...bindArgs("--bind", [...input.writablePaths, ...roots.write]),
    ...bindArgs("--ro-bind", [directory]),
  ];
  return {
    command: BWRAP_PATH,
    runtime(executable: string): string {
      if (!/^\/proc\/self\/fd\/[0-9]+$/.test(executable)) return realpathSync(executable);
      // The verified runtime is a sealed memfd, which bubblewrap cannot execute on Ubuntu.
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
      "--", runtimeExecutable, "-e", BRIDGE_SOURCE, String(fdCount),
    ],
    async close() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export function withClaudeSandbox(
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

import { ownRemoteCommandEnvironment } from "./remote-command-environment.js";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants as fsConstants, createReadStream, createWriteStream, promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pipeline, Transform } from "node:stream";
import { createGzip } from "node:zlib";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";
import { MAX_SANDBOX_SYNC_TIMEOUT_MS, type SandboxSyncOperation, type SandboxSyncResult } from "./sandbox-managed-runtime.js";
import {
  buildHardenedGitEnv,
  createUnrelatedHistoryGraftCommit,
  GIT_SYNC_COMMIT_IDENTITY_ARGS,
  listProjectRepositoryStagingPaths,
  PROJECT_REPOSITORIES_DIR,
  PROJECT_REPOSITORY_STAGING_PATTERN,
  readSanitizedOriginRemoteUrl,
  resetLocalGitIndexToHead,
} from "./git-workspace-sync.js";
import type { RunProcessResult } from "./server-utils.js";
import type { DirectorySnapshot } from "./workspace-restore-merge.js";

import { throwIfRepositoryUnavailable, withRepositoryNotices, withServerGit, withServerRepositoriesHeld } from "./server-git.js";
import { captureDirectorySnapshot, disposeDirectorySnapshot, mergeDirectoryWithBaseline, selectDirectorySnapshot } from "./workspace-restore-merge.js";
import { isRelativePathOrDescendant } from "./exclude-patterns.js";
import {
  createRuntimeProgressReporter,
  type RuntimeProgressDirection,
  type RuntimeProgressPhase,
  type RuntimeProgressSink,
} from "./runtime-progress.js";

const SSH_STDIN_COMMAND = "IFS= read -r paperclip_ssh_command_b64 || exit 125; paperclip_ssh_command=$(printf '%s' \"$paperclip_ssh_command_b64\" | base64 -d) || exit 125; unset paperclip_ssh_command_b64; eval \"$paperclip_ssh_command\"";

export interface SshConnectionConfig {
  useHostAuth?: boolean;
  tailscaleSocket?: string;
  tailscaleIdentity?: string;
  host: string;
  port: number;
  username: string;
  remoteWorkspacePath: string;
  privateKey: string | null;
  knownHosts: string | null;
  strictHostKeyChecking: boolean;
}

export interface SshCommandResult {
  stdout: string;
  stderr: string;
}

export interface SshRemoteExecutionSpec extends SshConnectionConfig {
  remoteCwd: string;
}

export function createSshCommandManagedRuntimeRunner(input: {
  spec: SshRemoteExecutionSpec;
  defaultCwd?: string | null;
  maxBufferBytes?: number | null;
  fileSync?: boolean;
}): CommandManagedRuntimeRunner {
  const defaultCwd = input.defaultCwd?.trim() || input.spec.remoteCwd;
  const maxBufferBytes =
    typeof input.maxBufferBytes === "number" && Number.isFinite(input.maxBufferBytes) && input.maxBufferBytes > 0
      ? Math.trunc(input.maxBufferBytes)
      : 1024 * 1024;

  return {
    ...(input.fileSync ? {
      syncIn: (operations, options) => transferSshWorkspaceFiles(input.spec, "in", operations, options?.minimumTimeoutMs),
      syncOut: (operations, options) => transferSshWorkspaceFiles(input.spec, "out", operations, options?.minimumTimeoutMs),
    } satisfies Pick<CommandManagedRuntimeRunner, "syncIn" | "syncOut"> : {}),
    execute: async (commandInput): Promise<RunProcessResult> => {
      const startedAt = new Date().toISOString();
      const command = commandInput.command.trim();
      const args = commandInput.args ?? [];
      const cwd = commandInput.cwd?.trim() || defaultCwd;
      const envEntries = Object.entries(commandInput.env ?? {})
        .filter((entry): entry is [string, string] => typeof entry[1] === "string");
      for (const [key] of envEntries) {
        if (!isValidShellEnvKey(key)) {
          throw new Error(`Invalid SSH environment variable key: ${key}`);
        }
      }
      const commandScript = `exec ${[shellQuote(command), ...args.map((arg) => shellQuote(arg))].join(" ")}`;
      const remoteCommand = `cd ${shellQuote(cwd)} && ${commandScript}`;

      try {
        const result = await runSshCommand(input.spec, remoteCommand, {
          env: Object.fromEntries(envEntries),
          stdin: commandInput.stdin,
          timeoutMs: commandInput.timeoutMs,
          maxBuffer: maxBufferBytes,
        });
        if (result.stdout) await commandInput.onLog?.("stdout", result.stdout);
        if (result.stderr) await commandInput.onLog?.("stderr", result.stderr);
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: result.stdout,
          stderr: result.stderr,
          pid: null,
          startedAt,
        };
      } catch (error) {
        const failure = error as {
          stdout?: unknown;
          stderr?: unknown;
          code?: unknown;
          signal?: unknown;
          killed?: unknown;
        };
        const stdout = typeof failure.stdout === "string" ? failure.stdout : "";
        const stderr = typeof failure.stderr === "string"
          ? failure.stderr
          : error instanceof Error
            ? error.message
            : String(error);
        if (stdout) await commandInput.onLog?.("stdout", stdout);
        if (stderr) await commandInput.onLog?.("stderr", stderr);
        return {
          exitCode: typeof failure.code === "number" ? failure.code : null,
          signal: typeof failure.signal === "string" ? failure.signal : null,
          timedOut: failure.killed === true,
          stdout,
          stderr,
          pid: null,
          startedAt,
        };
      }
    },
  };
}

async function transferSshWorkspaceFiles(spec: SshRemoteExecutionSpec, direction: "in" | "out",
  operations: SandboxSyncOperation[], minimumTimeoutMs = 300_000): Promise<SandboxSyncResult> {
  if (!Number.isFinite(minimumTimeoutMs) || minimumTimeoutMs <= 0) throw new Error("Invalid SSH transfer timeout");
  const timeoutMs = Math.min(MAX_SANDBOX_SYNC_TIMEOUT_MS, Math.max(300_000, minimumTimeoutMs));
  for (const operation of operations) {
    if (operation.postUploadCommands?.length || operation.files.some(file => file.kind !== "file")) {
      throw new Error("SSH workspace transport supports archive files only");
    }
  }
  const results: SandboxSyncResult["operations"] = [];
  for (const operation of operations) {
    let bytesTransferred = 0;
    for (const file of operation.files) {
      if (direction === "in") {
        const source = await fs.lstat(file.sourcePath);
        if (!source.isFile()) throw new Error("SSH archive source must be a regular file");
        const temporary = `${file.targetPath}.upload-${randomUUID()}`;
        await streamLocalFileToSsh({ spec, localFile: file.sourcePath, timeoutMs,
          remoteScript: `umask 077; trap ${shellQuote(`rm -f ${shellQuote(temporary)}`)} EXIT; cat > ${shellQuote(temporary)} && mv -f ${shellQuote(temporary)} ${shellQuote(file.targetPath)}` });
        bytesTransferred += source.size;
      } else {
        await streamSshToLocalFile({ spec, localFile: file.targetPath, timeoutMs, exclusive: true,
          remoteScript: `test -f ${shellQuote(file.sourcePath)} && test ! -L ${shellQuote(file.sourcePath)} && cat ${shellQuote(file.sourcePath)}` });
        bytesTransferred += (await fs.stat(file.targetPath)).size;
      }
    }
    results.push({ operationId: operation.operationId, filesTransferred: operation.files.length, bytesTransferred });
  }
  return { operations: results };
}

export interface SshEnvLabSupport {
  supported: boolean;
  reason: string | null;
}

export interface SshEnvLabFixtureState {
  kind: "ssh_openbsd";
  bindHost: string;
  host: string;
  port: number;
  username: string;
  rootDir: string;
  workspaceDir: string;
  statePath: string;
  pid: number;
  createdAt: string;
  clientPrivateKeyPath: string;
  clientPublicKeyPath: string;
  hostPrivateKeyPath: string;
  hostPublicKeyPath: string;
  authorizedKeysPath: string;
  knownHostsPath: string;
  sshdConfigPath: string;
  sshdLogPath: string;
}

interface LocalGitWorkspaceSnapshot {
  headCommit: string;
  branchName: string | null;
  deletedPaths: string[];
}

export function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

function isValidShellEnvKey(value: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

export function parseSshRemoteExecutionSpec(value: unknown): SshRemoteExecutionSpec | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const parsed = value as Record<string, unknown>;
  const host = typeof parsed.host === "string" ? parsed.host.trim() : "";
  const username = typeof parsed.username === "string" ? parsed.username.trim() : "";
  const remoteCwd = typeof parsed.remoteCwd === "string" ? parsed.remoteCwd.trim() : "";
  const portValue = typeof parsed.port === "number" ? parsed.port : Number(parsed.port);
  if (!host || !username || !remoteCwd || !Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
    return null;
  }
  if (parsed.useHostAuth !== undefined && typeof parsed.useHostAuth !== "boolean") return null;

  if (parsed.tailscaleSocket !== undefined && (typeof parsed.tailscaleSocket !== "string" || !/^\/[A-Za-z0-9_./-]+$/.test(parsed.tailscaleSocket))) return null;

  if (parsed.tailscaleIdentity && !parsed.tailscaleSocket) return null;

  return {
    ...(typeof parsed.useHostAuth === "boolean" ? { useHostAuth: parsed.useHostAuth } : {}),
    ...(typeof parsed.tailscaleSocket === "string" ? { tailscaleSocket: parsed.tailscaleSocket } : {}),
    ...(typeof parsed.tailscaleIdentity === "string" ? { tailscaleIdentity: parsed.tailscaleIdentity } : {}),
    host,
    port: portValue,
    username,
    remoteCwd,
    remoteWorkspacePath:
      typeof parsed.remoteWorkspacePath === "string" && parsed.remoteWorkspacePath.trim().length > 0
        ? parsed.remoteWorkspacePath.trim()
        : remoteCwd,
    privateKey: typeof parsed.privateKey === "string" && parsed.privateKey.length > 0 ? parsed.privateKey : null,
    knownHosts: typeof parsed.knownHosts === "string" && parsed.knownHosts.length > 0 ? parsed.knownHosts : null,
    strictHostKeyChecking:
      typeof parsed.strictHostKeyChecking === "boolean" ? parsed.strictHostKeyChecking : true,
  };
}

async function execFileText(
  file: string,
  args: string[],
  options: {
    timeout?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<SshCommandResult> {
  return await new Promise<SshCommandResult>((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: options.timeout ?? 15_000,
        maxBuffer: options.maxBuffer ?? 1024 * 128,
        env: options.env,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout: stdout ?? "", stderr: stderr ?? "" }));
          return;
        }
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      },
    );
  });
}

async function spawnText(
  file: string,
  args: string[],
  options: {
    stdin?: string;
    timeout?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await new Promise<SshCommandResult>((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: [options.stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const maxBuffer = options.maxBuffer ?? 1024 * 128;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const finishReject = (error: Error & { stdout?: string; stderr?: string; code?: number | null; killed?: boolean }) => {
      if (settled) return;
      settled = true;
      error.stdout = stdout;
      error.stderr = stderr;
      error.killed = timedOut;
      reject(error);
    };

    const append = (
      streamName: "stdout" | "stderr",
      chunk: unknown,
    ) => {
      const text = String(chunk);
      if (streamName === "stdout") {
        stdout += text;
      } else {
        stderr += text;
      }
      if (Buffer.byteLength(stdout, "utf8") > maxBuffer || Buffer.byteLength(stderr, "utf8") > maxBuffer) {
        child.kill("SIGTERM");
        finishReject(Object.assign(new Error(`Process output exceeded maxBuffer of ${maxBuffer} bytes.`), {
          code: null,
        }));
      }
    };

    let killEscalation: NodeJS.Timeout | null = null;
    const timeout = options.timeout && options.timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          // Escalate to SIGKILL after a 5s grace window so a hung remote
          // command that ignores SIGTERM cannot keep the child alive
          // indefinitely.
          killEscalation = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // child may have already exited between the SIGTERM and the
              // escalation — that's fine.
            }
          }, 5_000);
          killEscalation.unref?.();
        }, options.timeout)
      : null;

    const clearTimers = () => {
      if (timeout) clearTimeout(timeout);
      if (killEscalation) clearTimeout(killEscalation);
    };

    child.stdout?.on("data", (chunk) => {
      append("stdout", chunk);
    });
    child.stderr?.on("data", (chunk) => {
      append("stderr", chunk);
    });

    child.on("error", (error) => {
      clearTimers();
      finishReject(Object.assign(error, { code: null }));
    });

    child.on("close", (code, signal) => {
      clearTimers();
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(Object.assign(new Error(stderr.trim() || stdout.trim() || `Process exited with code ${code ?? -1}`), {
        stdout,
        stderr,
        code,
        signal,
        killed: timedOut,
      }));
    });

    if (options.stdin != null && child.stdin) {
      child.stdin.on("error", (error) => {
        child.kill("SIGTERM");
        finishReject(Object.assign(error, { code: null }));
      });
      child.stdin.end(options.stdin);
    }
  });
}

async function runLocalGit(
  localDir: string,
  args: string[],
  options: {
    timeout?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await withServerGit({ args: ["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit", "-C", localDir, ...args] },
    (prepared, env) => execFileText("git", prepared, env ? { ...options, env } : options));
}

async function commandExists(command: string): Promise<boolean> {
  return (await resolveCommandPath(command)) !== null;
}

async function resolveCommandPath(command: string): Promise<string | null> {
  try {
    const result = await execFileText("sh", ["-c", `command -v ${shellQuote(command)}`], {
      timeout: 5_000,
      maxBuffer: 8 * 1024,
    });
    const resolved = result.stdout.trim().split("\n")[0]?.trim() ?? "";
    return resolved.length > 0 ? resolved : null;
  } catch {
    return null;
  }
}

async function withTempFile(
  prefix: string,
  contents: string,
  mode: number,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const filePath = path.join(dir, "payload");
  const normalizedContents = contents.endsWith("\n") ? contents : `${contents}\n`;
  await fs.writeFile(filePath, normalizedContents, { mode, encoding: "utf8" });
  return {
    path: filePath,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export async function createSshAuthArgs(
  config: Pick<SshConnectionConfig, "privateKey" | "knownHosts" | "strictHostKeyChecking" | "tailscaleSocket" | "tailscaleIdentity" | "host">,
): Promise<{ args: string[]; cleanup: () => Promise<void> }> {
  const tempFiles: Array<() => Promise<void>> = [];
  const sshArgs = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    `StrictHostKeyChecking=${config.strictHostKeyChecking ? "yes" : "no"}`,
  ];

  if (config.tailscaleIdentity && !config.tailscaleSocket) throw new Error("Tailscale connection is unavailable");
  if (config.tailscaleSocket) {
    if (!net.isIP(config.host) && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(config.host)) throw new Error("Invalid Tailscale host");
    if (!/^\/[A-Za-z0-9_./-]+$/.test(config.tailscaleSocket)) throw new Error("Invalid Tailscale socket path");
    const configuredCli = process.env.PAPERCLIP_TAILSCALE_CLI?.trim();
    const cli = configuredCli ? shellQuote(configuredCli).replaceAll("%", "%%") : "tailscale";
    sshArgs.push("-o", `ProxyCommand=${cli} --socket=${config.tailscaleSocket} nc %h %p`);
  }

  if (config.strictHostKeyChecking) {
    if (config.knownHosts) {
      const knownHosts = await withTempFile("paperclip-ssh-known-hosts-", config.knownHosts, 0o600);
      tempFiles.push(knownHosts.cleanup);
      sshArgs.push("-o", `UserKnownHostsFile=${knownHosts.path}`);
    }
  } else {
    sshArgs.push("-o", "UserKnownHostsFile=/dev/null");
  }

  if (config.privateKey) {
    const privateKey = await withTempFile("paperclip-ssh-key-", config.privateKey, 0o600);
    tempFiles.push(privateKey.cleanup);
    sshArgs.push("-i", privateKey.path);
  }

  return {
    args: sshArgs,
    cleanup: async () => {
      await Promise.all(tempFiles.map((cleanup) => cleanup()));
    },
  };
}

function tarExcludePatterns(exclude: string[] | undefined): string[] {
  const combined = ["._*", ...(exclude ?? [])];
  // A leading "/" marks one exact path from the workspace root (see
  // excludePatternMatches). tar names members "./<path>", so "./<path>" only
  // matches that path and not a same-named entry deeper in the tree.
  return combined.map((entry) => (entry.startsWith("/") ? `.${entry}` : entry));
}

function tarExcludeArgs(exclude: string[] | undefined): string[] {
  return tarExcludePatterns(exclude).flatMap((pattern) => ["--exclude", pattern]);
}

// Build output and dependency dirs an SSH run must not carry to the host or
// back. Outside a Git checkout these names are skipped. Inside one, only what
// Git ignores is skipped, so a tracked dir that happens to be named `vendor`
// or `build` still travels.
const SSH_SKIPPED_BUILD_DIR_NAMES = [
  "node_modules", "vendor", "dist", "build", "out", "coverage", ".next", ".turbo", ".cache",
  "target", ".devenv", ".direnv",
] as const;
// Caps the scan result so matching each excluded path against the workspace
// stays cheap. The restore sends its excludes to the host in a file, so this
// cap does not guard an argument limit.
const SSH_SKIPPED_PATHS_MAX_BYTES = 64 * 1024;
const SSH_SKIP_SCAN_REPO_MARKER = "\u0001paperclip-repo";
const SSH_SKIP_SCAN_DIR_MARKER = "\u0001paperclip-dir";
const SSH_SKIP_SCAN_INSIDE_MARKER = "\u0001paperclip-inside";

// The scans run Git in `.git` dirs an agent run can write (the restore copies
// them back). Command-line config wins over the repository's own, so a
// planted core.fsmonitor or hook cannot run; the scripts also export
// GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL=/dev/null, like
// buildHardenedGitEnv does for the local run.
const SSH_HARDENED_GIT = "git -c core.fsmonitor=false -c core.hooksPath=/dev/null --no-optional-locks";
const SSH_HARDENED_GIT_ENV_LINE = "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null";

function buildSkippedPathScanScript(dir: string): string {
  const names = SSH_SKIPPED_BUILD_DIR_NAMES.map((name) => `-name ${shellQuote(name)}`).join(" -o ");
  const listIgnored = `${SSH_HARDENED_GIT} ls-files -z --others --ignored --exclude-standard --directory 2>/dev/null`;
  // One shell for each batch of paths: a .git means its parent is a checkout;
  // a heavy-named dir that holds a .git is a checkout too; any other
  // heavy-named dir is a candidate, dropped later if it sits in a checkout.
  const classify = [
    "for p; do",
    "  case $p in",
    "    */.git) r=${p%/.git} ;;",
    `    *) if [ -e "$p/.git" ]; then r=$p; else printf '\\001paperclip-dir\\000%s\\000' "$p"; continue; fi ;;`,
    "  esac",
    `  printf '\\001paperclip-repo\\000%s\\000' "$r"`,
    `  ${SSH_HARDENED_GIT} -C "$r" ls-files -z --others --ignored --exclude-standard --directory 2>/dev/null`,
    "done; :",
  ].join("\n");
  return [
    `cd -- ${shellQuote(dir)} || exit 1`,
    SSH_HARDENED_GIT_ENV_LINE,
    "set -- -path ./.paperclip-runtime -o -path ./.git",
    // The dir is a checkout, or a folder inside one: Git decides for all of it.
    // Its project repositories are then synced, and scanned, on their own.
    // In a plain folder they are synced with it, so the find covers them.
    `if [ -n "$(${SSH_HARDENED_GIT} rev-parse --show-toplevel 2>/dev/null)" ]; then`,
    `  printf '\\001paperclip-inside\\000\\001paperclip-repo\\000.\\000'; ${listIgnored}`,
    `  set -- "$@" -o -path ./${PROJECT_REPOSITORIES_DIR}`,
    "fi",
    // Nested checkouts and heavy-named dirs at any depth, never descending
    // into either.
    `find . \\( "$@" \\) -prune -o ` +
      `\\( -name .git -o -type d \\( ${names} \\) \\) -print0 -prune | xargs -0 -r sh -c ${shellQuote(classify)} sh`,
  ].join("\n");
}

export function parseSkippedPathScan(output: string): string[] {
  const ignored: string[] = [];
  const heavy: string[] = [];
  const checkouts: string[] = [];
  let inside = false;
  let base: string | null = null;
  const tokens = output.split("\0");
  const toRelative = (from: string, token: string) =>
    path.posix.normalize(path.posix.join(from, token.replace(/\/+$/, "")));
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === SSH_SKIP_SCAN_REPO_MARKER) {
      base = tokens[index + 1] ?? null;
      if (base !== null) checkouts.push(toRelative(".", base));
      index += 1;
      continue;
    }
    if (token === SSH_SKIP_SCAN_DIR_MARKER) {
      const candidate = tokens[index + 1];
      if (candidate) heavy.push(toRelative(".", candidate));
      base = null;
      index += 1;
      continue;
    }
    if (token === SSH_SKIP_SCAN_INSIDE_MARKER) {
      inside = true;
      continue;
    }
    if (!token || base === null) continue;
    ignored.push(toRelative(base, token));
  }
  // Heavy-named dirs count only outside every checkout.
  const outsideCheckouts = inside
    ? []
    : heavy.filter((candidate) => !checkouts.some((root) => root !== "." && isRelativePathOrDescendant(candidate, root)));
  const found = new Set<string>();
  for (const relative of [...ignored, ...outsideCheckouts]) {
    // Glob characters would turn the entry into a tar pattern; keep such paths.
    if (relative === "." || relative.startsWith("..") || /[*?[\\\n]/.test(relative)) continue;
    // Paperclip's own dirs: the runtime, and, in a checkout, project
    // repositories (synced on their own there).
    const own = inside ? [".paperclip-runtime", PROJECT_REPOSITORIES_DIR] : [".paperclip-runtime"];
    if (own.some((dir) => isRelativePathOrDescendant(relative, dir))) continue;
    found.add(relative);
  }
  const result: string[] = [];
  let bytes = 0;
  for (const relative of [...found].sort()) {
    if (result.some((kept) => relative.startsWith(`${kept}/`))) continue;
    bytes += Buffer.byteLength(relative) + 16;
    if (bytes > SSH_SKIPPED_PATHS_MAX_BYTES) {
      console.warn(`[paperclip] SSH workspace sync: too many build output paths to skip; syncing the rest (${found.size} found).`);
      break;
    }
    result.push(relative);
  }
  return result;
}

export function anchoredExcludes(paths: readonly string[]): string[] {
  return paths.map((relative) => `/${relative}`);
}

async function listSkippedBuildPaths(dir: string, run: (script: string) => Promise<string>): Promise<string[]> {
  try {
    return parseSkippedPathScan(await run(buildSkippedPathScanScript(dir)));
  } catch (error) {
    console.warn(`[paperclip] SSH workspace sync: could not list build output to skip in ${dir}: ${String(error)}`);
    return [];
  }
}

export function listLocalSkippedBuildPaths(localDir: string): Promise<string[]> {
  return listSkippedBuildPaths(localDir, (script) => new Promise((resolve, reject) => {
    execFile("sh", ["-c", script], { maxBuffer: 16 << 20, env: buildHardenedGitEnv() }, (error, out) => (error ? reject(error) : resolve(out)));
  }));
}

export function listSshSkippedBuildPaths(spec: SshConnectionConfig, remoteDir: string): Promise<string[]> {
  return listSkippedBuildPaths(remoteDir, async (script) => (await runSshCommand(spec, script, { timeoutMs: 120_000, maxBuffer: 16 << 20 })).stdout);
}

/**
 * The given root-relative paths under which Git on the host tracks at least
 * one file. On an error, none: the caller keeps those paths skipped.
 */
async function listSshTrackedPaths(
  spec: SshConnectionConfig,
  remoteDir: string,
  paths: readonly string[],
): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const check = [
    "for p; do",
    '  [ -e "$p" ] || continue',
    `  t=$(${SSH_HARDENED_GIT} --literal-pathspecs -C "$(dirname -- "$p")" ls-files -- "$(basename -- "$p")" 2>/dev/null | head -n 1)`,
    `  if [ -n "$t" ]; then printf '%s\\000' "$p"; fi`,
    "done; :",
  ].join("\n");
  try {
    const result = await runSshCommand(spec, [
      `cd -- ${shellQuote(remoteDir)} || exit 1`,
      SSH_HARDENED_GIT_ENV_LINE,
      // The paths come on stdin, so their count cannot hit an argument limit.
      `xargs -0 -r sh -c ${shellQuote(check)} sh`,
    ].join("\n"), {
      stdin: paths.join("\0"),
      timeoutMs: 120_000,
      maxBuffer: 1024 * 1024,
    });
    const asked = new Set(paths);
    return new Set(result.stdout.split("\0").filter((entry) => asked.has(entry)));
  } catch (error) {
    console.warn(`[paperclip] SSH workspace sync: could not check tracked files in ${remoteDir}: ${String(error)}`);
    return new Set();
  }
}

function tarSpawnEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Prevent macOS bsdtar from emitting AppleDouble metadata files like ._README.md.
    COPYFILE_DISABLE: "1",
  };
}

// Converts a tar `--exclude` pattern into a regexp for the local-size estimate.
// We only need approximate fidelity here (the estimate feeds a clamped percent),
// so we support the literal names and `*`/`?` globs used in practice.
function tarPatternToRegExp(pattern: string): RegExp {
  if (pattern.startsWith("/")) return tarPatternToRegExp(pattern.slice(1));
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

// Walks `localDir` summing regular-file sizes, mirroring tar's `--exclude`
// handling (plus the implicit `._*`) and `followSymlinks` so the to-ssh upload
// can report an estimated total before tar finishes producing the stream.
async function estimateLocalDirSize(input: {
  localDir: string;
  exclude?: string[];
  followSymlinks?: boolean;
}): Promise<number> {
  const regexes = ["._*", ...(input.exclude ?? [])].map(tarPatternToRegExp);
  const isExcluded = (relPath: string, base: string) =>
    regexes.some((regex) => regex.test(relPath) || regex.test(base));

  let total = 0;
  const walk = async (dir: string, relative: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (isExcluded(entryRelative, entry.name)) continue;
      const full = path.join(dir, entry.name);
      const stats = await (input.followSymlinks ? fs.stat(full) : fs.lstat(full)).catch(() => null);
      if (!stats) continue;
      if (stats.isDirectory()) {
        await walk(full, entryRelative);
      } else if (stats.isFile()) {
        total += stats.size;
      }
    }
  };
  await walk(input.localDir, "");
  return total;
}

// Best-effort remote size probe for the from-ssh restore. `du -sk` is POSIX and
// available on the BSD/Linux remotes we target; it over-counts (block-rounded,
// includes excluded dirs) which keeps the reported percent safely below 100
// until the stream actually closes. Returns null when unavailable so the caller
// falls back to MB-received mode.
async function probeRemoteDirSize(input: {
  spec: SshConnectionConfig;
  remoteDir: string;
}): Promise<number | null> {
  try {
    const result = await runSshScript(
      input.spec,
      `du -sk ${shellQuote(input.remoteDir)} 2>/dev/null | cut -f1`,
      { timeoutMs: 15_000, maxBuffer: 16 * 1024 },
    );
    const kilobytes = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(kilobytes) && kilobytes > 0 ? kilobytes * 1024 : null;
  } catch {
    return null;
  }
}

interface TransferProgress {
  // Backpressure-respecting counter to splice into a transport pipe.
  counter: Transform;
  // Last cumulative byte count observed by the counter.
  transferred: () => number;
  // Emit the terminal completion line. Idempotent.
  finish: () => Promise<void>;
  // Emit a terminal failure marker instead of a completion line. Idempotent.
  fail: () => Promise<void>;
}

// Wraps a throttled progress reporter behind a counting Transform so transports
// can `source.pipe(progress.counter).pipe(dest)`. When `totalBytes` is a known
// exact size (e.g. a git bundle) the reporter emits an exact percentage. When it
// is an estimate (tar upload / remote probe) we clamp the reported bytes to 99%
// of the estimate so an inaccurate total never shows a premature 100%; `finish`
// then emits the terminal 100% (or, in MB-only mode, the final MB) line.
//
// `totalBytes` may be a promise so an expensive size estimate (a local dir walk
// or a remote `du` probe) runs concurrently with the transfer instead of
// blocking the pipe from opening. Until it resolves the counter reports bytes in
// MB-only mode, then adopts the percentage once the total is known; `finish`
// awaits the estimate so the terminal 100% line is still guaranteed.
function createTransferProgress(input: {
  onProgress: RuntimeProgressSink;
  phase: RuntimeProgressPhase;
  direction: RuntimeProgressDirection;
  label?: string;
  totalBytes: number | null | Promise<number | null>;
  estimated: boolean;
}): TransferProgress {
  const reporter = createRuntimeProgressReporter({
    sink: input.onProgress,
    phase: input.phase,
    direction: input.direction,
    label: input.label,
    target: "ssh",
  });

  let total: number | null = null;
  let cap: number | null = null;
  const applyTotal = (value: number | null) => {
    total = value != null && value > 0 ? value : null;
    cap = total != null && input.estimated ? Math.floor(total * 0.99) : null;
  };
  const totalReady: Promise<void> =
    input.totalBytes != null && typeof (input.totalBytes as Promise<number | null>).then === "function"
      ? (input.totalBytes as Promise<number | null>).then(applyTotal, () => applyTotal(null))
      : (applyTotal(input.totalBytes as number | null), Promise.resolve());

  let transferred = 0;
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    chain = chain.then(work).catch(() => undefined);
  };

  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      transferred += chunk.length;
      const reported = cap != null ? Math.min(transferred, cap) : transferred;
      const totalSnapshot = total;
      enqueue(() => reporter.report(reported, totalSnapshot));
      callback(null, chunk);
    },
  });

  return {
    counter,
    transferred: () => transferred,
    finish: async () => {
      await chain.catch(() => undefined);
      await totalReady.catch(() => undefined);
      await reporter.complete(total != null ? total : transferred, total).catch(() => undefined);
    },
    fail: async () => {
      await chain.catch(() => undefined);
      await reporter.fail(transferred, total).catch(() => undefined);
    },
  };
}

async function runSshScript(
  config: SshConnectionConfig,
  script: string,
  options: {
    timeoutMs?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await runSshCommand(
    config,
    script,
    options,
  );
}

async function clearLocalDirectory(localDir: string): Promise<void> {
  await fs.mkdir(localDir, { recursive: true });
  for (const name of await fs.readdir(localDir)) await fs.rm(path.join(localDir, name), { recursive: true, force: true });
}

async function copyDirectoryContents(sourceDir: string, targetDir: string): Promise<void> {
  await fs.mkdir(targetDir, { recursive: true });
  const entries = await fs.readdir(sourceDir);
  await Promise.all(entries.map(async (entry) => {
    await fs.cp(path.join(sourceDir, entry), path.join(targetDir, entry), {
      recursive: true,
      force: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
  }));
}

async function readLocalGitWorkspaceSnapshot(localDir: string): Promise<LocalGitWorkspaceSnapshot | null> {
  try {
    const insideWorkTree = await runLocalGit(localDir, ["rev-parse", "--is-inside-work-tree"], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    });
    if (insideWorkTree.stdout.trim() !== "true") {
      return null;
    }

    const [headCommitResult, branchResult, deletedResult] = await Promise.all([
      runLocalGit(localDir, ["rev-parse", "HEAD"], {
        timeout: 10_000,
        maxBuffer: 16 * 1024,
      }),
      runLocalGit(localDir, ["rev-parse", "--abbrev-ref", "HEAD"], {
        timeout: 10_000,
        maxBuffer: 16 * 1024,
      }),
      runLocalGit(localDir, ["ls-files", "--deleted", "-z"], {
        timeout: 10_000,
        maxBuffer: 256 * 1024,
      }),
    ]);

    const branchName = branchResult.stdout.trim();
    return {
      headCommit: headCommitResult.stdout.trim(),
      branchName: branchName && branchName !== "HEAD" ? branchName : null,
      deletedPaths: deletedResult.stdout
        .split("\0")
        .map((entry) => entry.trim())
        .filter(Boolean),
    };
  } catch (error) {
    throwIfRepositoryUnavailable(error);
    return null;
  }
}

async function streamLocalFileToSsh(input: {
  spec: SshConnectionConfig;
  localFile: string;
  remoteScript: string;
  progress?: TransferProgress;
  timeoutMs?: number;
}): Promise<void> {
  const auth = await createSshAuthArgs(input.spec);
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(input.remoteScript)}`,
  ];

  let timer: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>((resolve, reject) => {
    const source = createReadStream(input.localFile);
    const ssh = spawn("ssh", sshArgs, {
      stdio: ["pipe", "ignore", "pipe"],
    });

    let sshStderr = "";
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      source.destroy();
      ssh.kill("SIGTERM");
      reject(error);
    };

    if (input.timeoutMs) timer = setTimeout(() => fail(new Error("SSH archive upload timed out")), input.timeoutMs);

    ssh.stderr?.on("data", (chunk) => {
      sshStderr += String(chunk);
    });
    source.on("error", fail);
    ssh.on("error", fail);
    if (input.progress) {
      input.progress.counter.on("error", fail);
      source.pipe(input.progress.counter).pipe(ssh.stdin ?? null);
    } else {
      source.pipe(ssh.stdin ?? null);
    }
    ssh.on("close", (code) => {
      if (settled) return;
      settled = true;
      if ((code ?? 0) !== 0) {
        reject(new Error(sshStderr.trim() || `ssh exited with code ${code ?? -1}`));
        return;
      }
      resolve();
    });
  }).finally(async () => { clearTimeout(timer); await auth.cleanup(); });
}

export async function streamDirectoryToSsh(input: {
  spec: SshConnectionConfig;
  sourceDir: string;
  targetDir: string;
  mode: number;
  excludeArgs?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  if (input.signal?.aborted) {
    throw input.signal.reason instanceof Error ? input.signal.reason : new Error("SSH directory upload aborted");
  }
  const targetDir = input.targetDir.trim();
  if (!targetDir) throw new Error("SSH directory target path is required");
  if (!Number.isInteger(input.mode) || input.mode < 0 || input.mode > 0o777) {
    throw new Error("Invalid SSH directory mode");
  }
  const excludeArgs = input.excludeArgs ?? [];
  for (const arg of excludeArgs) {
    if (!arg.startsWith("--exclude=") || arg.includes("\0")) {
      throw new Error("Invalid SSH directory exclusion argument");
    }
  }
  const sourceStat = await fs.stat(input.sourceDir);
  if (!sourceStat.isDirectory()) throw new Error("SSH directory source must be a directory");

  const auth = await createSshAuthArgs(input.spec);
  const quotedTarget = shellQuote(targetDir);
  const remoteScript =
    `case "$(tar --version 2>/dev/null)" in *"GNU tar"*) set -- --delay-directory-restore ;; *) set -- ;; esac; ` +
    `umask 077; test ! -L ${quotedTarget} && mkdir -p ${quotedTarget} && ` +
    `tar "$@" -xzf - -C ${quotedTarget} && chmod ${input.mode.toString(8)} ${quotedTarget}`;
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(remoteScript)}`,
  ];

  const maxStderr = 16 * 1024;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killEscalation: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const tar = spawn(
        "tar",
        [...excludeArgs, "--no-xattrs", "-czf", "-", "-C", input.sourceDir, "."],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, COPYFILE_DISABLE: "1" },
        },
      );
      const ssh = spawn("ssh", sshArgs, {
        stdio: ["pipe", "ignore", "pipe"],
      });

      let tarStderr = "";
      let sshStderr = "";
      let tarClosed = false;
      let sshClosed = false;
      let tarCode: number | null = null;
      let sshCode: number | null = null;
      let settled = false;

      const terminateChildren = () => {
        try { tar.kill("SIGTERM"); } catch {}
        try { ssh.kill("SIGTERM"); } catch {}
        if (!killEscalation) {
          killEscalation = setTimeout(() => {
            try { tar.kill("SIGKILL"); } catch {}
            try { ssh.kill("SIGKILL"); } catch {}
          }, 5_000);
          killEscalation.unref?.();
        }
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        terminateChildren();
        reject(error);
      };

      const maybeFinish = () => {
        if (settled || !tarClosed || !sshClosed) return;
        if (sshCode !== 0) {
          settled = true;
          reject(new Error(sshStderr.trim() || `ssh exited with code ${sshCode ?? -1}`));
          return;
        }
        if (tarCode !== 0) {
          settled = true;
          reject(new Error(tarStderr.trim() || `tar exited with code ${tarCode ?? -1}`));
          return;
        }
        settled = true;
        resolve();
      };

      const timeoutMs = input.timeoutMs ?? 300_000;
      if (timeoutMs > 0) {
        timer = setTimeout(() => fail(new Error("SSH directory upload timed out")), timeoutMs);
      }

      if (input.signal) {
        onAbort = () => {
          const reason = input.signal?.reason;
          fail(reason instanceof Error ? reason : new Error("SSH directory upload aborted"));
        };
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      tar.stderr?.on("data", (chunk) => {
        if (tarStderr.length < maxStderr) tarStderr += String(chunk).slice(0, maxStderr - tarStderr.length);
      });
      ssh.stderr?.on("data", (chunk) => {
        if (sshStderr.length < maxStderr) sshStderr += String(chunk).slice(0, maxStderr - sshStderr.length);
      });
      ssh.stdin?.on("error", () => {});
      tar.stdout?.on("error", (error) => fail(error));
      tar.on("error", fail);
      ssh.on("error", fail);

      tar.stdout?.pipe(ssh.stdin!);

      const maybeClearEscalation = () => {
        if (tarClosed && sshClosed && killEscalation) {
          clearTimeout(killEscalation);
          killEscalation = undefined;
        }
      };

      tar.on("close", (code, signal) => {
        tarClosed = true;
        tarCode = code;
        maybeClearEscalation();
        if (code !== 0) {
          if (signal === "SIGPIPE" && !sshClosed) return;
          try { ssh.stdin?.end(); } catch {}
          fail(new Error(tarStderr.trim() || `tar exited with code ${code ?? -1}`));
          return;
        }
        maybeFinish();
      });
      ssh.on("close", (code) => {
        sshClosed = true;
        sshCode = code;
        maybeClearEscalation();
        if (code !== 0) {
          fail(new Error(sshStderr.trim() || `ssh exited with code ${code ?? -1}`));
          return;
        }
        maybeFinish();
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (input.signal && onAbort) input.signal.removeEventListener("abort", onAbort);
    await auth.cleanup();
  }
}

export async function streamFileToSsh(input: {
  spec: SshConnectionConfig;
  sourcePath: string;
  targetPath: string;
  mode: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  if (input.signal?.aborted) {
    throw input.signal.reason instanceof Error ? input.signal.reason : new Error("SSH file upload aborted");
  }
  const targetPath = input.targetPath.trim();
  if (!targetPath || targetPath.endsWith("/") || targetPath === "." || targetPath.includes("\0")) {
    throw new Error("SSH file target path is required");
  }
  if (!Number.isInteger(input.mode) || input.mode < 0 || input.mode > 0o777) {
    throw new Error("Invalid SSH file mode");
  }
  const sourceStat = await fs.stat(input.sourcePath);
  if (!sourceStat.isFile()) throw new Error("SSH file source must be a regular file");

  const auth = await createSshAuthArgs(input.spec);
  const directory = path.posix.dirname(targetPath);
  const quotedDirectory = shellQuote(directory);
  const quotedTarget = shellQuote(targetPath);
  const quotedTempTemplate = shellQuote(path.posix.join(directory, ".paperclip-runner-file.XXXXXX"));
  const remoteScript =
    `umask 077; mkdir -p ${quotedDirectory} && ` +
    `paperclip_stage_file=$(mktemp ${quotedTempTemplate}) && ` +
    `trap 'rm -f "$paperclip_stage_file"' EXIT HUP INT TERM && ` +
    `gzip -dc > "$paperclip_stage_file" && ` +
    `chmod ${input.mode.toString(8)} "$paperclip_stage_file" && ` +
    `[ ! -d ${quotedTarget} ] && mv -f "$paperclip_stage_file" ${quotedTarget}`;
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(remoteScript)}`,
  ];

  const maxStderr = 16 * 1024;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killEscalation: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const source = createReadStream(input.sourcePath);
      const gzip = createGzip({ level: 1 });
      const ssh = spawn("ssh", sshArgs, {
        stdio: ["pipe", "ignore", "pipe"],
      });

      let sshStderr = "";
      let gzipEnded = false;
      let stdinFinished = false;
      let settled = false;

      const terminate = () => {
        source.destroy();
        gzip.destroy();
        try { ssh.stdin?.end(); } catch {}
        try { ssh.kill("SIGTERM"); } catch {}
        if (!killEscalation) {
          killEscalation = setTimeout(() => {
            try { ssh.kill("SIGKILL"); } catch {}
          }, 5_000);
          killEscalation.unref?.();
        }
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        terminate();
        reject(error);
      };

      const timeoutMs = input.timeoutMs ?? 300_000;
      if (timeoutMs > 0) {
        timer = setTimeout(() => fail(new Error("SSH file upload timed out")), timeoutMs);
      }

      if (input.signal) {
        onAbort = () => {
          const reason = input.signal?.reason;
          fail(reason instanceof Error ? reason : new Error("SSH file upload aborted"));
        };
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      ssh.stderr?.on("data", (chunk) => {
        if (sshStderr.length < maxStderr) sshStderr += String(chunk).slice(0, maxStderr - sshStderr.length);
      });
      ssh.stdin?.on("error", () => {});
      ssh.stdin?.on("finish", () => {
        stdinFinished = true;
      });
      source.on("error", fail);
      gzip.on("error", fail);
      gzip.on("end", () => {
        gzipEnded = true;
      });
      ssh.on("error", fail);

      source.pipe(gzip).pipe(ssh.stdin!);

      ssh.on("close", (code) => {
        if (killEscalation) {
          clearTimeout(killEscalation);
          killEscalation = undefined;
        }
        if (settled) return;
        if (code !== 0) {
          settled = true;
          source.destroy();
          gzip.destroy();
          reject(new Error(sshStderr.trim() || `ssh exited with code ${code ?? -1}`));
          return;
        }
        if (!gzipEnded || !stdinFinished) {
          settled = true;
          source.destroy();
          gzip.destroy();
          reject(new Error("SSH file upload ended before transfer completed"));
          return;
        }
        settled = true;
        resolve();
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (input.signal && onAbort) input.signal.removeEventListener("abort", onAbort);
    await auth.cleanup();
  }
}

async function streamSshToLocalFile(input: {
  spec: SshConnectionConfig;
  remoteScript: string;
  localFile: string;
  progress?: TransferProgress;
  timeoutMs?: number;
  exclusive?: boolean;
}): Promise<void> {
  const auth = await createSshAuthArgs(input.spec);
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(input.remoteScript)}`,
  ];

  let timer: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>((resolve, reject) => {
    const ssh = spawn("ssh", sshArgs, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const sink = createWriteStream(input.localFile, { mode: 0o600, ...(input.exclusive ? { flags: "wx" } : {}) });

    let sshStderr = "";
    let settled = false;
    let sshClosed = false;
    let streamFinished = false;

    const settle = () => {
      if (settled || !sshClosed || !streamFinished) return;
      settled = true;
      resolve();
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      ssh.kill("SIGTERM");
      ssh.stdout.destroy();
      input.progress?.counter.destroy();
      sink.destroy();
      reject(error);
    };

    if (input.timeoutMs) timer = setTimeout(() => fail(new Error("SSH archive download timed out")), input.timeoutMs);

    const onStreamFinished = (error: NodeJS.ErrnoException | null) => {
      if (error) {
        fail(error);
        return;
      }
      streamFinished = true;
      settle();
    };
    if (input.progress) {
      pipeline(ssh.stdout, input.progress.counter, sink, onStreamFinished);
    } else {
      pipeline(ssh.stdout, sink, onStreamFinished);
    }
    ssh.stderr?.on("data", (chunk) => {
      sshStderr += String(chunk);
    });
    ssh.on("error", fail);
    ssh.on("close", (code) => {
      if ((code ?? 0) !== 0) {
        fail(new Error(sshStderr.trim() || `ssh exited with code ${code ?? -1}`));
        return;
      }
      sshClosed = true;
      settle();
    });
  }).finally(async () => { clearTimeout(timer); await auth.cleanup(); });
}

async function importGitWorkspaceToSsh(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir: string;
  snapshot: LocalGitWorkspaceSnapshot;
  onProgress?: RuntimeProgressSink;
}): Promise<void> {
  const bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-bundle-"));
  const bundlePath = path.join(bundleDir, "workspace.bundle");
  // Per-import unique ref so concurrent imports against the same local repo
  // can't race on `update-ref` between this run's update and bundle create.
  const tempRef = `refs/paperclip/ssh-sync/import/${randomUUID()}`;

  try {
    await runLocalGit(input.localDir, ["update-ref", tempRef, input.snapshot.headCommit], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    });
    await runLocalGit(input.localDir, ["bundle", "create", bundlePath, tempRef], {
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    const originUrl = await readSanitizedOriginRemoteUrl(input.localDir);

    const remoteSetupScript = [
      "set -e",
      `mkdir -p ${shellQuote(path.posix.join(input.remoteDir, ".paperclip-runtime"))}`,
      `tmp_bundle=$(mktemp ${shellQuote(path.posix.join(input.remoteDir, ".paperclip-runtime", "import-XXXXXX.bundle"))})`,
      'trap \'rm -f "$tmp_bundle"\' EXIT',
      'cat > "$tmp_bundle"',
      `if [ ! -d ${shellQuote(path.posix.join(input.remoteDir, ".git"))} ]; then git init ${shellQuote(input.remoteDir)} >/dev/null; fi`,
      // Carry the workspace's (credential-scrubbed) origin into the transported
      // repo so branches there keep a publishable remote instead of reading as
      // remote-less snapshots. set-url covers a reused workspace whose origin
      // changed; add covers the fresh-init case. Best-effort under `set -e`.
      ...(originUrl
        ? [
          `{ git -C ${shellQuote(input.remoteDir)} remote set-url origin ${shellQuote(originUrl)} >/dev/null 2>&1 || git -C ${shellQuote(input.remoteDir)} remote add origin ${shellQuote(originUrl)} >/dev/null 2>&1; } || true`,
        ]
        : []),
      `git -C ${shellQuote(input.remoteDir)} fetch --force "$tmp_bundle" '${tempRef}:${tempRef}' >/dev/null`,
      input.snapshot.branchName
        ? `git -C ${shellQuote(input.remoteDir)} checkout --force -B ${shellQuote(input.snapshot.branchName)} ${shellQuote(input.snapshot.headCommit)} >/dev/null`
        : `git -C ${shellQuote(input.remoteDir)} -c advice.detachedHead=false checkout --force --detach ${shellQuote(input.snapshot.headCommit)} >/dev/null`,
      `git -C ${shellQuote(input.remoteDir)} reset --hard ${shellQuote(input.snapshot.headCommit)} >/dev/null`,
      `git -C ${shellQuote(input.remoteDir)} clean -fdx -e .paperclip-runtime >/dev/null`,
      // Drop the per-import ref on the remote side too so it can't accumulate.
      `git -C ${shellQuote(input.remoteDir)} update-ref -d ${shellQuote(tempRef)} >/dev/null 2>&1 || true`,
    ].join("\n");

    // The git bundle is a real local file of known size, so report an exact
    // percentage. No `workspace` label: the "Importing git history" phase is
    // already self-describing in the log line.
    const progress = input.onProgress
      ? createTransferProgress({
        onProgress: input.onProgress,
        phase: "Importing git history",
        direction: "to",
        totalBytes: (await fs.stat(bundlePath)).size,
        estimated: false,
      })
      : null;

    try {
      await streamLocalFileToSsh({
        spec: input.spec,
        localFile: bundlePath,
        remoteScript: remoteSetupScript,
        progress: progress ?? undefined,
      });
      await progress?.finish();
    } catch (error) {
      await progress?.fail();
      throw error;
    }
  } finally {
    await runLocalGit(input.localDir, ["update-ref", "-d", tempRef], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    }).catch(() => undefined);
    await fs.rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function exportGitWorkspaceFromSsh(input: {
  spec: SshRemoteExecutionSpec;
  remoteDir: string;
  localDir: string;
  importedRef?: string;
  resetLocalWorkspace?: boolean;
  onProgress?: RuntimeProgressSink;
}): Promise<string> {
  const bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-bundle-"));
  const bundlePath = path.join(bundleDir, "workspace.bundle");
  const importedRef = input.importedRef ?? `refs/paperclip/ssh-sync/imported/${randomUUID()}`;

  try {
    const exportScript = [
      "set -e",
      `git -C ${shellQuote(input.remoteDir)} update-ref refs/paperclip/ssh-sync/export HEAD`,
      `mkdir -p ${shellQuote(path.posix.join(input.remoteDir, ".paperclip-runtime"))}`,
      `tmp_bundle=$(mktemp ${shellQuote(path.posix.join(input.remoteDir, ".paperclip-runtime", "export-XXXXXX.bundle"))})`,
      'cleanup() { rm -f "$tmp_bundle"; git -C ' + shellQuote(input.remoteDir) + ' update-ref -d refs/paperclip/ssh-sync/export >/dev/null 2>&1 || true; }',
      'trap cleanup EXIT',
      `git -C ${shellQuote(input.remoteDir)} bundle create "$tmp_bundle" refs/paperclip/ssh-sync/export >/dev/null`,
      'cat "$tmp_bundle"',
    ].join("\n");

    // The remote bundle size isn't known before streaming, so report bytes
    // received (MB mode) with a terminal completion line.
    const progress = input.onProgress
      ? createTransferProgress({
        onProgress: input.onProgress,
        phase: "Exporting git history",
        direction: "from",
        totalBytes: null,
        estimated: false,
      })
      : null;

    try {
      await streamSshToLocalFile({
        spec: input.spec,
        remoteScript: exportScript,
        localFile: bundlePath,
        progress: progress ?? undefined,
      });
      await progress?.finish();
    } catch (error) {
      await progress?.fail();
      throw error;
    }

    await runLocalGit(input.localDir, ["fetch", "--force", bundlePath, `refs/paperclip/ssh-sync/export:${importedRef}`], {
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    if (input.resetLocalWorkspace !== false) {
      await runLocalGit(input.localDir, ["reset", "--hard", importedRef], {
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      });
    }
    const importedHead = await runLocalGit(input.localDir, ["rev-parse", importedRef], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    });
    return importedHead.stdout.trim();
  } finally {
    if (input.resetLocalWorkspace !== false) {
      await runLocalGit(input.localDir, ["update-ref", "-d", importedRef], {
        timeout: 10_000,
        maxBuffer: 16 * 1024,
      }).catch(() => undefined);
    }
    await fs.rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function integrateImportedGitHead(input: {
  localDir: string;
  importedHead: string;
}): Promise<void> {
  const isConcurrentRefUpdateError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("cannot lock ref") && message.includes("expected");
  };

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const snapshot = await readLocalGitWorkspaceSnapshot(input.localDir);
    if (!snapshot) return;

    const currentHead = snapshot.headCommit;
    if (!currentHead || currentHead === input.importedHead) return;

    const headRef = snapshot.branchName ? `refs/heads/${snapshot.branchName}` : "HEAD";
    // `git merge-base` exits 1 when the commits share no ancestor — the only
    // outcome that authorizes the graft fallback below. Every other failure
    // (timeout, missing object, repository error) must keep failing the
    // integration instead of silently rewriting the tip.
    let noCommonAncestor = false;
    const mergeBase = await runLocalGit(input.localDir, ["merge-base", currentHead, input.importedHead], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    }).catch((error: unknown) => {
      throwIfRepositoryUnavailable(error);
      noCommonAncestor = (error as { code?: unknown } | null)?.code === 1;
      return null;
    });
    const mergeBaseHead = mergeBase?.stdout.trim() ?? "";

    if (mergeBaseHead === input.importedHead) {
      return;
    }

    if (mergeBaseHead === currentHead) {
      try {
        await runLocalGit(input.localDir, ["update-ref", headRef, input.importedHead, currentHead], {
          timeout: 10_000,
          maxBuffer: 16 * 1024,
        });
        return;
      } catch (error) {
        if (isConcurrentRefUpdateError(error) && attempt < 4) continue;
        throw error;
      }
    }

    if (noCommonAncestor) {
      // No common ancestor — merging is impossible and failing here would
      // discard the imported work. Graft it onto the current head instead;
      // see createUnrelatedHistoryGraftCommit.
      const graftCommit = await createUnrelatedHistoryGraftCommit({
        localDir: input.localDir,
        currentHead,
        importedHead: input.importedHead,
        syncLabel: "Paperclip SSH sync",
      });
      try {
        await runLocalGit(input.localDir, ["update-ref", headRef, graftCommit, currentHead], {
          timeout: 10_000,
          maxBuffer: 16 * 1024,
        });
        return;
      } catch (error) {
        if (isConcurrentRefUpdateError(error) && attempt < 4) continue;
        throw error;
      }
    }

    let mergedTree;
    try {
      mergedTree = await runLocalGit(input.localDir, ["merge-tree", "--write-tree", currentHead, input.importedHead], {
        timeout: 60_000,
        maxBuffer: 256 * 1024,
      });
    } catch (error) {
      throwIfRepositoryUnavailable(error);
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to merge concurrent SSH git histories for ${currentHead.slice(0, 12)} and ${input.importedHead.slice(0, 12)}: ${reason}`,
      );
    }
    const mergedTreeId = mergedTree.stdout.trim().split("\n")[0]?.trim() ?? "";
    if (!mergedTreeId) {
      throw new Error("Failed to compute a merged git tree for SSH workspace restore.");
    }

    const mergeCommit = await runLocalGit(
      input.localDir,
      [
        ...GIT_SYNC_COMMIT_IDENTITY_ARGS,
        "commit-tree",
        mergedTreeId,
        "-p",
        currentHead,
        "-p",
        input.importedHead,
        "-m",
        `Paperclip SSH sync merge ${input.importedHead.slice(0, 12)}`,
      ],
      {
        timeout: 60_000,
        maxBuffer: 64 * 1024,
      },
    );
    try {
      await runLocalGit(input.localDir, ["update-ref", headRef, mergeCommit.stdout.trim(), currentHead], {
        timeout: 10_000,
        maxBuffer: 16 * 1024,
      });
      return;
    } catch (error) {
      if (isConcurrentRefUpdateError(error) && attempt < 4) continue;
      throw error;
    }
  }

  throw new Error(`Failed to integrate concurrent SSH git history for ${input.importedHead.slice(0, 12)} after multiple retries.`);
}

async function clearRemoteDirectory(input: {
  spec: SshConnectionConfig;
  remoteDir: string;
  preserveEntries?: string[];
}): Promise<void> {
  const preservePatterns = (input.preserveEntries ?? [])
    .map((entry) => `! -name ${shellQuote(entry)}`)
    .join(" ");
  const script = [
    "set -e",
    `mkdir -p ${shellQuote(input.remoteDir)}`,
    `find ${shellQuote(input.remoteDir)} -mindepth 1 -maxdepth 1 ${preservePatterns} -exec rm -rf -- {} +`,
  ].join("\n");
  await runSshScript(input.spec, script, {
    timeoutMs: 30_000,
    maxBuffer: 256 * 1024,
  });
}

async function removeDeletedPathsOnSsh(input: {
  spec: SshConnectionConfig;
  remoteDir: string;
  deletedPaths: string[];
}): Promise<void> {
  if (input.deletedPaths.length === 0) return;
  const quotedPaths = input.deletedPaths.map((entry) => shellQuote(entry)).join(" ");
  const script = `cd ${shellQuote(input.remoteDir)} && rm -rf -- ${quotedPaths}`;
  await runSshScript(input.spec, script, {
    timeoutMs: 30_000,
    maxBuffer: 256 * 1024,
  });
}

const PROJECT_REPOSITORY_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

async function isLocalGitRepositoryRoot(localDir: string): Promise<boolean> {
  try {
    const toplevel = await runLocalGit(localDir, ["rev-parse", "--show-toplevel"], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    });
    const [directory, repository] = await Promise.all([
      fs.realpath(localDir),
      fs.realpath(toplevel.stdout.trim()),
    ]);
    return directory === repository;
  } catch (error) {
    throwIfRepositoryUnavailable(error);
    return false;
  }
}

export async function listLocalProjectRepositories(localDir: string): Promise<string[]> {
  const root = path.join(localDir, PROJECT_REPOSITORIES_DIR);
  const rootStat = await fs.lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!rootStat) return [];
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Invalid project repositories directory");
  }
  const repositories: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && PROJECT_REPOSITORY_STAGING_PATTERN.test(entry.name)) continue;
    if (!entry.isDirectory() || !PROJECT_REPOSITORY_NAME_PATTERN.test(entry.name)) {
      throw new Error("Invalid project repository directory");
    }
    const relative = `${PROJECT_REPOSITORIES_DIR}/${entry.name}`;
    if (!(await isLocalGitRepositoryRoot(path.join(localDir, relative)))) {
      throw new Error(`Project repository is not a Git checkout: ${relative}`);
    }
    repositories.push(relative);
  }
  return repositories.sort();
}

async function transportGitWorkspaceToSsh(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir: string;
  snapshot: LocalGitWorkspaceSnapshot;
  exclude?: string[];
  onProgress?: RuntimeProgressSink;
  progressLabel: string;
}): Promise<void> {
  await importGitWorkspaceToSsh({
    spec: input.spec,
    localDir: input.localDir,
    remoteDir: input.remoteDir,
    snapshot: input.snapshot,
    onProgress: input.onProgress,
  });
  await syncDirectoryToSsh({
    spec: input.spec,
    localDir: input.localDir,
    remoteDir: input.remoteDir,
    exclude: [".git", ".paperclip-runtime", ...(input.exclude ?? [])],
    onProgress: input.onProgress,
    progressLabel: input.progressLabel,
  });
  await removeDeletedPathsOnSsh({
    spec: input.spec,
    remoteDir: input.remoteDir,
    deletedPaths: input.snapshot.deletedPaths,
  });
}

async function excludeProjectRepositoriesOnSsh(spec: SshConnectionConfig, remoteDir: string): Promise<void> {
  const pattern = `/${PROJECT_REPOSITORIES_DIR}/`;
  const excludeFile = path.posix.join(remoteDir, ".git", "info", "exclude");
  await runSshScript(
    spec,
    `mkdir -p ${shellQuote(path.posix.dirname(excludeFile))} && ` +
      `{ grep -qxF ${shellQuote(pattern)} ${shellQuote(excludeFile)} 2>/dev/null || ` +
      `printf '\\n%s\\n' ${shellQuote(pattern)} >> ${shellQuote(excludeFile)}; }`,
    { timeoutMs: 30_000 },
  );
}

async function allocateLoopbackPort(host: string): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate a loopback port.")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function waitForCondition(
  fn: () => Promise<void>,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
  } = {},
): Promise<void> {
  const timeoutAt = Date.now() + (options.timeoutMs ?? 10_000);
  const intervalMs = options.intervalMs ?? 200;
  let lastError: unknown = null;
  while (Date.now() < timeoutAt) {
    try {
      await fn();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Timed out waiting for SSH fixture readiness.");
}

async function isPidRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readProcessCommand(pid: number): Promise<string | null> {
  for (const format of ["command=", "args="]) {
    try {
      const result = await execFileText("ps", ["-o", format, "-p", String(pid)], {
        timeout: 5_000,
        maxBuffer: 16 * 1024,
      });
      const command = result.stdout.trim();
      if (command.length > 0) {
        return command;
      }
    } catch {
      continue;
    }
  }

  return null;
}

async function isSshEnvLabFixtureProcess(state: Pick<SshEnvLabFixtureState, "pid" | "sshdConfigPath">): Promise<boolean> {
  if (!(await isPidRunning(state.pid))) {
    return false;
  }

  const command = await readProcessCommand(state.pid);
  if (!command) {
    return false;
  }

  return command.includes(state.sshdConfigPath);
}

export async function getSshEnvLabSupport(): Promise<SshEnvLabSupport> {
  if (process.platform === "darwin" && process.env.PAPERCLIP_ENABLE_DARWIN_SSH_ENV_LAB !== "1") {
    return {
      supported: false,
      reason: "SSH env-lab fixture is disabled on macOS; set PAPERCLIP_ENABLE_DARWIN_SSH_ENV_LAB=1 to opt in.",
    };
  }

  for (const command of ["ssh", "sshd", "ssh-keygen"]) {
    if (!(await commandExists(command))) {
      return {
        supported: false,
        reason: `Missing required command: ${command}`,
      };
    }
  }

  return {
    supported: true,
    reason: null,
  };
}

export function buildKnownHostsEntry(input: {
  host: string;
  port: number;
  publicKey: string;
}): string {
  return `[${input.host}]:${input.port} ${input.publicKey.trim()}`;
}

// Login-profile sourcing shared by runSshCommand and buildSshSpawnTarget.
// `command .` removes the POSIX special-builtin behavior of `.`: under dash
// (/bin/sh on Debian and Ubuntu), a bash-only line in a profile such as
// `export -a` would otherwise exit the whole shell before `|| true` runs. With
// `command .`, the profile stops at the failing line, the exports made before
// it stay in effect, and the wrapper goes on to run the command.
const LOGIN_PROFILE_SOURCE_LINES = [
  'if [ -f /etc/profile ]; then command . /etc/profile >/dev/null 2>&1 || true; fi',
  'if [ -f "$HOME/.profile" ]; then command . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
  'if [ -f "$HOME/.bash_profile" ]; then command . "$HOME/.bash_profile" >/dev/null 2>&1 || true; elif [ -f "$HOME/.bashrc" ]; then command . "$HOME/.bashrc" >/dev/null 2>&1 || true; fi',
  'if [ -f "$HOME/.zprofile" ]; then command . "$HOME/.zprofile" >/dev/null 2>&1 || true; fi',
];

export async function runSshCommand(
  config: SshConnectionConfig,
  remoteCommand: string,
  options: {
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  let cleanup: () => Promise<void> = () => Promise.resolve();
  try {
    const auth = await createSshAuthArgs(config);
    cleanup = auth.cleanup;
    const sshArgs = [...auth.args];
    const envEntries = Object.entries(ownRemoteCommandEnvironment(options.env, "ssh command") ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string");
    for (const [key] of envEntries) {
      if (!isValidShellEnvKey(key)) {
        throw new Error(`Invalid SSH environment variable key: ${key}`);
      }
    }

    // Mirror buildSshSpawnTarget: source the login profiles first, then run
    // `env KEY=VAL cmd` so user-supplied identity overrides win over anything a
    // profile re-exports. The SSH target is an operator-configured host, not a
    // Paperclip sandbox image, so it can expose `node` or an agent CLI only
    // through a login profile; a non-login SSH command would miss that PATH.
    // Source `/etc/profile` first so a host that exposes the PATH through
    // `/etc/profile.d` scripts still resolves node and the agent CLI.
    // The script no longer sources `nvm.sh`; a profile that adds nvm still runs.
    // .bash_profile typically sources .bashrc itself; only source .bashrc
    // directly when no .bash_profile exists, so a host that adds nvm in
    // .bashrc still resolves node without a double-run of the setup.
    const envArgs = envEntries.map(([key, value]) => `${key}=${shellQuote(value)}`);
    const remoteScript = [
      ...LOGIN_PROFILE_SOURCE_LINES,
      envArgs.length > 0
        ? `exec env ${envArgs.join(" ")} sh -c ${shellQuote(remoteCommand)}`
        : `exec sh -c ${shellQuote(remoteCommand)}`,
    ].join(" && ");

    sshArgs.push(
      "-p",
      String(config.port),
      `${config.username}@${config.host}`,
      `sh -c ${shellQuote(SSH_STDIN_COMMAND)}`,
    );

    return await spawnText("ssh", sshArgs, {
      stdin: Buffer.from(remoteScript).toString("base64") + "\n" + (options.stdin ?? ""),
      timeout: options.timeoutMs ?? 15_000,
      maxBuffer: options.maxBuffer ?? 1024 * 128,
    });
  } finally {
    await cleanup();
  }
}

export async function buildSshSpawnTarget(input: {
  spec: SshRemoteExecutionSpec;
  command: string;
  args: string[];
  env: Record<string, string>;
}): Promise<{
  command: string;
  args: string[];
  stdinPrefix: string;
  cleanup: () => Promise<void>;
}> {
  const env = ownRemoteCommandEnvironment(input.env, "ssh command");
  for (const key of Object.keys(env)) {
    if (!isValidShellEnvKey(key)) {
      throw new Error(`Invalid SSH environment variable key: ${key}`);
    }
  }
  const auth = await createSshAuthArgs(input.spec);
  const sshArgs = [...auth.args];
  const envArgs = Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => `${key}=${shellQuote(value)}`);
  const remoteCommandParts = [shellQuote(input.command), ...input.args.map((arg) => shellQuote(arg))].join(" ");
  // Source the login profiles first, then run `env KEY=VAL cmd` so
  // user-supplied identity overrides win over anything a profile re-exports.
  // The SSH target is an operator-configured host, not a Paperclip sandbox
  // image, so it can expose `node` or an agent CLI only through a login
  // profile; a non-login SSH command would miss that PATH. Source
  // `/etc/profile` first so a host that exposes the PATH through
  // `/etc/profile.d` scripts still resolves node and the agent CLI. The script
  // no longer sources `nvm.sh`; a profile that adds nvm still runs.
  // .bash_profile typically sources .bashrc itself; only source .bashrc
  // directly when no .bash_profile exists, so a host that adds nvm in
  // .bashrc still resolves node without a double-run of the setup.
  const remoteScript = [
    ...LOGIN_PROFILE_SOURCE_LINES,
    `cd ${shellQuote(input.spec.remoteCwd)}`,
    envArgs.length > 0
      ? `exec env ${envArgs.join(" ")} ${remoteCommandParts}`
      : `exec ${remoteCommandParts}`,
  ].join(" && ");

  sshArgs.push(
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(SSH_STDIN_COMMAND)}`,
  );

  return {
    command: "ssh",
    args: sshArgs,
    stdinPrefix: Buffer.from(remoteScript).toString("base64") + "\n",
    cleanup: auth.cleanup,
  };
}

export async function syncDirectoryToSsh(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir: string;
  exclude?: string[];
  followSymlinks?: boolean;
  onProgress?: RuntimeProgressSink;
  progressLabel?: string;
}): Promise<void> {
  const auth = await createSshAuthArgs(input.spec);
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(`mkdir -p ${shellQuote(input.remoteDir)} && tar -xf - -C ${shellQuote(input.remoteDir)}`)}`,
  ];

  // tar's archive size isn't known until tar finishes, so estimate it from the
  // local file sizes and clamp the reported percent to 99% until the pipe closes.
  // The estimate walk runs concurrently with the transfer so it never delays the
  // pipe from opening on large workspaces.
  const progress = input.onProgress
    ? createTransferProgress({
      onProgress: input.onProgress,
      phase: "Syncing",
      direction: "to",
      label: input.progressLabel,
      totalBytes: estimateLocalDirSize({
        localDir: input.localDir,
        exclude: input.exclude,
        followSymlinks: input.followSymlinks,
      }),
      estimated: true,
    })
    : null;

  try {
    await new Promise<void>((resolve, reject) => {
    const tarArgs = [
      ...(input.followSymlinks ? ["-h"] : []),
      "-C",
      input.localDir,
      ...tarExcludeArgs(input.exclude),
      "-cf",
      "-",
      ".",
    ];
    const tar = spawn("tar", tarArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env: tarSpawnEnv(),
    });
    const ssh = spawn("ssh", sshArgs, {
      stdio: ["pipe", "ignore", "pipe"],
    });

    let tarStderr = "";
    let sshStderr = "";
    let settled = false;
    let tarExited = false;
    let sshExited = false;
    let tarExitCode: number | null = null;
    let sshExitCode: number | null = null;

    const maybeFinish = () => {
      if (settled || !tarExited || !sshExited) {
        return;
      }
      settled = true;
      if ((tarExitCode ?? 0) !== 0) {
        reject(new Error(tarStderr.trim() || `tar exited with code ${tarExitCode ?? -1}`));
        return;
      }
      if ((sshExitCode ?? 0) !== 0) {
        reject(new Error(sshStderr.trim() || `ssh exited with code ${sshExitCode ?? -1}`));
        return;
      }
      resolve();
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      tar.kill("SIGTERM");
      ssh.kill("SIGTERM");
      reject(error);
    };

    if (progress) {
      progress.counter.on("error", fail);
      tar.stdout?.pipe(progress.counter).pipe(ssh.stdin ?? null);
    } else {
      tar.stdout?.pipe(ssh.stdin ?? null);
    }
    tar.stderr?.on("data", (chunk) => {
      tarStderr += String(chunk);
    });
    ssh.stderr?.on("data", (chunk) => {
      sshStderr += String(chunk);
    });

    tar.on("error", fail);
    ssh.on("error", fail);
    tar.on("close", (code) => {
      tarExited = true;
      tarExitCode = code;
      maybeFinish();
    });
    ssh.on("close", (code) => {
      sshExited = true;
      sshExitCode = code;
      maybeFinish();
    });
    }).finally(auth.cleanup);
    await progress?.finish();
  } catch (error) {
    await progress?.fail();
    throw error;
  }
}

export async function syncDirectoryFromSsh(input: {
  spec: SshRemoteExecutionSpec;
  remoteDir: string;
  localDir: string;
  exclude?: string[];
  onProgress?: RuntimeProgressSink;
  progressLabel?: string;
}): Promise<void> {
  const excludePatterns = tarExcludePatterns(input.exclude);
  if (excludePatterns.some((pattern) => pattern.includes("\n"))) {
    throw new Error("SSH workspace restore: an exclude pattern contains a newline");
  }
  const auth = await createSshAuthArgs(input.spec);
  const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-sync-back-"));
  // The excludes go over stdin into a file on the host, not into the command:
  // the list can be longer than the 128 KiB Linux allows for one argument.
  const remoteTarScript = [
    'f=$(mktemp "${TMPDIR:-/tmp}/paperclip-tar-exclude.XXXXXXXXXX") || exit 1',
    `trap 'rm -f "$f"' EXIT`,
    'cat > "$f" || exit 1',
    `cd ${shellQuote(input.remoteDir)} && tar -X "$f" -cf - .`,
  ].join("\n");
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(remoteTarScript)}`,
  ];

  // The remote tar size isn't known locally, so probe the remote directory for
  // an estimate (clamped to 99%). The probe runs concurrently with the transfer
  // so its round-trip never delays the restore; when it is unavailable we report
  // bytes received in MB mode with a terminal completion line.
  const progress = input.onProgress
    ? createTransferProgress({
      onProgress: input.onProgress,
      phase: "Restoring",
      direction: "from",
      label: input.progressLabel,
      totalBytes: probeRemoteDirSize({ spec: input.spec, remoteDir: input.remoteDir }),
      estimated: true,
    })
    : null;

  try {
    await new Promise<void>((resolve, reject) => {
      const ssh = spawn("ssh", sshArgs, {
        stdio: ["pipe", "pipe", "pipe"],
      });
      // A failed write (ssh gone) shows up as ssh's own exit error.
      ssh.stdin?.on("error", () => undefined);
      ssh.stdin?.end(`${excludePatterns.join("\n")}\n`);
      const tar = spawn("tar", ["-xf", "-", "-C", stagingDir], {
        stdio: ["pipe", "ignore", "pipe"],
        env: tarSpawnEnv(),
      });

      let sshStderr = "";
      let tarStderr = "";
      let settled = false;
      let sshExited = false;
      let tarExited = false;
      let sshExitCode: number | null = null;
      let tarExitCode: number | null = null;

      const maybeFinish = () => {
        if (settled || !sshExited || !tarExited) return;
        settled = true;
        if ((sshExitCode ?? 0) !== 0) {
          reject(new Error(sshStderr.trim() || `ssh exited with code ${sshExitCode ?? -1}`));
          return;
        }
        if ((tarExitCode ?? 0) !== 0) {
          reject(new Error(tarStderr.trim() || `tar exited with code ${tarExitCode ?? -1}`));
          return;
        }
        resolve();
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        ssh.kill("SIGTERM");
        tar.kill("SIGTERM");
        reject(error);
      };

      if (progress) {
        progress.counter.on("error", fail);
        ssh.stdout?.pipe(progress.counter).pipe(tar.stdin ?? null);
      } else {
        ssh.stdout?.pipe(tar.stdin ?? null);
      }
      ssh.stderr?.on("data", (chunk) => {
        sshStderr += String(chunk);
      });
      tar.stderr?.on("data", (chunk) => {
        tarStderr += String(chunk);
      });

      ssh.on("error", fail);
      tar.on("error", fail);
      ssh.on("close", (code) => {
        sshExited = true;
        sshExitCode = code;
        maybeFinish();
      });
      tar.on("close", (code) => {
        tarExited = true;
        tarExitCode = code;
        maybeFinish();
      });
    });
    await progress?.finish();

    await clearLocalDirectory(input.localDir);
    await copyDirectoryContents(stagingDir, input.localDir);
  } catch (error) {
    await progress?.fail();
    throw error;
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    await auth.cleanup();
  }
}

export async function prepareWorkspaceForSshExecution(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir?: string;
  onProgress?: RuntimeProgressSink;
  workspaceFileMode?: "all";
  workspaceExclude?: string[];
}): Promise<{ gitBacked: boolean; repositories?: string[]; excludedPaths?: string[]; buildOutputExclude?: string[];
  repositoryBuildOutputExcludes?: Record<string, string[]> }> {
  const remoteDir = input.remoteDir ?? input.spec.remoteCwd;
  const gitSnapshot = input.workspaceFileMode === "all" ? null : await readLocalGitWorkspaceSnapshot(input.localDir);
  const excludedPaths = await listProjectRepositoryStagingPaths(input.localDir);
  const excludedResult = excludedPaths.length > 0 ? { excludedPaths } : {};
  const buildOutputExclude = input.workspaceFileMode === "all" ? [] : anchoredExcludes(await listLocalSkippedBuildPaths(input.localDir));

  if (gitSnapshot) {
    const repositories = await listLocalProjectRepositories(input.localDir);
    await transportGitWorkspaceToSsh({
      spec: input.spec,
      localDir: input.localDir,
      remoteDir,
      snapshot: gitSnapshot,
      exclude: [...(repositories.length > 0 ? [PROJECT_REPOSITORIES_DIR] : excludedPaths), ...buildOutputExclude],
      onProgress: input.onProgress,
      progressLabel: "workspace",
    });
    if (repositories.length > 0) {
      await excludeProjectRepositoriesOnSsh(input.spec, remoteDir);
    }
    const repositoryBuildOutputExcludes: Record<string, string[]> = {};
    for (const relative of repositories) {
      const localDir = path.join(input.localDir, relative);
      const snapshot = await readLocalGitWorkspaceSnapshot(localDir);
      if (!snapshot) throw new Error(`Cannot read the Git state of project repository: ${relative}`);
      const repositoryExclude = anchoredExcludes(await listLocalSkippedBuildPaths(localDir));
      repositoryBuildOutputExcludes[relative] = repositoryExclude;
      await transportGitWorkspaceToSsh({
        spec: input.spec,
        localDir,
        remoteDir: path.posix.join(remoteDir, relative),
        snapshot,
        exclude: repositoryExclude,
        onProgress: input.onProgress,
        progressLabel: relative,
      });
    }
    return { gitBacked: true, ...(repositories.length > 0 ? { repositories } : {}), ...excludedResult, buildOutputExclude,
      repositoryBuildOutputExcludes };
  }

  await clearRemoteDirectory({
    spec: input.spec,
    remoteDir,
    preserveEntries: [".paperclip-runtime"],
  });
  await syncDirectoryToSsh({
    spec: input.spec,
    localDir: input.localDir,
    remoteDir,
    exclude: [".paperclip-runtime", ...excludedPaths, ...(input.workspaceFileMode === "all" ? input.workspaceExclude ?? [] : []),
      ...buildOutputExclude],
    onProgress: input.onProgress,
    progressLabel: "workspace",
  });
  return { gitBacked: false, ...excludedResult, buildOutputExclude, repositoryBuildOutputExcludes: {} };
}

export async function restoreWorkspaceFromSshExecution(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir?: string;
  baselineSnapshot?: DirectorySnapshot;
  restoreGitHistory?: boolean;
  onProgress?: RuntimeProgressSink;
  onNotice?: RuntimeProgressSink;
  repositories?: Array<{ path: string; baselineSnapshot?: DirectorySnapshot }>;
  skipBuildOutput?: boolean;
}): Promise<void> {
  const remoteDir = input.remoteDir ?? input.spec.remoteCwd;
  const repositories = input.repositories ?? [];
  for (const repository of repositories) {
    if (
      path.posix.dirname(repository.path) !== PROJECT_REPOSITORIES_DIR ||
      !PROJECT_REPOSITORY_NAME_PATTERN.test(path.posix.basename(repository.path))
    ) {
      throw new Error(`Invalid project repository path: ${repository.path}`);
    }
    if (input.baselineSnapshot && !repository.baselineSnapshot) {
      throw new Error(`Project repository has no workspace baseline: ${repository.path}`);
    }
  }
  if (
    input.baselineSnapshot &&
    repositories.length > 0 &&
    !input.baselineSnapshot.exclude.includes(PROJECT_REPOSITORIES_DIR)
  ) {
    throw new Error(`Workspace baseline must exclude ${PROJECT_REPOSITORIES_DIR} when project repositories are restored separately`);
  }
  const folders = [input.localDir, ...repositories.map((repository) => path.join(input.localDir, repository.path))];
  await withRepositoryNotices((message) => (input.onNotice ?? input.onProgress)?.(message), () => withServerRepositoriesHeld(folders, () => restoreRepositoriesFromSsh(input, repositories, remoteDir)));
}

async function restoreRepositoriesFromSsh(
  input: Parameters<typeof restoreWorkspaceFromSshExecution>[0],
  repositories: NonNullable<Parameters<typeof restoreWorkspaceFromSshExecution>[0]["repositories"]>,
  remoteDir: string,
): Promise<void> {
  for (const repository of repositories) {
    await restoreWorkspaceRootFromSsh({
      spec: input.spec,
      localDir: path.join(input.localDir, repository.path),
      remoteDir: path.posix.join(remoteDir, repository.path),
      baselineSnapshot: repository.baselineSnapshot,
      restoreGitHistory: input.restoreGitHistory,
      onProgress: input.onProgress,
      onNotice: input.onNotice,
      progressLabel: repository.path,
      skipBuildOutput: input.skipBuildOutput,
    });
  }
  await restoreWorkspaceRootFromSsh({
    spec: input.spec,
    localDir: input.localDir,
    remoteDir,
    baselineSnapshot: input.baselineSnapshot,
    restoreGitHistory: input.restoreGitHistory,
    onProgress: input.onProgress,
    onNotice: input.onNotice,
    progressLabel: "workspace",
    hasProjectRepositories: repositories.length > 0,
    skipBuildOutput: input.skipBuildOutput,
  });
}

async function restoreWorkspaceRootFromSsh(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir: string;
  baselineSnapshot?: DirectorySnapshot;
  restoreGitHistory?: boolean;
  onProgress?: RuntimeProgressSink;
  onNotice?: RuntimeProgressSink;
  progressLabel: string;
  hasProjectRepositories?: boolean;
  skipBuildOutput?: boolean;
}): Promise<void> {
  const remoteDir = input.remoteDir;
  if (input.baselineSnapshot && input.skipBuildOutput) {
    const skipped = await listSshSkippedBuildPaths(input.spec, remoteDir);
    // Paths skipped at upload stay skipped on the way back, so their local
    // copy is kept, unless the run has since made Git track files under them.
    const uploadSkipped = input.baselineSnapshot.exclude
      .filter((entry) => entry.startsWith("/"))
      .map((entry) => entry.slice(1));
    const nowTracked = await listSshTrackedPaths(input.spec, remoteDir, uploadSkipped);
    if (skipped.length > 0 || nowTracked.size > 0) {
      const keptExclude = input.baselineSnapshot.exclude
        .filter((entry) => !(entry.startsWith("/") && nowTracked.has(entry.slice(1))));
      const baselineSnapshot = await selectDirectorySnapshot(input.baselineSnapshot, {
        omit: skipped,
        exclude: [...new Set([...keptExclude, ...anchoredExcludes(skipped)])],
        ignoredPaths: input.baselineSnapshot.ignoredPaths,
      });
      try {
        await restoreWorkspaceRootFromSsh({ ...input, baselineSnapshot, skipBuildOutput: false });
      } finally {
        await disposeDirectorySnapshot(baselineSnapshot);
      }
      return;
    }
  }
  if (input.baselineSnapshot) {
    const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-sync-back-"));
    const importedRef = input.restoreGitHistory
      ? `refs/paperclip/ssh-sync/imported/${randomUUID()}`
      : null;
    try {
      const importedHead = input.restoreGitHistory
        ? await exportGitWorkspaceFromSsh({
          spec: input.spec,
          remoteDir,
          localDir: input.localDir,
          importedRef: importedRef ?? undefined,
          resetLocalWorkspace: false,
          onProgress: input.onProgress,
        })
        : null;
      await syncDirectoryFromSsh({
        spec: input.spec,
        remoteDir,
        localDir: stagingDir,
        exclude: input.baselineSnapshot.exclude,
        onProgress: input.onProgress,
        progressLabel: input.progressLabel,
      });
      await mergeDirectoryWithBaseline({
        baseline: input.baselineSnapshot,
        sourceDir: stagingDir,
        targetDir: input.localDir,
        checkRepositories: true,
        runDir: remoteDir,
        onRepositoryFilesLeftOut: (message) => (input.onNotice ?? input.onProgress)?.(message),
        onFilesNotWritten: (message) => (input.onNotice ?? input.onProgress)?.(message),
        // Git history advances via integrateImportedGitHead; the working tree
        // still comes from the remote file snapshot so dirty remote edits win.
        beforeApply: importedHead
          ? async () => {
            await integrateImportedGitHead({
              localDir: input.localDir,
              importedHead,
            });
          }
          : undefined,
        // integrateImportedGitHead moves the branch with update-ref, which leaves the index
        // on the old tip. Reset it to HEAD as the sandbox restore does (#8595).
        afterApply: importedHead
          ? async () => {
            await resetLocalGitIndexToHead({ localDir: input.localDir });
          }
          : undefined,
      });
    } finally {
      if (importedRef) {
        await runLocalGit(input.localDir, ["update-ref", "-d", importedRef], {
          timeout: 10_000,
          maxBuffer: 16 * 1024,
        }).catch(() => undefined);
      }
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return;
  }
  const excluded = [".paperclip-runtime"];
  if (await readLocalGitWorkspaceSnapshot(input.localDir)) {
    excluded.push(".git");
    if (input.hasProjectRepositories) excluded.push(PROJECT_REPOSITORIES_DIR);
    await exportGitWorkspaceFromSsh({
      spec: input.spec,
      remoteDir,
      localDir: input.localDir,
      onProgress: input.onProgress,
    });
  }
  await fs.mkdir(input.localDir, { recursive: true });
  const baseline = await captureDirectorySnapshot(input.localDir, { exclude: excluded.map((name) => `*/${name}`), diskBacked: true });
  const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-sync-back-"));
  try {
    await syncDirectoryFromSsh({
      spec: input.spec,
      remoteDir,
      localDir: stagingDir,
      exclude: excluded,
      onProgress: input.onProgress,
      progressLabel: input.progressLabel,
    });
    await mergeDirectoryWithBaseline({
      baseline,
      sourceDir: stagingDir,
      targetDir: input.localDir,
      checkRepositories: true,
      runDir: remoteDir,
      onRepositoryFilesLeftOut: (message) => (input.onNotice ?? input.onProgress)?.(message),
      onFilesNotWritten: (message) => (input.onNotice ?? input.onProgress)?.(message),
    });
  } finally {
    await disposeDirectorySnapshot(baseline);
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// The workspace probe prints this line and exits with this status only when
// the configured path itself is unusable for the SSH user. The shell's own
// message stays on stderr for the owner.
const SSH_WORKSPACE_PATH_UNAVAILABLE_MARKER = "paperclip:ssh-workspace-path-unavailable";
const SSH_WORKSPACE_PATH_UNAVAILABLE_EXIT = 73;

/**
 * The remote script that creates and enters the workspace path. It runs under
 * LC_ALL=C, so `mkdir` reports its reason in stable English on glibc, musl and
 * BSD hosts. It marks the failure only when the path itself is unusable for the
 * SSH user: `mkdir` refuses it for permission (including a protected macOS
 * folder or an immutable Linux folder), a read-only file system or a file in
 * its place, or `cd` cannot enter an existing path that is not a
 * searchable folder (dash's `cd` names no reason). Any other failure, such as
 * an I/O error, a stale mount or a full disk, exits 1 without the marker and
 * stays an unexpected setup failure.
 */
export function buildSshWorkspaceProbeCommand(remoteWorkspacePath: string): string {
  const mark = `printf '%s\\n' '${SSH_WORKSPACE_PATH_UNAVAILABLE_MARKER}' >&2; exit ${SSH_WORKSPACE_PATH_UNAVAILABLE_EXIT}`;
  return [
    "LC_ALL=C; export LC_ALL",
    `workspace=${shellQuote(remoteWorkspacePath)}`,
    'if ! refusal=$(mkdir -p "$workspace" 2>&1); then',
    '  printf \'%s\\n\' "$refusal" >&2',
    '  case $refusal in',
    `    *"Permission denied"*|*"Operation not permitted"*|*"Read-only file system"*|*"Not a directory"*|*"File exists"*) ${mark} ;;`,
    "  esac",
    "  exit 1",
    "fi",
    'if ! cd "$workspace"; then',
    `  if [ ! -d "$workspace" ] || [ ! -x "$workspace" ]; then ${mark}; fi`,
    "  exit 1",
    "fi",
    "pwd",
  ].join("\n");
}

export async function ensureSshWorkspaceReady(
  config: SshConnectionConfig,
): Promise<{ remoteCwd: string }> {
  const result = await runSshCommand(config, buildSshWorkspaceProbeCommand(config.remoteWorkspacePath));
  return {
    remoteCwd: result.stdout.trim(),
  };
}

// OpenSSH exits 255 for its own failures. These client messages name a host
// that could not be reached or a session that the host or network dropped.
const SSH_TRANSPORT_FAILURE_OUTPUT =
  /connection refused|connection timed out|operation timed out|no route to host|network is unreachable|connection reset|connection closed by|closed by remote host|kex_exchange_identification|broken pipe/i;
// Credentials, host keys and host names do not change on a retry.
const SSH_PERMANENT_FAILURE_OUTPUT =
  /permission denied|host key verification failed|remote host identification has changed|could not resolve hostname|bad configuration option|load key/i;

/**
 * Whether a failed `runSshCommand` shows that the local ssh client could not
 * reach the host or lost its session: exit status 255 with no output, or with
 * a connection-level client message. Use it only for a remote command that
 * cannot exit 255 itself, such as `ensureSshWorkspaceReady`. Authentication,
 * host key, name resolution and local configuration failures do not count,
 * and neither does a command that this module stopped at its deadline.
 */
export function isSshTransportFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as { code?: unknown; killed?: unknown; stderr?: unknown; stdout?: unknown };
  if (failure.code !== 255 || failure.killed === true) return false;
  const stderr = typeof failure.stderr === "string" ? failure.stderr.trim() : "";
  const stdout = typeof failure.stdout === "string" ? failure.stdout.trim() : "";
  if (stderr.length === 0) return stdout.length === 0;
  return !SSH_PERMANENT_FAILURE_OUTPUT.test(stderr) && SSH_TRANSPORT_FAILURE_OUTPUT.test(stderr);
}

/**
 * The remote shell's refusal when a failed `ensureSshWorkspaceReady` shows
 * that the SSH user cannot create or enter the configured remote workspace
 * path; otherwise null. Only the host owner can repair that, by choosing
 * another path or granting the SSH user access, so a retry repeats it. Only
 * the probe's own marker counts: transport failures (exit 255), other host
 * file system errors, and commands stopped at their deadline return null.
 */
export function readSshWorkspacePathRefusal(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const failure = error as { code?: unknown; killed?: unknown; stderr?: unknown };
  if (failure.code !== SSH_WORKSPACE_PATH_UNAVAILABLE_EXIT || failure.killed === true) return null;
  const lines = (typeof failure.stderr === "string" ? failure.stderr : "").split("\n");
  if (!lines.some((line) => line.trim() === SSH_WORKSPACE_PATH_UNAVAILABLE_MARKER)) return null;
  const refusal = lines.filter((line) => line.trim() !== SSH_WORKSPACE_PATH_UNAVAILABLE_MARKER).join("\n").trim();
  return refusal || "The remote shell could not create or enter the folder.";
}

const SSH_ENV_LAB_FIXTURE_PATH_FIELDS = [
  "rootDir",
  "workspaceDir",
  "statePath",
  "clientPrivateKeyPath",
  "clientPublicKeyPath",
  "hostPrivateKeyPath",
  "hostPublicKeyPath",
  "authorizedKeysPath",
  "knownHostsPath",
  "sshdConfigPath",
  "sshdLogPath",
] as const satisfies readonly (keyof SshEnvLabFixtureState)[];

// True when candidate is an absolute path equal to rootDir or nested under
// it. Used to reject a state file whose paths point outside the fixture
// root it was read from.
function isPathRootedAt(candidate: string, rootDir: string): boolean {
  if (!path.isAbsolute(candidate)) return false;
  if (candidate === rootDir) return true;
  const relative = path.relative(rootDir, candidate);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

// The state file is untrusted input: any local process running as the same
// user can write one. A forged pid or an empty sshdConfigPath would weaken
// isSshEnvLabFixtureProcess's identity check — an empty string is a
// substring of every command line, so it would match any running process.
// Reject a state file that fails this check before any identity check or
// signal runs against it.
function isValidSshEnvLabFixtureState(
  raw: SshEnvLabFixtureState,
  expectedRootDir: string,
): boolean {
  if (!Number.isSafeInteger(raw.pid) || raw.pid <= 0) return false;
  if (raw.rootDir !== expectedRootDir) return false;

  for (const field of SSH_ENV_LAB_FIXTURE_PATH_FIELDS) {
    const value = raw[field];
    if (typeof value !== "string" || !isPathRootedAt(value, expectedRootDir)) {
      return false;
    }
  }

  const expectedSshdConfigPath = path.join(expectedRootDir, "sshd_config");
  if (raw.sshdConfigPath.length === 0 || raw.sshdConfigPath !== expectedSshdConfigPath) {
    return false;
  }

  return true;
}

export async function readSshEnvLabFixtureState(
  statePath: string,
): Promise<SshEnvLabFixtureState | null> {
  try {
    // Resolve a relative statePath against the current working directory
    // before use. The state validator below only accepts absolute paths, and
    // a relative statePath must resolve to the same absolute directory every
    // time a caller reads it, no matter the process working directory.
    const resolvedStatePath = path.resolve(statePath);
    const raw = JSON.parse(await fs.readFile(resolvedStatePath, "utf8")) as SshEnvLabFixtureState;
    if (!raw || raw.kind !== "ssh_openbsd") return null;
    if (!isValidSshEnvLabFixtureState(raw, path.dirname(resolvedStatePath))) return null;
    return raw;
  } catch {
    return null;
  }
}

async function waitUntilFixtureProcessExits(
  state: Pick<SshEnvLabFixtureState, "pid" | "sshdConfigPath">,
  timeoutMs: number,
  intervalMs = 100,
): Promise<boolean> {
  const timeoutAt = Date.now() + timeoutMs;
  while (true) {
    if (!(await isSshEnvLabFixtureProcess(state))) return true;
    if (Date.now() >= timeoutAt) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// Sends a signal to a pid and treats an already-dead process as success.
// The identity check that runs before this call is not free: it spawns
// `ps`, which opens a real gap between the check and the signal. If the
// process exits inside that gap, `process.kill` throws ESRCH even though
// the outcome the caller wants (the process is gone) already holds. Any
// other error, such as EPERM for a pid that belongs to another user, must
// still propagate.
function signalFixtureProcess(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

// Bounded shutdown escalation shared by every caller that must stop a
// fixture process: send SIGTERM, wait, re-check process identity (the pid
// can be reused in the gap between two signals), then SIGKILL, then wait
// again. Returns true only when the listener is confirmed gone.
async function escalateSshEnvLabFixtureShutdown(
  state: Pick<SshEnvLabFixtureState, "pid" | "sshdConfigPath">,
): Promise<boolean> {
  if (!(await isSshEnvLabFixtureProcess(state))) return true;

  if (!signalFixtureProcess(state.pid, "SIGTERM")) return true;
  if (await waitUntilFixtureProcessExits(state, 5_000)) return true;

  if (!(await isSshEnvLabFixtureProcess(state))) return true;
  if (!signalFixtureProcess(state.pid, "SIGKILL")) return true;
  if (await waitUntilFixtureProcessExits(state, 2_000)) return true;

  return !(await isSshEnvLabFixtureProcess(state));
}

// Accepts a state path or an already-read state so a caller that already
// holds the fixture state in memory does not have to depend on the state
// file, which a teardown step may have already removed.
export async function stopSshEnvLabFixture(
  stateOrPath: string | SshEnvLabFixtureState,
): Promise<boolean> {
  const state = typeof stateOrPath === "string"
    ? await readSshEnvLabFixtureState(stateOrPath)
    : stateOrPath;
  if (!state) return false;

  if (!(await escalateSshEnvLabFixtureShutdown(state))) {
    throw new Error(
      `SSH env-lab fixture did not stop: pid ${state.pid} on port ${state.port} is still running after SIGKILL.`,
    );
  }

  // Remove the root directory only after the listener process is confirmed
  // gone. Removing it earlier would delete the state file the process needs
  // for a later stop attempt to find and signal it.
  await fs.rm(state.rootDir, { recursive: true, force: true }).catch(() => undefined);
  return true;
}

export async function startSshEnvLabFixture(input: {
  statePath: string;
  bindHost?: string;
  host?: string;
  // Test-only. Shortens the readiness wait below its 10 second default, so
  // a regression test can force the start-failure cleanup path without a
  // real 10 second wait.
  readinessTimeoutMs?: number;
}): Promise<SshEnvLabFixtureState> {
  // Resolve a relative statePath against the current working directory once,
  // up front. Every derived path (rootDir and the persisted statePath field)
  // must be absolute, so the state validator in readSshEnvLabFixtureState
  // accepts the file that this function writes.
  const statePath = path.resolve(input.statePath);
  const existing = await readSshEnvLabFixtureState(statePath);
  if (existing && await isSshEnvLabFixtureProcess(existing)) {
    return existing;
  }
  if (existing) {
    await fs.rm(existing.rootDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const support = await getSshEnvLabSupport();
  if (!support.supported) {
    throw new Error(`SSH env-lab fixture is unavailable: ${support.reason}`);
  }
  const sshdPath = await resolveCommandPath("sshd");
  if (!sshdPath) {
    throw new Error("SSH env-lab fixture is unavailable: missing required command: sshd");
  }

  const bindHost = input.bindHost ?? "127.0.0.1";
  const host = input.host ?? bindHost;
  const rootDir = path.dirname(statePath);
  await fs.mkdir(rootDir, { recursive: true });

  const username = os.userInfo().username;
  const port = await allocateLoopbackPort(bindHost);
  const workspaceDir = path.join(rootDir, "workspace");
  const clientPrivateKeyPath = path.join(rootDir, "client_key");
  const clientPublicKeyPath = `${clientPrivateKeyPath}.pub`;
  const hostPrivateKeyPath = path.join(rootDir, "host_key");
  const hostPublicKeyPath = `${hostPrivateKeyPath}.pub`;
  const authorizedKeysPath = path.join(rootDir, "authorized_keys");
  const knownHostsPath = path.join(rootDir, "known_hosts");
  const sshdConfigPath = path.join(rootDir, "sshd_config");
  const sshdLogPath = path.join(rootDir, "sshd.log");
  const sshdPidPath = path.join(rootDir, "sshd.pid");

  await fs.mkdir(workspaceDir, { recursive: true });
  await execFileText("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", clientPrivateKeyPath], {
    timeout: 15_000,
  });
  await execFileText("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostPrivateKeyPath], {
    timeout: 15_000,
  });

  await fs.copyFile(clientPublicKeyPath, authorizedKeysPath);
  const hostPublicKey = (await execFileText("ssh-keygen", ["-y", "-f", hostPrivateKeyPath], {
    timeout: 15_000,
  })).stdout.trim();
  await fs.writeFile(
    knownHostsPath,
    `${buildKnownHostsEntry({ host, port, publicKey: hostPublicKey })}\n`,
    { mode: 0o600 },
  );
  await fs.writeFile(
    sshdConfigPath,
    [
      `Port ${port}`,
      `ListenAddress ${bindHost}`,
      `HostKey ${hostPrivateKeyPath}`,
      `PidFile ${sshdPidPath}`,
      `AuthorizedKeysFile ${authorizedKeysPath}`,
      "PasswordAuthentication no",
      "ChallengeResponseAuthentication no",
      "KbdInteractiveAuthentication no",
      "PubkeyAuthentication yes",
      "PermitRootLogin no",
      "UsePAM no",
      "StrictModes no",
      `AllowUsers ${username}`,
      "LogLevel VERBOSE",
      "PrintMotd no",
      "UseDNS no",
      "Subsystem sftp internal-sftp",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  const child = spawn(sshdPath, ["-D", "-f", sshdConfigPath, "-E", sshdLogPath], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const state: SshEnvLabFixtureState = {
    kind: "ssh_openbsd",
    bindHost,
    host,
    port,
    username,
    rootDir,
    workspaceDir,
    statePath,
    pid: child.pid ?? 0,
    createdAt: new Date().toISOString(),
    clientPrivateKeyPath,
    clientPublicKeyPath,
    hostPrivateKeyPath,
    hostPublicKeyPath,
    authorizedKeysPath,
    knownHostsPath,
    sshdConfigPath,
    sshdLogPath,
  };

  if (!state.pid) {
    throw new Error("Failed to start SSH env-lab fixture.");
  }

  try {
    await waitForCondition(async () => {
      if (!(await isPidRunning(state.pid))) {
        const logOutput = await fs.readFile(sshdLogPath, "utf8").catch(() => "");
        throw new Error(logOutput || "SSH env-lab fixture exited before becoming ready.");
      }
      const config = await buildSshEnvLabFixtureConfig(state);
      await ensureSshWorkspaceReady(config);
    }, { timeoutMs: input.readinessTimeoutMs ?? 10_000, intervalMs: 250 });
    await fs.writeFile(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
    return state;
  } catch (error) {
    // No state file exists on this path yet, so a later stopSshEnvLabFixture
    // call can never find this pid. Escalate and wait for exit here, the
    // same way stopSshEnvLabFixture does, before the root directory goes
    // away — otherwise a slow-to-exit sshd survives as an orphan with its
    // root directory already gone.
    const stopped = await escalateSshEnvLabFixtureShutdown(state);
    if (stopped) {
      await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    } else {
      const survivalNote =
        `SSH env-lab fixture pid ${state.pid} on port ${state.port} is still running after SIGKILL. ` +
        `Kept ${rootDir} for inspection; no state file exists to target it with a later stop call.`;
      if (error instanceof Error) {
        error.message = `${error.message}\n${survivalNote}`;
      } else {
        console.error(survivalNote);
      }
    }
    throw error;
  }
}

export async function buildSshEnvLabFixtureConfig(
  state: SshEnvLabFixtureState,
): Promise<SshConnectionConfig> {
  const [privateKey, knownHosts] = await Promise.all([
    fs.readFile(state.clientPrivateKeyPath, "utf8"),
    fs.readFile(state.knownHostsPath, "utf8"),
  ]);
  return {
    host: state.host,
    port: state.port,
    username: state.username,
    remoteWorkspacePath: state.workspaceDir,
    privateKey,
    knownHosts,
    strictHostKeyChecking: true,
  };
}

export async function readSshEnvLabFixtureStatus(statePath: string): Promise<{
  running: boolean;
  state: SshEnvLabFixtureState | null;
}> {
  const state = await readSshEnvLabFixtureState(statePath);
  if (!state) {
    return { running: false, state: null };
  }
  return {
    running: await isSshEnvLabFixtureProcess(state),
    state,
  };
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

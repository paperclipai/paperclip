import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { lstatSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_CLI_TOKEN_DIR,
  ANTIGRAVITY_CLI_TOKEN_FILE,
  antigravityCliStoredTokenFromCanonical,
} from "./antigravity-auth.js";
import {
  ANTIGRAVITY_CLI_CLOSURE_MANIFEST,
  antigravityCliRuntimeCachePath,
} from "./antigravity-cli-installation.js";
import { ANTIGRAVITY_CLI_DISTRIBUTION, type AntigravityCliTarget } from "./antigravity-cli-pins.js";
import { antigravityNativeDistributionSpec } from "./antigravity-installation.js";
import { antigravityPrivateEnvironment, retireAntigravityProcess } from "./antigravity-process.js";
import { AntigravityRuntimeUnavailableError } from "./antigravity-runtime-unavailable.js";
import { verifyNativeAcpxInstallation } from "./installation-integrity.js";
import type { NativeAcpxDistributionInput } from "./native-distribution-integrity.js";

const USAGE_TIMEOUT_MS = 20_000;
const USAGE_MAX_BYTES = 1_000_000;
const AUTH_PROMPT_TAIL_CHARS = 4_096;
const AUTH_REQUIRED_PATTERN =
  /Authentication required|Waiting for authentication|Please sign in to view account usage/i;
const USAGE_SUBCOMMAND_MIN = [1, 5, 22] as const;
const USAGE_SLASH_COMMAND_MIN = [1, 5, 16] as const;
export const MAX_CONCURRENT_ANTIGRAVITY_USAGE_PROBES = 2;

let activeAntigravityUsageProbes = 0;

export type AntigravityUsageErrorCode =
  | "authentication_required"
  | "unsupported"
  | "rate_limited"
  | "provider_unavailable"
  | "invalid_response";

export class AntigravityUsageError extends Error {
  constructor(readonly code: AntigravityUsageErrorCode) {
    super(code);
    this.name = "AntigravityUsageError";
  }
}

export interface AntigravityUsageProcessHandle {
  spawn(args: readonly string[], options: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
  close(): Promise<void>;
}

export interface ReadAntigravityUsageOptions {
  version?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  architecture?: string;
  runtimeHome?: string;
  environment?: NodeJS.ProcessEnv;
  maxConcurrentProbes?: number;
  openCommand?: (args: readonly string[], signal: AbortSignal) => Promise<AntigravityUsageProcessHandle>;
}

function parseVersionTriple(version: string): readonly [number, number, number] | null {
  const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function versionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index]! !== minimum[index]!) return actual[index]! > minimum[index]!;
  }
  return true;
}

export function antigravityUsageArgs(version: string | null): readonly string[] | null {
  const triple = version ? parseVersionTriple(version) : null;
  if (!triple || versionAtLeast(triple, USAGE_SUBCOMMAND_MIN)) return ["usage", "--json"];
  if (versionAtLeast(triple, USAGE_SLASH_COMMAND_MIN)) return ["-p", "/usage", "--output-format", "json"];
  return null;
}

function directoryExists(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function resolveUsageDistributionSpec(
  fixedArguments: readonly string[],
  options: { platform?: NodeJS.Platform; architecture?: string; home?: string; environment?: NodeJS.ProcessEnv },
): NativeAcpxDistributionInput {
  const platform = options.platform ?? process.platform;
  const architecture = options.architecture ?? process.arch;
  const target = `${platform}-${architecture}`;
  if (!Object.hasOwn(ANTIGRAVITY_CLI_DISTRIBUTION.platforms, target)) {
    throw new AntigravityRuntimeUnavailableError();
  }
  const pin = ANTIGRAVITY_CLI_DISTRIBUTION.platforms[target as AntigravityCliTarget];
  if (options.home === undefined) {
    try {
      const unified = antigravityNativeDistributionSpec(platform, architecture, [], { environment: options.environment });
      if (unified.expectedClosureSha256 === pin.closureSha256 && directoryExists(unified.distributionRoot)) {
        return { ...unified, fixedArguments: [...fixedArguments] };
      }
    } catch {
    }
  }
  try {
    const unifiedHome = antigravityNativeDistributionSpec(platform, architecture, [], {
      home: options.home,
      environment: options.environment,
    });
    if (unifiedHome.expectedClosureSha256 === pin.closureSha256 && directoryExists(unifiedHome.distributionRoot)) {
      return { ...unifiedHome, fixedArguments: [...fixedArguments] };
    }
  } catch {
  }
  const distributionRoot = antigravityCliRuntimeCachePath(pin.closureSha256, platform, architecture, options.home);
  if (!directoryExists(distributionRoot)) {
    throw new AntigravityRuntimeUnavailableError();
  }
  return {
    distributionRoot,
    manifestPath: join(distributionRoot, ANTIGRAVITY_CLI_CLOSURE_MANIFEST),
    expectedClosureSha256: pin.closureSha256,
    executable: pin.executable,
    fixedArguments: [...fixedArguments],
    storeFamily: "antigravity-cli",
  };
}

async function openVerifiedAntigravityUsageCommand(
  args: readonly string[],
  signal: AbortSignal,
  options: { platform?: NodeJS.Platform; architecture?: string; home?: string; environment?: NodeJS.ProcessEnv },
): Promise<AntigravityUsageProcessHandle> {
  let lease;
  try {
    const spec = resolveUsageDistributionSpec(args, options);
    const installation = await verifyNativeAcpxInstallation(spec);
    lease = await installation.openCommand({ signal });
  } catch (error) {
    if (error instanceof AntigravityRuntimeUnavailableError) throw error;
    throw new AntigravityRuntimeUnavailableError();
  }
  return {
    spawn(_args, spawnOptions) {
      return lease.spawn([], spawnOptions) as ChildProcessWithoutNullStreams;
    },
    close: () => lease.close(),
  };
}

export async function readAntigravityUsage(
  credential: string,
  options: ReadAntigravityUsageOptions = {},
): Promise<Record<string, unknown>> {
  let storedToken: string;
  try {
    storedToken = antigravityCliStoredTokenFromCanonical(credential);
  } catch {
    throw new AntigravityUsageError("authentication_required");
  }
  const version = options.version === undefined ? ANTIGRAVITY_CLI_DISTRIBUTION.version : options.version;
  const args = antigravityUsageArgs(version);
  if (!args) throw new AntigravityUsageError("unsupported");
  if (options.signal?.aborted) throw new AntigravityUsageError("provider_unavailable");

  const maxConcurrentProbes = options.maxConcurrentProbes ?? MAX_CONCURRENT_ANTIGRAVITY_USAGE_PROBES;
  if (!Number.isInteger(maxConcurrentProbes) || maxConcurrentProbes < 1 || activeAntigravityUsageProbes >= maxConcurrentProbes) {
    throw new AntigravityUsageError("rate_limited");
  }
  activeAntigravityUsageProbes += 1;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let baseDir: string | undefined;
  let tokenPath: string | undefined;
  let command: AntigravityUsageProcessHandle | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed: Promise<void> | undefined;

  try {
    const timeoutMs = options.timeoutMs ?? USAGE_TIMEOUT_MS;
    const deadline = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
    timer = setTimeout(() => deadline.abort(), timeoutMs);
    if (signal.aborted) throw new AntigravityUsageError("provider_unavailable");
    command = options.openCommand
      ? await options.openCommand(args, signal)
      : await openVerifiedAntigravityUsageCommand(args, signal, {
          platform: options.platform,
          architecture: options.architecture,
          home: options.runtimeHome,
          environment: options.environment,
        });
    if (signal.aborted) throw new AntigravityUsageError("provider_unavailable");

    baseDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-usage-")));
    await chmod(baseDir, 0o700);
    const privateEnv = await antigravityPrivateEnvironment(baseDir);
    const usageHome = join(baseDir, "host-home");
    const geminiDir = join(usageHome, ".gemini");
    const cliDir = join(geminiDir, ANTIGRAVITY_CLI_TOKEN_DIR);
    const configDir = join(geminiDir, "config");
    await mkdir(geminiDir, { mode: 0o700 });
    await mkdir(cliDir, { mode: 0o700 });
    await mkdir(configDir, { mode: 0o700 });
    tokenPath = join(cliDir, ANTIGRAVITY_CLI_TOKEN_FILE);
    await writeFile(tokenPath, storedToken, { flag: "wx", mode: 0o600 });

    const env: NodeJS.ProcessEnv = {
      ...privateEnv,
      HOME: usageHome,
      USERPROFILE: usageHome,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      BROWSER: "/usr/bin/true",
    };

    if (signal.aborted) throw new AntigravityUsageError("provider_unavailable");
    child = command.spawn(args, {
      cwd: join(baseDir, "tmp"),
      stdio: "pipe",
      detached: process.platform !== "win32",
      env,
    });
    const peer = child;
    closed = new Promise<void>(resolve => peer.once("close", () => resolve()));
    peer.stdin.on("error", () => undefined);
    peer.stdin.end();

    const outcome = await new Promise<{ code: number | null; stdout: Buffer }>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stdoutDecoder = new TextDecoder("utf-8");
      const stderrDecoder = new TextDecoder("utf-8");
      let stdoutTail = "";
      let stderrTail = "";
      let stdoutSeenNonWhitespace = false;
      let stdoutStartsWithJson = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      const fail = (code: AntigravityUsageErrorCode) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(new AntigravityUsageError(code));
      };
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve({ code, stdout: Buffer.concat(chunks) });
      };
      const onAbort = () => fail("provider_unavailable");
      signal.addEventListener("abort", onAbort, { once: true });

      peer.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > USAGE_MAX_BYTES) {
          fail("invalid_response");
          return;
        }
        chunks.push(chunk);
        const decoded = stdoutDecoder.decode(chunk, { stream: true });
        if (!stdoutSeenNonWhitespace) {
          const trimmed = decoded.trimStart();
          if (trimmed.length > 0) {
            stdoutSeenNonWhitespace = true;
            stdoutStartsWithJson = trimmed.startsWith("{");
          }
        }
        if (!stdoutStartsWithJson) {
          stdoutTail = (stdoutTail + decoded).slice(-AUTH_PROMPT_TAIL_CHARS);
          if (AUTH_REQUIRED_PATTERN.test(stdoutTail)) {
            fail("authentication_required");
          }
        }
      });
      peer.stderr.on("data", (chunk: Buffer) => {
        if (settled) return;
        stderrBytes += chunk.length;
        if (stderrBytes > USAGE_MAX_BYTES) {
          fail("provider_unavailable");
          return;
        }
        stderrTail = (stderrTail + stderrDecoder.decode(chunk, { stream: true })).slice(-AUTH_PROMPT_TAIL_CHARS);
        if (AUTH_REQUIRED_PATTERN.test(stderrTail)) {
          fail("authentication_required");
        }
      });
      peer.once("error", () => fail("provider_unavailable"));
      peer.once("close", (code, exitSignal) => {
        if (exitSignal) {
          fail("provider_unavailable");
          return;
        }
        finish(code);
      });
      if (signal.aborted) fail("provider_unavailable");
    });

    if (outcome.code === 1) throw new AntigravityUsageError("authentication_required");
    if (outcome.code === 2) throw new AntigravityUsageError("unsupported");
    if (outcome.code !== 0) throw new AntigravityUsageError("provider_unavailable");

    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(outcome.stdout).trim();
    } catch {
      throw new AntigravityUsageError("invalid_response");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AntigravityUsageError("invalid_response");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AntigravityUsageError("invalid_response");
    }
    return parsed as Record<string, unknown>;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (child && closed) {
      await retireAntigravityProcess(child, closed).catch(() => undefined);
    }
    if (command) {
      await command.close().catch(() => undefined);
    }
    if (tokenPath) {
      await writeFile(tokenPath, "").catch(() => undefined);
      await rm(tokenPath, { force: true }).catch(() => undefined);
    }
    if (baseDir) {
      await rm(baseDir, { recursive: true, force: true }).catch(() => undefined);
    }
    activeAntigravityUsageProbes = Math.max(0, activeAntigravityUsageProbes - 1);
  }
}

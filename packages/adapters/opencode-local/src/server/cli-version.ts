import {
  adapterExecutionTargetIsRemote,
  runAdapterExecutionTargetProcess,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import { runChildProcess, type RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

export type OpenCodeCliGeneration = 1 | 2;

export interface OpenCodeCliVersion {
  major: number;
  minor: number;
  patch: number;
}

type VersionProbeResult = Pick<RunProcessResult, "stdout" | "exitCode" | "timedOut">;

const VERSION_LINE = /^(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/i;
const VERSION_PROBE_TIMEOUT_SEC = 15;
const VERSION_CACHE_TTL_MS = 60_000;
const versionCache = new Map<string, { expiresAt: number; generation: OpenCodeCliGeneration }>();

export function parseOpenCodeCliVersion(output: string): OpenCodeCliVersion | null {
  for (const rawLine of output.split(/\r?\n/)) {
    const match = VERSION_LINE.exec(rawLine.trim());
    if (match) return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
  }
  return null;
}

export function openCodeCliGeneration(version: OpenCodeCliVersion | null): OpenCodeCliGeneration {
  return version && version.major >= 2 ? 2 : 1;
}

function reportedOpenCodeCliVersion(result: VersionProbeResult): OpenCodeCliVersion | null {
  if (result.timedOut || result.exitCode !== 0) return null;
  return parseOpenCodeCliVersion(result.stdout);
}

export function openCodeCliGenerationFromProbe(result: VersionProbeResult): OpenCodeCliGeneration {
  return openCodeCliGeneration(reportedOpenCodeCliVersion(result));
}

function pruneExpiredVersionCache(now: number) {
  for (const [key, value] of versionCache.entries()) {
    if (value.expiresAt <= now) versionCache.delete(key);
  }
}

export async function detectLocalOpenCodeCliGeneration(input: {
  command: string;
  cwd: string;
  env: Record<string, string>;
}): Promise<OpenCodeCliGeneration> {
  const key = `${input.command}\n${input.cwd}\n${input.env.PATH ?? process.env.PATH ?? ""}`;
  const now = Date.now();
  pruneExpiredVersionCache(now);
  const cached = versionCache.get(key);
  if (cached) return cached.generation;
  const result = await runChildProcess(
    `opencode-version-${now}-${Math.random().toString(16).slice(2)}`,
    input.command,
    ["--version"],
    {
      cwd: input.cwd,
      env: input.env,
      timeoutSec: VERSION_PROBE_TIMEOUT_SEC,
      graceSec: 2,
      onLog: async () => {},
    },
  ).catch(() => null);
  const version = result ? reportedOpenCodeCliVersion(result) : null;
  const generation = openCodeCliGeneration(version);
  if (version) versionCache.set(key, { expiresAt: now + VERSION_CACHE_TTL_MS, generation });
  return generation;
}

export async function detectOpenCodeCliGenerationOnTarget(input: {
  runId: string;
  target: AdapterExecutionTarget | null | undefined;
  command: string;
  cwd: string;
  env: Record<string, string>;
}): Promise<OpenCodeCliGeneration> {
  if (!adapterExecutionTargetIsRemote(input.target)) {
    return detectLocalOpenCodeCliGeneration({ command: input.command, cwd: input.cwd, env: input.env });
  }
  const result = await runAdapterExecutionTargetProcess(
    input.runId,
    input.target,
    input.command,
    ["--version"],
    { cwd: input.cwd, env: input.env, timeoutSec: VERSION_PROBE_TIMEOUT_SEC, graceSec: 2, onLog: async () => {} },
  ).catch(() => null);
  return result ? openCodeCliGenerationFromProbe(result) : 1;
}

export function resetOpenCodeCliVersionCacheForTests() {
  versionCache.clear();
}

export function openCodeCliVersionCacheSizeForTests() {
  return versionCache.size;
}

export function openCodeModelsArgs(generation: OpenCodeCliGeneration, options: { refresh?: boolean } = {}): string[] {
  if (generation === 2) return ["models", "--standalone"];
  return ["models", ...(options.refresh ? ["--refresh"] : [])];
}

export function openCodeRunArgs(
  generation: OpenCodeCliGeneration,
  options: { model?: string; variant?: string; sessionId?: string | null; printLogs?: boolean },
): string[] {
  const args = ["run", "--format", "json"];
  if (generation === 2) args.push("--standalone");
  if (options.printLogs) args.push("--print-logs");
  if (options.sessionId) args.push("--session", options.sessionId);
  if (generation === 2) {
    if (options.model) args.push("--model", options.variant ? `${options.model}#${options.variant}` : options.model);
  } else {
    if (options.model) args.push("--model", options.model);
    if (options.variant) args.push("--variant", options.variant);
  }
  return args;
}

export function isOpenCodeModelUnavailableText(text: string): boolean {
  return /ProviderModelNotFoundError|provider\.no-route|Model unavailable:/i.test(text);
}

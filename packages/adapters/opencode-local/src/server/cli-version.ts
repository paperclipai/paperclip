import {
  adapterExecutionTargetIsRemote,
  runAdapterExecutionTargetProcess,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import { runChildProcess, type RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

/**
 * OpenCode CLI generations with different command-line contracts.
 *
 * 2.x commands join a shared background service by default. That service keeps
 * the configuration of whichever process started it, so per-invocation provider
 * routing (OPENCODE_CONFIG_CONTENT, XDG_CONFIG_HOME) is ignored unless the
 * command runs with `--standalone`. 2.x `run` also dropped `--dir` and
 * `--variant` (the variant is written as `provider/model#variant`), and
 * `models` dropped `--refresh`. 1.x rejects `--standalone`.
 */
export type OpenCodeCliGeneration = 1 | 2;

export interface OpenCodeCliVersion {
  major: number;
  minor: number;
  patch: number;
}

const VERSION_LINE = /^(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/i;
const VERSION_PROBE_TIMEOUT_SEC = 15;
const VERSION_CACHE_TTL_MS = 60_000;
const versionCache = new Map<string, { expiresAt: number; generation: OpenCodeCliGeneration }>();

/** `opencode --version` prints `1.19.6` on 1.x and `opencode v2.6.6` on 2.x. */
export function parseOpenCodeCliVersion(output: string): OpenCodeCliVersion | null {
  for (const rawLine of output.split(/\r?\n/)) {
    const match = VERSION_LINE.exec(rawLine.trim());
    if (match) return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
  }
  return null;
}

/** An unrecognized version keeps the established 1.x contract. */
export function openCodeCliGeneration(version: OpenCodeCliVersion | null): OpenCodeCliGeneration {
  return version && version.major >= 2 ? 2 : 1;
}

export function openCodeCliGenerationFromProbe(
  result: Pick<RunProcessResult, "stdout" | "exitCode" | "timedOut">,
): OpenCodeCliGeneration {
  if (result.timedOut || (result.exitCode ?? 1) !== 0) return 1;
  return openCodeCliGeneration(parseOpenCodeCliVersion(result.stdout));
}

/** Detects the CLI generation of a host command, cached briefly per command and PATH. */
export async function detectLocalOpenCodeCliGeneration(input: {
  command: string;
  cwd: string;
  env: Record<string, string>;
}): Promise<OpenCodeCliGeneration> {
  const key = `${input.command}\n${input.env.PATH ?? process.env.PATH ?? ""}`;
  const now = Date.now();
  const cached = versionCache.get(key);
  if (cached && cached.expiresAt > now) return cached.generation;
  let generation: OpenCodeCliGeneration = 1;
  let known = false;
  try {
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
    );
    generation = openCodeCliGenerationFromProbe(result);
    known = !result.timedOut && result.exitCode === 0 && parseOpenCodeCliVersion(result.stdout) !== null;
  } catch {
    // Command resolution failures surface through the caller's own checks.
  }
  // Cache only a version the CLI reported, so one failed probe cannot pin a
  // 2.x install to 1.x arguments.
  if (known) versionCache.set(key, { expiresAt: now + VERSION_CACHE_TTL_MS, generation });
  return generation;
}

/** Detects the CLI generation where the command runs: the host, or a remote target. */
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
  try {
    return openCodeCliGenerationFromProbe(await runAdapterExecutionTargetProcess(
      input.runId,
      input.target,
      input.command,
      ["--version"],
      { cwd: input.cwd, env: input.env, timeoutSec: VERSION_PROBE_TIMEOUT_SEC, graceSec: 2, onLog: async () => {} },
    ));
  } catch {
    return 1;
  }
}

export function resetOpenCodeCliVersionCacheForTests() {
  versionCache.clear();
}

export function openCodeModelsArgs(generation: OpenCodeCliGeneration, options: { refresh?: boolean } = {}): string[] {
  // A standalone 2.x server loads the catalog on start; it has no --refresh.
  if (generation === 2) return ["models", "--standalone"];
  return ["models", ...(options.refresh ? ["--refresh"] : [])];
}

/** Arguments shared by every `opencode run` invocation. */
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

/** 1.x reports `ProviderModelNotFoundError`; 2.x reports `provider.no-route`. */
export function isOpenCodeModelUnavailableText(text: string): boolean {
  return /ProviderModelNotFoundError|provider\.no-route|Model unavailable:/i.test(text);
}

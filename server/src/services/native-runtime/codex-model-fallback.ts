import { posix } from "node:path";
import {
  codexCliVersionAtLeast,
  CODEX_LOCAL_COMPATIBILITY_FALLBACK_MODEL,
  minimumCodexCliVersionForModel,
  models,
  normalizeCodexModel,
} from "@paperclipai/adapter-codex-local";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { createNativeSshCommandRunner } from "./native-ssh-command-runner.js";
import { isSupportedRemoteCodexVersion, parseCodexCliVersion } from "./codex-runtime-compatibility.js";

/** Newest older model in the same class first, then the floor-free compatibility model. */
export function codexModelFallbackCandidates(requestedModel: string): string[] {
  const requested = normalizeCodexModel(requestedModel);
  const identity = /^gpt-(\d+(?:\.\d+)?)-(astra|sol|terra|luna)$/.exec(requested);
  const sameClass = identity ? models.flatMap(({ id }) => {
    const candidate = /^gpt-(\d+(?:\.\d+)?)-(astra|sol|terra|luna)$/.exec(id);
    return candidate && candidate[2] === identity[2] && Number(candidate[1]) < Number(identity[1])
      ? [id] : [];
  }) : [];
  return [...new Set([...sameClass, CODEX_LOCAL_COMPATIBILITY_FALLBACK_MODEL])].filter((model) => model !== requested);
}

export function compatibleCodexModel(model: string | null, version: string | null): string | null {
  if (!version || !isSupportedRemoteCodexVersion(version)) return model;
  const minimum = minimumCodexCliVersionForModel(model);
  if (!minimum || codexCliVersionAtLeast(version, minimum)) return model;
  return selectCodexModelFallback(model!, (candidate) => {
    const floor = minimumCodexCliVersionForModel(candidate);
    return !floor || codexCliVersionAtLeast(version, floor);
  }) ?? model;
}

export function selectCodexModelFallback(requestedModel: string, compatible: (model: string) => boolean): string | null {
  for (const candidate of codexModelFallbackCandidates(requestedModel)) {
    if (compatible(candidate)) return candidate;
  }
  // Keep the verifier's existing actionable failure when no candidate is safe.
  return null;
}

export function parseRemoteExecutableCandidate(stdout: string): string | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return null;
  const candidate = lines[0]!;
  if (!candidate.startsWith("/") || candidate.length > 4_096 || !/^\/[A-Za-z0-9_./+@-]+$/.test(candidate)) return null;
  return posix.normalize(candidate);
}

export const REMOTE_IMAGE_BIN_DIRECTORY = "/opt/paperclip-runner/bin";
export const REMOTE_HOME_BIN_SUBDIRECTORY = ".local/bin";

/** Shared with the launch verifier so preparation checks the same image CLI. */
export async function discoverRemoteExecutable(
  runner: CommandManagedRuntimeRunner,
  cwd: string,
  name: "paperclip-runnerd" | "codex",
): Promise<string | null> {
  const result = await runner.execute({
    command: "sh",
    args: ["-c", `for candidate in ${REMOTE_IMAGE_BIN_DIRECTORY}/${name} "$HOME/${REMOTE_HOME_BIN_SUBDIRECTORY}/${name}"; do ` +
      `if [ -x "$candidate" ]; then printf '%s\\n' "$candidate"; exit 0; fi; done; ` +
      `command -v ${name} 2>/dev/null || true`],
    cwd, bypassSession: true, timeoutMs: 10_000,
  });
  return result.exitCode === 0 && !result.timedOut ? parseRemoteExecutableCandidate(result.stdout) : null;
}

type CachedCodexCliVersion = {
  version: string;
  cachedAtMs: number;
};

const REMOTE_CODEX_CLI_VERSION_CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHED_REMOTE_CODEX_CLI_VERSIONS = 256;
const remoteCodexCliVersionCache = new Map<string, CachedCodexCliVersion>();
const sandboxRunnerCodexCliVersionCache = new WeakMap<CommandManagedRuntimeRunner, Map<string, CachedCodexCliVersion>>();

export function clearRemoteCodexCliVersionCacheForTests(): void {
  remoteCodexCliVersionCache.clear();
}

function sandboxCodexCacheInstanceId(target: Extract<AdapterExecutionTarget, { kind: "remote"; transport: "sandbox" }>): string | null {
  return target.sandboxLeaseAcquisition?.providerLeaseId || target.leaseId || null;
}

function readCachedRemoteCodexVersion(
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>,
  runner: CommandManagedRuntimeRunner,
  nowMs: number,
): string | null {
  if (target.transport !== "sandbox") return null;
  const instanceId = sandboxCodexCacheInstanceId(target);
  if (!instanceId) {
    const map = sandboxRunnerCodexCliVersionCache.get(runner);
    const entry = map?.get(target.remoteCwd);
    if (!entry) return null;
    if (nowMs - entry.cachedAtMs >= REMOTE_CODEX_CLI_VERSION_CACHE_TTL_MS) {
      map?.delete(target.remoteCwd);
      return null;
    }
    return entry.version;
  }
  const key = `sandbox:${target.environmentId ?? ""}:${instanceId}:${target.remoteCwd}`;
  const entry = remoteCodexCliVersionCache.get(key);
  if (!entry) return null;
  if (nowMs - entry.cachedAtMs >= REMOTE_CODEX_CLI_VERSION_CACHE_TTL_MS) {
    remoteCodexCliVersionCache.delete(key);
    return null;
  }
  remoteCodexCliVersionCache.delete(key);
  remoteCodexCliVersionCache.set(key, entry);
  return entry.version;
}

function rememberRemoteCodexVersion(
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>,
  runner: CommandManagedRuntimeRunner,
  version: string,
  nowMs: number,
): void {
  if (target.transport !== "sandbox") return;
  const instanceId = sandboxCodexCacheInstanceId(target);
  if (!instanceId) {
    let map = sandboxRunnerCodexCliVersionCache.get(runner);
    if (!map) {
      map = new Map();
      sandboxRunnerCodexCliVersionCache.set(runner, map);
    }
    map.set(target.remoteCwd, { version, cachedAtMs: nowMs });
    return;
  }
  const key = `sandbox:${target.environmentId ?? ""}:${instanceId}:${target.remoteCwd}`;
  remoteCodexCliVersionCache.delete(key);
  while (remoteCodexCliVersionCache.size >= MAX_CACHED_REMOTE_CODEX_CLI_VERSIONS) {
    remoteCodexCliVersionCache.delete(remoteCodexCliVersionCache.keys().next().value!);
  }
  remoteCodexCliVersionCache.set(key, { version, cachedAtMs: nowMs });
}

export async function readRemoteCodexModelCliVersion(input: {
  model: string | null;
  target?: AdapterExecutionTarget | null;
  remoteCodexPath?: string | null;
  remoteCodexNpmSpec?: string | null;
}): Promise<string | null> {
  const target = input.target;
  // An explicit artifact or install pin takes precedence over the image CLI.
  if (target?.kind !== "remote" || !minimumCodexCliVersionForModel(input.model)
    || input.remoteCodexPath?.trim() || input.remoteCodexNpmSpec?.trim()) return null;
  try {
    const runner = target.transport === "ssh"
      ? createNativeSshCommandRunner({ spec: target.spec, defaultCwd: target.remoteCwd })
      : target.runner;
    if (!runner) return null;
    const nowMs = Date.now();
    const cached = readCachedRemoteCodexVersion(target, runner, nowMs);
    if (cached) return cached;
    const executable = await discoverRemoteExecutable(runner, target.remoteCwd, "codex");
    if (!executable) return null;
    const result = await runner.execute({ command: executable, args: ["--version"],
      cwd: target.remoteCwd, bypassSession: true, timeoutMs: 30_000 });
    if (result.exitCode !== 0 || result.timedOut) return null;
    const version = parseCodexCliVersion(`${result.stdout}\n${result.stderr}`);
    if (!version || !isSupportedRemoteCodexVersion(version)) return null;
    rememberRemoteCodexVersion(target, runner, version, Date.now());
    return version;
  } catch {
    // Optional preparation probes must not bypass launch verification or its
    // existing recovery policy when a remote command rejects or times out.
    return null;
  }
}

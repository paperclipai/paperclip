import {
  preparedSkillAvailable,
  preparedSkillBundle,
  preparedSkillSource,
} from "../native-runtime/skill-asset-cache.js";
import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import type { AgentObservabilityUnavailableReason, AiConnectionBinding, ConnectionInstructionsSnapshot } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import type { agentIdentityService } from "../agent-identity.js";
import type { agentObservabilityLaunch } from "../agent-observability-launch.js";
import type { companySkillService } from "../company-skills.js";
import type { resolveManagedGitHubIdentitySelection } from "../git-credentials.js";
import type { resolveExecutionRunAdapterConfig } from "./run-preparation.js";
import type { buildExecutionWorkspaceConfigSnapshot } from "./workspaces.js";
import {
  diffFingerprints,
  diffToolAuthPoliciesSubParts,
  fingerprintsEqual,
  readWarmTurnPrepareRevisionFingerprint,
  readWarmTurnPrepareRevisionFingerprintDetailed,
  type WarmTurnFingerprintReadResult,
  type WarmTurnHeavyTableWatermarks,
  type WarmTurnIssueSnapshotOverrides,
  type WarmTurnPrepareRevisionFingerprint,
} from "./warm-turn-prepare-fingerprint.js";

export {
  diffFingerprints,
  diffToolAuthPoliciesSubParts,
  fingerprintsEqual,
  readWarmTurnPrepareRevisionFingerprint,
  readWarmTurnPrepareRevisionFingerprintDetailed,
  type WarmTurnFingerprintReadResult,
  type WarmTurnHeavyTableWatermarks,
  type WarmTurnIssueSnapshotOverrides,
  type WarmTurnPrepareRevisionFingerprint,
};

type ManagedGitHubIdentitySelection = Awaited<ReturnType<typeof resolveManagedGitHubIdentitySelection>>;
type ResolvedAgentIdentity = Awaited<ReturnType<ReturnType<typeof agentIdentityService>["ensureAgentIdentity"]>>;
type CompanySkillRuntimeEntry = Awaited<ReturnType<ReturnType<typeof companySkillService>["listRuntimeSkillEntries"]>>[number];
type AgentObservabilityLaunchConfig = ReturnType<typeof agentObservabilityLaunch>;
type ExecutionWorkspaceConfigSnapshot = ReturnType<typeof buildExecutionWorkspaceConfigSnapshot>;
type ExecutionSecretManifest = Awaited<ReturnType<typeof resolveExecutionRunAdapterConfig>>["secretManifest"];

export const DEFAULT_WARM_TURN_PREPARE_CACHE_TTL_MS = 60 * 60_000;
export const DEFAULT_WARM_TURN_PREPARE_CACHE_MAX_ENTRIES = 512;

export interface WarmTurnPrepareCacheKey {
  companyId: string;
  agentId: string;
  issueId: string;
}

export interface WarmTurnAgentSnapshotKey {
  companyId: string;
  agentId: string;
  actingUserId: string | null;
  adapterType: string;
  workspacePolicyScope: string;
}

export type WarmTurnObservabilityCacheMode = "disabled" | "enabled" | "unavailable_deterministic";

export type WarmTurnObservabilityCacheState =
  | { mode: "disabled"; observability: AgentObservabilityLaunchConfig | undefined }
  | { mode: "enabled" }
  | {
      mode: "unavailable_deterministic";
      reason: AgentObservabilityUnavailableReason;
      revision: string | null;
    };

export interface WarmTurnExecutionConfigurationSnapshot {
  mergedConfig: Record<string, unknown>;
  configSnapshot: ExecutionWorkspaceConfigSnapshot;
  runScopedMentionedSkillKeys: string[];
  githubSelection: ManagedGitHubIdentitySelection;
  useHostGitHub: boolean;
  resolvedConfig: Record<string, unknown>;
  configuredTaskEnvironment: Record<string, string>;
  secretKeys: string[];
  secretManifest: ExecutionSecretManifest;
  runtimeSkillEntries: CompanySkillRuntimeEntry[];
  runtimeConfig: Record<string, unknown>;
  agentIdentity: ResolvedAgentIdentity | undefined;
  observabilityCache: WarmTurnObservabilityCacheState;
  connectionInstructions: ConnectionInstructionsSnapshot | null;
  connectorSkillInstructions: string | null;
  mcpAppContext: unknown;
  skillSnapshotPatch: Record<string, unknown> | null;
  resolvedSkillVersions?: Record<string, string | null> | null;
  shadowedSkills: Array<{ key: string; shadowedBy: string }>;
  identityRedactorValues: string[];
  hasAiBinding: boolean;
}

interface CacheEntry {
  key: string;
  entryVersion: number;
  inputDigest: string;
  fingerprint: WarmTurnPrepareRevisionFingerprint;
  watermarks?: WarmTurnHeavyTableWatermarks;
  snapshot: WarmTurnExecutionConfigurationSnapshot;
  cachedAtMs: number;
}

interface AgentSnapshotCacheEntry extends CacheEntry {
  companyId: string;
  agentId: string;
  agentScopedIssueConfigRev: string;
}

export function formatWarmTurnPrepareCacheKey(key: WarmTurnPrepareCacheKey): string {
  return `${key.companyId}:${key.agentId}:${key.issueId}`;
}

export function formatWarmTurnAgentSnapshotKey(key: WarmTurnAgentSnapshotKey): string {
  return JSON.stringify([
    key.companyId,
    key.agentId,
    key.actingUserId ?? null,
    key.adapterType,
    key.workspacePolicyScope,
  ]);
}

export function computeWarmTurnWorkspacePolicyScope(input: {
  projectId: string | null;
  selectedEnvironmentId: string | null;
  trustPreset: unknown;
  requestedExecutionWorkspaceMode: string;
  useIsolatedTaskDirectory: boolean;
  explicitTaskDirectory: boolean;
  routineId?: string | null;
}): string {
  return createHash("sha256").update(JSON.stringify({
    projectId: input.projectId ?? null,
    selectedEnvironmentId: input.selectedEnvironmentId ?? null,
    trustPreset: input.trustPreset ?? null,
    requestedExecutionWorkspaceMode: input.requestedExecutionWorkspaceMode,
    useIsolatedTaskDirectory: input.useIsolatedTaskDirectory,
    explicitTaskDirectory: input.explicitTaskDirectory,
    routineId: input.routineId ?? null,
  })).digest("hex");
}

function normalizeEnvironmentForDigest(env: unknown): unknown {
  if (!env || typeof env !== "object") return env ?? null;
  const record = env as Record<string, unknown>;
  return {
    id: record.id ?? null,
    driver: record.driver ?? null,
    status: record.status ?? null,
    config: record.config ?? null,
    envVars: record.envVars ?? null,
    metadata: record.metadata ?? null,
  };
}

export function canonicalSkillVersionsKey(versions: Record<string, string | null> | null | undefined): string {
  if (!versions) return "";
  const sorted = Object.entries(versions).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(sorted);
}

function canonicalShadowedSkillsKey(shadowed: ReadonlyArray<{ key: string; shadowedBy: string }> | undefined): string {
  if (!shadowed || shadowed.length === 0) return "";
  const sorted = [...shadowed].sort((a, b) => `${a.key}:${a.shadowedBy}`.localeCompare(`${b.key}:${b.shadowedBy}`));
  return JSON.stringify(sorted);
}

export function computeWarmTurnPrepareInputDigest(input: {
  responsibleUserId: string | null;
  selectedEnvironmentId: string | null;
  selectedEnvironmentForConfig: unknown;
  aiBinding: AiConnectionBinding | undefined;
  sourceWorkspaceConfig: Record<string, unknown>;
  trustPreset: unknown;
  useIsolatedTaskDirectory: boolean;
  explicitTaskDirectory: boolean;
  requestedExecutionWorkspaceMode: string;
  projectEnv: unknown;
  routineId?: string | null;
  routineEnv?: unknown;
}): string {
  return createHash("sha256").update(JSON.stringify({
    ...input,
    routineId: input.routineId ?? null,
    routineEnv: input.routineEnv ?? null,
    selectedEnvironmentForConfig: normalizeEnvironmentForDigest(input.selectedEnvironmentForConfig),
  })).digest("hex");
}

export function cloneRuntimeConfigWithPreparedSkills(
  runtimeConfig: Record<string, unknown>,
): Record<string, unknown> {
  const cloned = structuredClone(runtimeConfig);
  const sourceSkills = runtimeConfig.paperclipRuntimeSkills;
  const clonedSkills = cloned.paperclipRuntimeSkills;
  if (Array.isArray(sourceSkills) && Array.isArray(clonedSkills) && sourceSkills.length === clonedSkills.length) {
    cloned.paperclipRuntimeSkills = clonedSkills.map((entry, index) => {
      const sourceEntry = sourceSkills[index];
      if (!entry || typeof entry !== "object" || !sourceEntry || typeof sourceEntry !== "object") {
        return entry;
      }
      const bundle = preparedSkillBundle(sourceEntry as { source: string });
      return bundle ? { ...entry, ...preparedSkillSource(structuredClone(bundle)) } : entry;
    });
  }
  return cloned;
}

export function cloneWarmTurnExecutionConfigurationSnapshot(
  snapshot: WarmTurnExecutionConfigurationSnapshot,
): WarmTurnExecutionConfigurationSnapshot {
  return {
    ...snapshot,
    mergedConfig: structuredClone(snapshot.mergedConfig),
    configSnapshot: structuredClone(snapshot.configSnapshot),
    runScopedMentionedSkillKeys: [...snapshot.runScopedMentionedSkillKeys],
    githubSelection: structuredClone(snapshot.githubSelection),
    resolvedConfig: structuredClone(snapshot.resolvedConfig),
    configuredTaskEnvironment: { ...snapshot.configuredTaskEnvironment },
    secretKeys: [...snapshot.secretKeys],
    secretManifest: structuredClone(snapshot.secretManifest),
    runtimeSkillEntries: snapshot.runtimeSkillEntries.map(entry => ({ ...entry })),
    runtimeConfig: cloneRuntimeConfigWithPreparedSkills(snapshot.runtimeConfig),
    agentIdentity: snapshot.agentIdentity ? { ...snapshot.agentIdentity } : undefined,
    observabilityCache: snapshot.observabilityCache.mode === "disabled"
      ? {
          mode: "disabled",
          observability: snapshot.observabilityCache.observability
            ? structuredClone(snapshot.observabilityCache.observability)
            : undefined,
        }
      : { ...snapshot.observabilityCache },
    connectionInstructions: snapshot.connectionInstructions ? { ...snapshot.connectionInstructions } : null,
    mcpAppContext: structuredClone(snapshot.mcpAppContext),
    skillSnapshotPatch: snapshot.skillSnapshotPatch ? structuredClone(snapshot.skillSnapshotPatch) : null,
    resolvedSkillVersions: snapshot.resolvedSkillVersions ? { ...snapshot.resolvedSkillVersions } : null,
    shadowedSkills: snapshot.shadowedSkills.map((entry) => ({ ...entry })),
    identityRedactorValues: [...snapshot.identityRedactorValues],
  };
}

export type WarmTurnPrepareCacheLookupResult =
  | { hit: true; snapshot: WarmTurnExecutionConfigurationSnapshot; entryVersion: number; scope?: "issue" | "agent" }
  | {
      hit: false;
      reason:
        | "no_entry"
        | "ttl_expired"
        | "input_digest_changed"
        | "skill_versions_changed"
        | "fingerprint_read_failed"
        | "wake_comment_skill_mentions"
        | "agent_snapshot_issue_override"
        | "fingerprint_changed";
      changedFields?: string[];
      detail?: string;
    };

export interface WarmTurnEarlyFingerprintPrefetch {
  readonly key: WarmTurnPrepareCacheKey;
  readonly selectedEnvironmentId: string | null;
  readonly wakeCommentIdsKey: string;
  readonly entryVersion: number;
  readonly scope: "issue" | "agent";
  readonly startedAtMs: number;
  readonly peekedResolvedConfig?: Record<string, unknown>;
  readonly validationPromise: Promise<WarmTurnFingerprintReadResult>;
  readonly availablePromise: Promise<boolean[]>;
  readonly drain: () => Promise<void>;
}

export function canonicalWakeCommentIdsKey(wakeCommentIds?: readonly string[]): string {
  if (!wakeCommentIds || wakeCommentIds.length === 0) return "";
  return [...new Set(wakeCommentIds)].sort().join(",");
}

export class WarmTurnPrepareCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly agentEntries = new Map<string, AgentSnapshotCacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private nextEntryVersion = 0;

  constructor(options?: { ttlMs?: number; maxEntries?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_WARM_TURN_PREPARE_CACHE_TTL_MS;
    this.maxEntries = options?.maxEntries ?? DEFAULT_WARM_TURN_PREPARE_CACHE_MAX_ENTRIES;
    this.now = options?.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get agentSnapshotSize(): number {
    return this.agentEntries.size;
  }

  private isMatchingAgentKey(
    key: WarmTurnPrepareCacheKey,
    agentKey?: WarmTurnAgentSnapshotKey,
  ): agentKey is WarmTurnAgentSnapshotKey {
    return Boolean(agentKey && agentKey.companyId === key.companyId && agentKey.agentId === key.agentId);
  }

  private checkEntryPreconditions(
    entry: CacheEntry,
    inputDigest: string,
    options?: {
      storedSkillVersions?: Record<string, string | null> | null;
      savedShadowedSkills?: ReadonlyArray<{ key: string; shadowedBy: string }>;
    },
  ): "ttl_expired" | "input_digest_changed" | "skill_versions_changed" | null {
    if (this.now() - entry.cachedAtMs > this.ttlMs) return "ttl_expired";
    if (entry.inputDigest !== inputDigest) return "input_digest_changed";
    if (options?.storedSkillVersions) {
      const cachedVersions = entry.snapshot.resolvedSkillVersions;
      if (
        !cachedVersions ||
        canonicalSkillVersionsKey(options.storedSkillVersions) !== canonicalSkillVersionsKey(cachedVersions) ||
        canonicalShadowedSkillsKey(options.savedShadowedSkills) !== canonicalShadowedSkillsKey(entry.snapshot.shadowedSkills)
      ) {
        return "skill_versions_changed";
      }
    }
    return null;
  }

  has(key: WarmTurnPrepareCacheKey, options?: { agentKey?: WarmTurnAgentSnapshotKey }): boolean {
    if (this.entries.has(formatWarmTurnPrepareCacheKey(key))) return true;
    return this.isMatchingAgentKey(key, options?.agentKey)
      ? this.agentEntries.has(formatWarmTurnAgentSnapshotKey(options.agentKey))
      : false;
  }

  hasAgent(companyId: string, agentId: string): boolean {
    for (const entry of this.agentEntries.values()) {
      if (entry.companyId === companyId && entry.agentId === agentId) return true;
    }
    return false;
  }

  hasAgentSnapshot(agentKey: WarmTurnAgentSnapshotKey): boolean {
    const formatted = formatWarmTurnAgentSnapshotKey(agentKey);
    const entry = this.agentEntries.get(formatted);
    if (!entry) return false;
    if (this.now() - entry.cachedAtMs > this.ttlMs) {
      this.agentEntries.delete(formatted);
      return false;
    }
    return true;
  }

  peekCandidate(
    key: WarmTurnPrepareCacheKey,
    inputDigest: string,
    options?: {
      storedSkillVersions?: Record<string, string | null> | null;
      savedShadowedSkills?: ReadonlyArray<{ key: string; shadowedBy: string }>;
      agentKey?: WarmTurnAgentSnapshotKey;
    },
  ): { entryVersion: number; resolvedConfig: Record<string, unknown>; observabilityCache: WarmTurnObservabilityCacheState } | null {
    const entry =
      this.entries.get(formatWarmTurnPrepareCacheKey(key)) ??
      (this.isMatchingAgentKey(key, options?.agentKey)
        ? this.agentEntries.get(formatWarmTurnAgentSnapshotKey(options.agentKey))
        : undefined);
    if (!entry) return null;
    if (this.checkEntryPreconditions(entry, inputDigest, options) !== null) return null;
    return {
      entryVersion: entry.entryVersion,
      resolvedConfig: structuredClone(entry.snapshot.resolvedConfig),
      observabilityCache: entry.snapshot.observabilityCache,
    };
  }

  set(
    key: WarmTurnPrepareCacheKey,
    inputDigest: string,
    fingerprint: WarmTurnPrepareRevisionFingerprint,
    snapshot: WarmTurnExecutionConfigurationSnapshot,
    watermarks?: WarmTurnHeavyTableWatermarks,
    options?: {
      agentKey?: WarmTurnAgentSnapshotKey;
      agentSnapshotEligible?: boolean;
      agentScopedIssueConfigRev?: string;
      agentOnly?: boolean;
    },
  ): void {
    const cachedAtMs = this.now();
    if (!options?.agentOnly) {
      const formatted = formatWarmTurnPrepareCacheKey(key);
      this.entries.delete(formatted);
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) this.entries.delete(oldestKey);
      }
      const clonedSnapshot = cloneWarmTurnExecutionConfigurationSnapshot(snapshot);
      this.nextEntryVersion += 1;
      this.entries.set(formatted, {
        key: formatted,
        entryVersion: this.nextEntryVersion,
        inputDigest,
        fingerprint: { ...fingerprint },
        ...(watermarks ? { watermarks: { ...watermarks } } : {}),
        snapshot: clonedSnapshot,
        cachedAtMs,
      });
    }
    if (
      options?.agentKey &&
      options.agentSnapshotEligible &&
      options.agentScopedIssueConfigRev &&
      snapshot.runScopedMentionedSkillKeys.length === 0 &&
      fingerprint.mcpAppViewsRev === "0:"
    ) {
      const formattedAgentKey = formatWarmTurnAgentSnapshotKey(options.agentKey);
      this.agentEntries.delete(formattedAgentKey);
      if (this.agentEntries.size >= this.maxEntries) {
        const oldestAgentKey = this.agentEntries.keys().next().value;
        if (oldestAgentKey !== undefined) this.agentEntries.delete(oldestAgentKey);
      }
      this.nextEntryVersion += 1;
      this.agentEntries.set(formattedAgentKey, {
        key: formattedAgentKey,
        companyId: options.agentKey.companyId,
        agentId: options.agentKey.agentId,
        agentScopedIssueConfigRev: options.agentScopedIssueConfigRev,
        entryVersion: this.nextEntryVersion,
        inputDigest,
        fingerprint: { ...fingerprint },
        ...(watermarks ? { watermarks: { ...watermarks } } : {}),
        snapshot: cloneWarmTurnExecutionConfigurationSnapshot(snapshot),
        cachedAtMs,
      });
    }
  }

  /**
   * Starts a read-only fingerprint + local skill-bundle availability validation
   * before `issue_checkout` / `run_identity` / `task_context` run, only when a
   * fresh issue or agent-snapshot candidate already exists in memory (zero DB
   * work on cold misses). Consumers validate exact parameter equality before
   * reusing the result and fall back fail-closed on any mismatch.
   */
  startEarlyFingerprintPrefetch(
    db: Db,
    params: {
      key: WarmTurnPrepareCacheKey;
      selectedEnvironmentId?: string | null;
      wakeCommentIds?: readonly string[];
    },
  ): WarmTurnEarlyFingerprintPrefetch | null {
    const nowMs = this.now();
    const formatted = formatWarmTurnPrepareCacheKey(params.key);
    let candidate: CacheEntry | undefined = this.entries.get(formatted);
    let scope: "issue" | "agent" = "issue";
    if (candidate && nowMs - candidate.cachedAtMs > this.ttlMs) {
      candidate = undefined;
    }
    if (!candidate) {
      scope = "agent";
      // Iterate in insertion order (LRU); pick the most recent fresh agent snapshot.
      for (const entry of this.agentEntries.values()) {
        if (
          entry.companyId === params.key.companyId &&
          entry.agentId === params.key.agentId &&
          nowMs - entry.cachedAtMs <= this.ttlMs
        ) {
          candidate = entry;
        }
      }
    }
    if (!candidate) return null;
    const selectedEnvironmentId =
      params.selectedEnvironmentId !== undefined
        ? params.selectedEnvironmentId
        : (candidate.snapshot.configSnapshot?.environmentId ?? null);
    const wakeCommentIdsKey = canonicalWakeCommentIdsKey(params.wakeCommentIds);
    const startedAtMs = Date.now();
    const validationPromise = readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      ...params.key,
      selectedEnvironmentId,
      wakeCommentIds: params.wakeCommentIds,
      prior: candidate.watermarks
        ? { fingerprint: candidate.fingerprint, watermarks: candidate.watermarks }
        : undefined,
    }).catch((error: unknown): WarmTurnFingerprintReadResult => ({
      ok: false,
      reason: "sql_error",
      errorMessage: error instanceof Error ? error.message : String(error),
    }));
    const availablePromise = Promise.all(
      candidate.snapshot.runtimeSkillEntries.map(preparedSkillAvailable),
    ).catch(() => [] as boolean[]);
    const peekedResolvedConfig = structuredClone(candidate.snapshot.resolvedConfig);
    return {
      key: { ...params.key },
      selectedEnvironmentId,
      wakeCommentIdsKey,
      entryVersion: candidate.entryVersion,
      scope,
      startedAtMs,
      peekedResolvedConfig,
      validationPromise,
      availablePromise,
      drain: async () => {
        await Promise.allSettled([validationPromise, availablePromise]);
      },
    };
  }

  private matchesEarlyFingerprintPrefetch(
    prefetch: WarmTurnEarlyFingerprintPrefetch | null | undefined,
    expected: {
      scope: "issue" | "agent";
      key: WarmTurnPrepareCacheKey;
      entryVersion: number;
      selectedEnvironmentId: string | null | undefined;
      wakeCommentIds: readonly string[] | undefined;
    },
  ): prefetch is WarmTurnEarlyFingerprintPrefetch {
    return (
      prefetch != null &&
      prefetch.scope === expected.scope &&
      prefetch.entryVersion === expected.entryVersion &&
      prefetch.key.companyId === expected.key.companyId &&
      prefetch.key.agentId === expected.key.agentId &&
      prefetch.key.issueId === expected.key.issueId &&
      prefetch.selectedEnvironmentId === (expected.selectedEnvironmentId ?? null) &&
      prefetch.wakeCommentIdsKey === canonicalWakeCommentIdsKey(expected.wakeCommentIds)
    );
  }

  async getValidatedDetailed(
    db: Db,
    key: WarmTurnPrepareCacheKey,
    inputDigest: string,
    options?: {
      wakeCommentIds?: readonly string[];
      selectedEnvironmentId?: string | null;
      storedSkillVersions?: Record<string, string | null> | null;
      savedShadowedSkills?: ReadonlyArray<{ key: string; shadowedBy: string }>;
      agentKey?: WarmTurnAgentSnapshotKey;
      earlyFingerprintPrefetch?: WarmTurnEarlyFingerprintPrefetch | null;
    },
  ): Promise<WarmTurnPrepareCacheLookupResult> {
    const formatted = formatWarmTurnPrepareCacheKey(key);
    const entry = this.entries.get(formatted);
    if (!entry) {
      if (!options?.agentKey) return { hit: false, reason: "no_entry" };
      return this.getValidatedAgentSnapshotDetailed(db, key, options.agentKey, inputDigest, options);
    }
    const preconditionMiss = this.checkEntryPreconditions(entry, inputDigest, options);
    if (preconditionMiss !== null) {
      this.entries.delete(formatted);
      return { hit: false, reason: preconditionMiss };
    }
    // Reuse a matching checkout-overlapped early prefetch if available; otherwise
    // overlap local skill-bundle availability checks with the DB fingerprint round-trip.
    const reuseEarly = this.matchesEarlyFingerprintPrefetch(options?.earlyFingerprintPrefetch, {
      scope: "issue",
      key,
      entryVersion: entry.entryVersion,
      selectedEnvironmentId: options?.selectedEnvironmentId,
      wakeCommentIds: options?.wakeCommentIds,
    });
    const availablePromise = reuseEarly
      ? options!.earlyFingerprintPrefetch!.availablePromise
      : Promise.all(entry.snapshot.runtimeSkillEntries.map(preparedSkillAvailable))
          .catch(() => [] as boolean[]);
    const validation = reuseEarly
      ? await options!.earlyFingerprintPrefetch!.validationPromise
      : await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
          ...key,
          selectedEnvironmentId: options?.selectedEnvironmentId,
          wakeCommentIds: options?.wakeCommentIds,
          prior: entry.watermarks
            ? { fingerprint: entry.fingerprint, watermarks: entry.watermarks }
            : undefined,
        });
    if (!validation.ok) {
      this.entries.delete(formatted);
      return {
        hit: false,
        reason: "fingerprint_read_failed",
        detail: validation.errorCode ? `${validation.reason}:${validation.errorCode}` : validation.reason,
      };
    }
    if (validation.wakeCommentSkillMentions > 0) {
      this.entries.delete(formatted);
      return { hit: false, reason: "wake_comment_skill_mentions" };
    }
    const changedFields = diffFingerprints(entry.fingerprint, validation.fingerprint);
    if (changedFields.length > 0) {
      this.entries.delete(formatted);
      const subParts = changedFields.includes("toolAuthPoliciesRev")
        ? diffToolAuthPoliciesSubParts(entry.fingerprint.toolAuthPoliciesRev, validation.fingerprint.toolAuthPoliciesRev)
        : [];
      return {
        hit: false,
        reason: "fingerprint_changed",
        changedFields,
        ...(subParts.length > 0 ? { detail: `toolAuthPoliciesRev:${subParts.join(",")}` } : {}),
      };
    }
    // A cached configuration outlives a single preparation. A lost or
    // damaged bundle must go through authorized selection and publication again.
    const available = await availablePromise;
    if (available.length !== entry.snapshot.runtimeSkillEntries.length || available.includes(false)) {
      this.entries.delete(formatted);
      return { hit: false, reason: "skill_versions_changed" };
    }
    entry.watermarks = { ...validation.watermarks };
    this.entries.delete(formatted);
    this.entries.set(formatted, entry);
    return { hit: true, snapshot: cloneWarmTurnExecutionConfigurationSnapshot(entry.snapshot), entryVersion: entry.entryVersion, scope: "issue" };
  }

  private async getValidatedAgentSnapshotDetailed(
    db: Db,
    key: WarmTurnPrepareCacheKey,
    agentKey: WarmTurnAgentSnapshotKey,
    inputDigest: string,
    options?: {
      wakeCommentIds?: readonly string[];
      selectedEnvironmentId?: string | null;
      storedSkillVersions?: Record<string, string | null> | null;
      savedShadowedSkills?: ReadonlyArray<{ key: string; shadowedBy: string }>;
      earlyFingerprintPrefetch?: WarmTurnEarlyFingerprintPrefetch | null;
    },
  ): Promise<WarmTurnPrepareCacheLookupResult> {
    if (!this.isMatchingAgentKey(key, agentKey)) {
      return { hit: false, reason: "no_entry" };
    }
    const formattedAgentKey = formatWarmTurnAgentSnapshotKey(agentKey);
    const agentEntry = this.agentEntries.get(formattedAgentKey);
    if (!agentEntry) return { hit: false, reason: "no_entry" };
    const preconditionMiss = this.checkEntryPreconditions(agentEntry, inputDigest, options);
    if (preconditionMiss !== null) {
      if (preconditionMiss === "ttl_expired") {
        this.agentEntries.delete(formattedAgentKey);
      }
      return { hit: false, reason: preconditionMiss };
    }
    // Reuse a matching checkout-overlapped early prefetch if available; otherwise
    // overlap local skill-bundle availability checks with the DB fingerprint round-trip.
    const reuseEarly = this.matchesEarlyFingerprintPrefetch(options?.earlyFingerprintPrefetch, {
      scope: "agent",
      key,
      entryVersion: agentEntry.entryVersion,
      selectedEnvironmentId: options?.selectedEnvironmentId,
      wakeCommentIds: options?.wakeCommentIds,
    });
    const availablePromise = reuseEarly
      ? options!.earlyFingerprintPrefetch!.availablePromise
      : Promise.all(agentEntry.snapshot.runtimeSkillEntries.map(preparedSkillAvailable))
          .catch(() => [] as boolean[]);
    const validation = reuseEarly
      ? await options!.earlyFingerprintPrefetch!.validationPromise
      : await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
          ...key,
          selectedEnvironmentId: options?.selectedEnvironmentId,
          wakeCommentIds: options?.wakeCommentIds,
          prior: agentEntry.watermarks
            ? { fingerprint: agentEntry.fingerprint, watermarks: agentEntry.watermarks }
            : undefined,
        });
    if (!validation.ok) {
      return {
        hit: false,
        reason: "fingerprint_read_failed",
        detail: validation.errorCode ? `${validation.reason}:${validation.errorCode}` : validation.reason,
      };
    }
    if (validation.wakeCommentSkillMentions > 0) {
      return { hit: false, reason: "wake_comment_skill_mentions" };
    }
    const overrides = validation.issueSnapshotOverrides;
    if (overrides.issueHasSkillMentions) {
      return { hit: false, reason: "agent_snapshot_issue_override", detail: "issue_skill_mentions" };
    }
    if (overrides.hasIssueProfileBindings) {
      return { hit: false, reason: "agent_snapshot_issue_override", detail: "issue_profile_bindings" };
    }
    if (overrides.hasIssueMcpGateways) {
      return { hit: false, reason: "agent_snapshot_issue_override", detail: "issue_mcp_gateways" };
    }
    if (overrides.hasIssueChatConversation) {
      return { hit: false, reason: "agent_snapshot_issue_override", detail: "issue_chat_conversation" };
    }
    if (overrides.hasIssueScopedToolPolicies) {
      return { hit: false, reason: "agent_snapshot_issue_override", detail: "issue_scoped_tool_policies" };
    }
    if (validation.fingerprint.mcpAppViewsRev !== "0:") {
      return { hit: false, reason: "agent_snapshot_issue_override", detail: "issue_mcp_app_views" };
    }
    const nonIssueChangedFields = diffFingerprints(agentEntry.fingerprint, validation.fingerprint).filter(
      (field) => field !== "issueConfigRev",
    );
    if (nonIssueChangedFields.length > 0) {
      this.agentEntries.delete(formattedAgentKey);
      const subParts = nonIssueChangedFields.includes("toolAuthPoliciesRev")
        ? diffToolAuthPoliciesSubParts(agentEntry.fingerprint.toolAuthPoliciesRev, validation.fingerprint.toolAuthPoliciesRev)
        : [];
      return {
        hit: false,
        reason: "fingerprint_changed",
        changedFields: nonIssueChangedFields,
        ...(subParts.length > 0 ? { detail: `toolAuthPoliciesRev:${subParts.join(",")}` } : {}),
      };
    }
    if (agentEntry.agentScopedIssueConfigRev !== overrides.agentScopedIssueConfigRev) {
      return { hit: false, reason: "agent_snapshot_issue_override", detail: "issue_scope_mismatch" };
    }
    const available = await availablePromise;
    if (available.length !== agentEntry.snapshot.runtimeSkillEntries.length || available.includes(false)) {
      this.agentEntries.delete(formattedAgentKey);
      return { hit: false, reason: "skill_versions_changed" };
    }
    agentEntry.watermarks = { ...validation.watermarks };
    this.agentEntries.delete(formattedAgentKey);
    this.agentEntries.set(formattedAgentKey, agentEntry);
    const formattedIssueKey = formatWarmTurnPrepareCacheKey(key);
    this.entries.delete(formattedIssueKey);
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    // `agentEntry.snapshot` is immutable once stored, and `getValidatedDetailed`
    // always clones on return, so promotion shares the immutable reference and
    // clones only once for the caller.
    this.entries.set(formattedIssueKey, {
      key: formattedIssueKey,
      entryVersion: agentEntry.entryVersion,
      inputDigest,
      fingerprint: { ...validation.fingerprint },
      watermarks: { ...validation.watermarks },
      snapshot: agentEntry.snapshot,
      cachedAtMs: this.now(),
    });
    return {
      hit: true,
      snapshot: cloneWarmTurnExecutionConfigurationSnapshot(agentEntry.snapshot),
      entryVersion: agentEntry.entryVersion,
      scope: "agent",
    };
  }

  async getValidated(
    db: Db,
    key: WarmTurnPrepareCacheKey,
    inputDigest: string,
    wakeCommentIds?: readonly string[],
    selectedEnvironmentId?: string | null,
    storedSkillVersions?: Record<string, string | null> | null,
    savedShadowedSkills?: ReadonlyArray<{ key: string; shadowedBy: string }>,
    agentKey?: WarmTurnAgentSnapshotKey,
  ): Promise<WarmTurnExecutionConfigurationSnapshot | null> {
    const result = await this.getValidatedDetailed(db, key, inputDigest, {
      wakeCommentIds,
      selectedEnvironmentId,
      storedSkillVersions,
      savedShadowedSkills,
      agentKey,
    });
    return result.hit ? result.snapshot : null;
  }

  invalidate(key: WarmTurnPrepareCacheKey): void {
    this.entries.delete(formatWarmTurnPrepareCacheKey(key));
  }

  invalidateAgentSnapshot(agentKey: WarmTurnAgentSnapshotKey): void {
    this.agentEntries.delete(formatWarmTurnAgentSnapshotKey(agentKey));
  }

  invalidateCompany(companyId: string): void {
    const prefix = `${companyId}:`;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
    for (const [k, entry] of this.agentEntries.entries()) {
      if (entry.companyId === companyId) this.agentEntries.delete(k);
    }
  }

  invalidateAgent(companyId: string, agentId: string): void {
    const prefix = `${companyId}:${agentId}:`;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
    for (const [k, entry] of this.agentEntries.entries()) {
      if (entry.companyId === companyId && entry.agentId === agentId) this.agentEntries.delete(k);
    }
  }

  clear(): void {
    this.entries.clear();
    this.agentEntries.clear();
  }
}

export const defaultWarmTurnPrepareCache = new WarmTurnPrepareCache();

export function getWarmTurnPrepareCacheIneligibilityReason(input: {
  issueId: string | null;
  context: Record<string, unknown>;
  hasStoredSkillVersions?: boolean;
  storedSkillVersionsInvalid?: boolean;
  agentStatus: string;
  trustPresetKind?: string;
  pinnedSkillTest: unknown;
  persistedNativeExecutionInput?: unknown;
  adoptingLiveRunner?: boolean;
  acceptedPlanContinuationWake: boolean;
  routineId?: string | null;
  usesCloudTrialInference: boolean;
}): string | null {
  if (!input.issueId) return "no_issue_id";
  if (input.agentStatus === "paused" || input.agentStatus === "terminated") return `agent_status:${input.agentStatus}`;
  if (input.trustPresetKind && input.trustPresetKind !== "standard") return `trust_preset:${input.trustPresetKind}`;
  if (input.context.forceFreshSession === true) return "force_fresh_session";
  if (input.context.refreshTools === true || input.context.paperclipRefreshTools === true) return "refresh_tools";
  if (input.storedSkillVersionsInvalid === true) return "stored_skill_versions_invalid";
  if (input.pinnedSkillTest) return "pinned_skill_test";
  if (input.adoptingLiveRunner) return "adopting_live_runner";
  if (input.acceptedPlanContinuationWake) return "accepted_plan_continuation_wake";
  if (input.usesCloudTrialInference) return "cloud_trial_inference";
  return null;
}

export function recordWarmPrepareCacheLookupTelemetry(params: {
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string | null;
  startedAtMs: number;
  endedAtMs: number;
  outcome: "hit" | "miss";
  reason: string;
  changedFields?: string[];
  detail?: string;
}): {
  name: string;
  parentName: string;
  startedAtMs: number;
  endedAtMs: number;
  attributes: Record<string, string>;
} {
  logger.info(
    {
      runId: params.runId,
      companyId: params.companyId,
      agentId: params.agentId,
      issueId: params.issueId,
      outcome: params.outcome,
      reason: params.reason,
      ...(params.changedFields?.length ? { changedFields: params.changedFields } : {}),
      ...(params.detail ? { detail: params.detail } : {}),
      elapsedMs: params.endedAtMs - params.startedAtMs,
    },
    params.outcome === "hit" ? "WarmTurnPrepareCache hit" : "WarmTurnPrepareCache miss",
  );
  return {
    name: "warm_prepare_cache",
    parentName: "task.prepare",
    startedAtMs: params.startedAtMs,
    endedAtMs: params.endedAtMs,
    attributes: {
      outcome: params.outcome,
      reason: params.reason,
      ...(params.changedFields?.length ? { changedFields: params.changedFields.join(",") } : {}),
      ...(params.detail ? { detail: params.detail } : {}),
    },
  };
}

export function resolveWarmPrepareCacheStoreSkipReason(
  beforeFp: WarmTurnFingerprintReadResult | null,
  afterFp: WarmTurnFingerprintReadResult | null,
): { reason: string; detail?: string } {
  if (!beforeFp) return { reason: "before_fp_missing" };
  if (!beforeFp.ok) {
    return {
      reason: `before_fp_failed:${beforeFp.reason}`,
      detail: beforeFp.errorCode ? `${beforeFp.errorCode}:${beforeFp.errorMessage ?? ""}` : beforeFp.errorMessage,
    };
  }
  if (!afterFp) return { reason: "after_fp_missing" };
  if (!afterFp.ok) {
    return {
      reason: `after_fp_failed:${afterFp.reason}`,
      detail: beforeFp.ok && afterFp.errorCode ? `${afterFp.errorCode}:${afterFp.errorMessage ?? ""}` : afterFp.errorMessage,
    };
  }
  const subParts = beforeFp.fingerprint.toolAuthPoliciesRev !== afterFp.fingerprint.toolAuthPoliciesRev
    ? diffToolAuthPoliciesSubParts(beforeFp.fingerprint.toolAuthPoliciesRev, afterFp.fingerprint.toolAuthPoliciesRev)
    : [];
  return {
    reason: "before_after_fingerprint_changed",
    ...(subParts.length > 0 ? { detail: `toolAuthPoliciesRev:${subParts.join(",")}` } : {}),
  };
}

export function recordWarmPrepareCacheStoreTelemetry(params: {
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string | null;
  startedAtMs: number;
  endedAtMs: number;
  stored: boolean;
  reason: string;
  changedFields?: string[];
  detail?: string;
  observabilityMode?: WarmTurnObservabilityCacheMode;
}): {
  name: string;
  parentName: string;
  startedAtMs: number;
  endedAtMs: number;
  attributes: Record<string, string | boolean>;
} {
  logger.info(
    {
      runId: params.runId,
      companyId: params.companyId,
      agentId: params.agentId,
      issueId: params.issueId,
      outcome: params.stored ? "stored" : "skipped",
      reason: params.reason,
      ...(params.changedFields?.length ? { changedFields: params.changedFields } : {}),
      ...(params.detail ? { detail: params.detail } : {}),
      ...(params.observabilityMode ? { observabilityMode: params.observabilityMode } : {}),
      elapsedMs: params.endedAtMs - params.startedAtMs,
    },
    params.stored ? "WarmTurnPrepareCache stored" : "WarmTurnPrepareCache store skipped",
  );
  const changedFieldsText = params.changedFields?.length
    ? params.changedFields.join(",").slice(0, 120)
    : undefined;
  const detailText = params.detail ? params.detail.slice(0, 120) : undefined;
  return {
    name: "warm_prepare_cache.store",
    parentName: "task.prepare",
    startedAtMs: params.startedAtMs,
    endedAtMs: params.endedAtMs,
    attributes: {
      stored: params.stored,
      skipReason: (params.stored ? "" : params.reason).slice(0, 120),
      reason: params.reason.slice(0, 120),
      ...(changedFieldsText ? { changedFields: changedFieldsText } : {}),
      ...(detailText ? { detail: detailText } : {}),
      ...(params.observabilityMode ? { observabilityMode: params.observabilityMode } : {}),
    },
  };
}

export function isWarmTurnPrepareCacheEligible(input: {
  issueId: string | null;
  context: Record<string, unknown>;
  hasStoredSkillVersions?: boolean;
  storedSkillVersionsInvalid?: boolean;
  agentStatus: string;
  trustPresetKind?: string;
  pinnedSkillTest: unknown;
  persistedNativeExecutionInput?: unknown;
  adoptingLiveRunner?: boolean;
  acceptedPlanContinuationWake: boolean;
  routineId?: string | null;
  usesCloudTrialInference: boolean;
}): boolean {
  return getWarmTurnPrepareCacheIneligibilityReason(input) === null;
}

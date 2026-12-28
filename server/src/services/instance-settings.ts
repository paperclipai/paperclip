import {
  getActivePendingLiveSideEffects,
  hasConnectorFlagDiff,
  hasExperimentalFlagDiff,
  invalidateConnectorRuntimes,
  notifyExperimentalFlagSideEffects,
  notifyLiveManagedConfigRefreshListeners,
  registerManagedConfigRefreshWorker,
  setPendingLiveSideEffects,
  type PendingLiveManagedSideEffects,
} from "./instance-settings-notifications.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { setResolvedCloudTrialInferenceEnabled } from "./cloud-onboarding-state.js";
import type { Db } from "@paperclipai/db";
import { agents, companies, instanceSettings } from "@paperclipai/db";

/**
 * A `Db` or an open transaction handle — the subset of query builders the
 * settings writes use. Lets `update` run inside a caller's transaction so
 * it commits atomically with a sibling write.
 */
type InstanceSettingsTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type InstanceSettingsWriteDb = Pick<
  Db | InstanceSettingsTransaction,
  "select" | "insert" | "update"
>;
import {
  DEFAULT_FEEDBACK_DATA_SHARING_PREFERENCE,
  DEFAULT_BACKUP_RETENTION,
  PAPERCLIP_CLOUD_MANAGED_BY,
  instanceGeneralSettingsSchema,
  type InstanceGeneralSettings,
  instanceExperimentalSettingsSchema,
  type InstanceExperimentalSettings,
  type InstanceExperimentalSettingsWithManaged,
  type ManagedExperimentalFeatureKey,
  type ManagedSettingMetadata,
  type PatchInstanceGeneralSettings,
  type InstanceSettings,
  type PatchInstanceSettings,
  type PatchInstanceExperimentalSettings,
} from "@paperclipai/shared";
import {
  INSTANCE_FEATURE_CATALOG,
  applyOperatorGeneralDefaults,
  stripOperatorGeneralEchoes,
} from "@paperclipai/shared";
import { eq, inArray } from "drizzle-orm";
import {
  commitLiveManagedInstanceConfig,
  getLiveManagedConfigGeneration,
  getManagedInstanceConfig,
  type LiveManagedConfigApplyResult,
  type ManagedInstanceConfig,
  type PreparedLiveManagedConfig,
} from "./managed-config.js";
import { getOperatorSettingDefaults } from "./setting-defaults.js";
import { resolveVisibleExperimentalSettingsForManagedConfig } from "./settings-visibility.js";
import { forbidden } from "../errors.js";
import {
  announceInstanceSettingsChange,
  invalidateInstanceSettingsCache,
  readThroughInstanceSettings,
} from "./instance-settings-cache.js";
import { isDatabaseTransaction } from "./membership-read-cache.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";

const DEFAULT_SINGLETON_KEY = "default";
const instanceGeneralSettingsStorageSchema = instanceGeneralSettingsSchema.strip();
const instanceExperimentalSettingsStorageSchema = instanceExperimentalSettingsSchema.strip();
const TRUTHY_RUNTIME_ENV_VALUES = new Set(["1", "true", "yes", "on"]);

interface InstanceSettingsServiceOptions {
  runtimeEnv?: Record<string, string | undefined>;
  now?: () => Date;
}

type WorktreeRunExecutionSuppressedReason =
  | "not_worktree_runtime"
  | "flag_disabled"
  | "missing_cutoff"
  | "missing_instance_id"
  | "instance_id_mismatch"
  | "settings_read_error";

export type WorktreeRunExecutionActivationState =
  | {
      armed: true;
      cutoff: string;
      activationInstanceId: string;
      reason: null;
    }
  | {
      armed: false;
      cutoff: null;
      activationInstanceId: string | null;
      reason: WorktreeRunExecutionSuppressedReason;
    };

export function isTruthyRuntimeEnvValue(value: string | undefined) {
  return typeof value === "string" && TRUTHY_RUNTIME_ENV_VALUES.has(value.trim().toLowerCase());
}

function getRuntimeInstanceId(env: Record<string, string | undefined>) {
  const instanceId = env.PAPERCLIP_INSTANCE_ID?.trim();
  return instanceId ? instanceId : null;
}

function stripServerManagedExperimentalPatchFields(
  patch: PatchInstanceExperimentalSettings | Record<string, unknown>,
): PatchInstanceExperimentalSettings {
  const {
    worktreeRunExecutionActivatedAt: _ignoredActivatedAt,
    worktreeRunExecutionActivationInstanceId: _ignoredActivationInstanceId,
    ...patchable
  } = patch as Record<string, unknown>;
  return patchable as PatchInstanceExperimentalSettings;
}

export function applyExperimentalSettingsPatch(
  current: unknown,
  patch: PatchInstanceExperimentalSettings | Record<string, unknown>,
  options: InstanceSettingsServiceOptions = {},
): InstanceExperimentalSettings {
  const previousExperimental = normalizeExperimentalSettings(current);
  const patchable = stripServerManagedExperimentalPatchFields(patch);
  const nextExperimental = normalizeExperimentalSettings({
    ...previousExperimental,
    ...patchable,
  });
  const hasWorktreeRunExecutionPatch = Object.prototype.hasOwnProperty.call(
    patchable,
    "enableWorktreeRunExecution",
  );

  if (!hasWorktreeRunExecutionPatch) {
    return nextExperimental;
  }

  if (nextExperimental.enableWorktreeRunExecution !== true) {
    return {
      ...nextExperimental,
      worktreeRunExecutionActivatedAt: null,
      worktreeRunExecutionActivationInstanceId: null,
    };
  }

  if (previousExperimental.enableWorktreeRunExecution === true) {
    return nextExperimental;
  }

  const runtimeEnv = options.runtimeEnv ?? process.env;
  if (!isTruthyRuntimeEnvValue(runtimeEnv.PAPERCLIP_IN_WORKTREE)) {
    return nextExperimental;
  }

  return {
    ...nextExperimental,
    worktreeRunExecutionActivatedAt: (options.now ?? (() => new Date()))().toISOString(),
    worktreeRunExecutionActivationInstanceId: getRuntimeInstanceId(runtimeEnv),
  };
}

function suppressWorktreeRunExecution(
  reason: WorktreeRunExecutionSuppressedReason,
  activationInstanceId: string | null = null,
): WorktreeRunExecutionActivationState {
  return {
    armed: false,
    cutoff: null,
    activationInstanceId,
    reason,
  };
}

export function resolveWorktreeRunExecutionActivation(
  experimental: InstanceExperimentalSettings,
  currentInstanceId: string | null | undefined,
): WorktreeRunExecutionActivationState {
  if (experimental.enableWorktreeRunExecution !== true) {
    return suppressWorktreeRunExecution(
      "flag_disabled",
      experimental.worktreeRunExecutionActivationInstanceId,
    );
  }
  if (!experimental.worktreeRunExecutionActivatedAt) {
    return suppressWorktreeRunExecution(
      "missing_cutoff",
      experimental.worktreeRunExecutionActivationInstanceId,
    );
  }
  if (!currentInstanceId) {
    return suppressWorktreeRunExecution(
      "missing_instance_id",
      experimental.worktreeRunExecutionActivationInstanceId,
    );
  }
  if (experimental.worktreeRunExecutionActivationInstanceId !== currentInstanceId) {
    return suppressWorktreeRunExecution(
      "instance_id_mismatch",
      experimental.worktreeRunExecutionActivationInstanceId,
    );
  }
  return {
    armed: true,
    cutoff: experimental.worktreeRunExecutionActivatedAt,
    activationInstanceId: currentInstanceId,
    reason: null,
  };
}

export async function resolveWorktreeRunExecutionActivationState(options: {
  getExperimental: () => Promise<InstanceExperimentalSettings>;
  runtimeEnv?: Record<string, string | undefined>;
}): Promise<WorktreeRunExecutionActivationState> {
  const runtimeEnv = options.runtimeEnv ?? process.env;
  if (!isTruthyRuntimeEnvValue(runtimeEnv.PAPERCLIP_IN_WORKTREE)) {
    return suppressWorktreeRunExecution("not_worktree_runtime");
  }
  try {
    return resolveWorktreeRunExecutionActivation(
      await options.getExperimental(),
      getRuntimeInstanceId(runtimeEnv),
    );
  } catch {
    return suppressWorktreeRunExecution("settings_read_error");
  }
}

function normalizeGeneralSettings(raw: unknown): InstanceGeneralSettings {
  const parsed = instanceGeneralSettingsStorageSchema.safeParse(raw ?? {});
  if (parsed.success) {
    return {
      censorUsernameInLogs: parsed.data.censorUsernameInLogs ?? false,
      feedbackDataSharingPreference:
        parsed.data.feedbackDataSharingPreference ?? DEFAULT_FEEDBACK_DATA_SHARING_PREFERENCE,
      backupRetention: parsed.data.backupRetention ?? DEFAULT_BACKUP_RETENTION,
      // Absent => unrestricted; only carry through an explicit policy.
      ...(parsed.data.executionMode ? { executionMode: parsed.data.executionMode } : {}),
    };
  }
  return {
    censorUsernameInLogs: false,
    feedbackDataSharingPreference: DEFAULT_FEEDBACK_DATA_SHARING_PREFERENCE,
    backupRetention: DEFAULT_BACKUP_RETENTION,
  };
}

export function normalizeExperimentalSettings(raw: unknown): InstanceExperimentalSettings {
  const parsed = instanceExperimentalSettingsStorageSchema.safeParse(raw ?? {});
  if (parsed.success) {
    return {
      // Environments graduated from Experimental; ignore historical off values.
      enableEnvironments: true,
      // Paperclip Runner graduated from Experimental; ignore historical off values.
      enableNativeRunner: true,
      enableAiConnectionRouters: parsed.data.enableAiConnectionRouters ?? false,
      enableManagedSandboxOnly: parsed.data.enableManagedSandboxOnly ?? false,
      enableIsolatedWorkspaces: parsed.data.enableIsolatedWorkspaces ?? false,
      remoteWorkspaceStorageEnabled: parsed.data.remoteWorkspaceStorageEnabled ?? true,
      enableIsolatedWorkspacesByDefault: parsed.data.enableIsolatedWorkspacesByDefault ?? false,
      enableStreamlinedLeftNavigation: parsed.data.enableStreamlinedLeftNavigation ?? true,
      // Streamlined UI graduated from Experimental; ignore historical off values.
      enableStreamlinedUi: true,
      // Apps graduated from Experimental. Ignore historical off values while
      // continuing to accept the compatibility key in stored settings.
      enableApps: true,
      enableMcpAggregators: true,
      // Assistant connections (MCP) graduated from Experimental; ignore historical off values.
      enablePublicMcp: true,
      // The AWS connector graduated from Experimental; ignore historical off values.
      enableAwsConnector: true,
      enableAzureFoundry: parsed.data.enableAzureFoundry ?? false,
      enableAwsAgentcore: parsed.data.enableAwsAgentcore ?? false,
      enableByocStorage: parsed.data.enableByocStorage ?? false,
      enableOpenAiDot: parsed.data.enableOpenAiDot ?? false,
      enableMuse: parsed.data.enableMuse ?? false,
      enableGrokBot: parsed.data.enableGrokBot ?? false,
      enableClaudeDuet: parsed.data.enableClaudeDuet ?? false,
      enableChatConnectors: parsed.data.enableChatConnectors ?? false,
      enableMicrosoftTeamsBot: parsed.data.enableMicrosoftTeamsBot ?? false,
      enableTelegramBot:
        raw !== null && typeof raw === "object" && !Array.isArray(raw) && "enableTelegramBot" in raw
          ? (parsed.data.enableTelegramBot ?? false)
          : (parsed.data.enableChatConnectors ?? false),
      enablePaperclipNotebook: parsed.data.enablePaperclipNotebook ?? false,
      enableGoogleWorkspaceConnector: parsed.data.enableGoogleWorkspaceConnector ?? false,
      enableGoogleWorkspaceSelfManagedConnector: parsed.data.enableGoogleWorkspaceSelfManagedConnector ?? true,
      enableAgentChat: true,
      enableCombinedInboxTasks: parsed.data.enableCombinedInboxTasks ?? true,
      enableArtifactsV1: parsed.data.enableArtifactsV1 ?? true,
      // Classic Task Interface has been removed; ignore historical on values.
      enableClassicTaskInterface: false,
      enableLegacyComposerSubmit: parsed.data.enableLegacyComposerSubmit ?? false,
      enableIssuePlanDecompositions: parsed.data.enableIssuePlanDecompositions ?? false,
      enableExperimentalFileViewer: parsed.data.enableExperimentalFileViewer ?? false,
      enableDottasRightTask: true,
      // External Objects graduated from Experimental; ignore historical off values.
      enableExternalObjects: true,
      enableBuiltInAgents: parsed.data.enableBuiltInAgents ?? false,
      enableBetaSkills: parsed.data.enableBetaSkills ?? false,
      // Status Cards have been removed; ignore historical on values.
      enableStatusCards: false,
      enableResponsibilities: parsed.data.enableResponsibilities ?? false,
      // Record Databases graduated from Experimental; ignore historical off values.
      enableRecords: true,
      enableThreeColumnDecisionInbox: parsed.data.enableThreeColumnDecisionInbox ?? false,
      enableInstallableRoutines: parsed.data.enableInstallableRoutines ?? false,
      // Fast responses graduated from Experimental; ignore historical off values.
      enableFastResponses: true,
      enableDecisionPrioritization: parsed.data.enableDecisionPrioritization ?? false,
      enableGoalsSidebarLink: parsed.data.enableGoalsSidebarLink ?? false,
      enableServerInfoDebugView: parsed.data.enableServerInfoDebugView ?? false,
      enablePaperclipDeveloperMode: parsed.data.enablePaperclipDeveloperMode ?? false,
      enableSimplifiedEnglishInteractions: parsed.data.enableSimplifiedEnglishInteractions ?? false,
      enableCloudTrialInference: parsed.data.enableCloudTrialInference ?? false,
      autoRestartDevServerWhenIdle: parsed.data.autoRestartDevServerWhenIdle ?? false,
      enableWorkspaceBranchReconcileForward: parsed.data.enableWorkspaceBranchReconcileForward ?? true,
      enableWorkspaceDirtyQuarantineRepair: parsed.data.enableWorkspaceDirtyQuarantineRepair ?? true,
      enableOwnerInstanceAdmin: parsed.data.enableOwnerInstanceAdmin ?? false,
      enableSandboxDuplexBridge: parsed.data.enableSandboxDuplexBridge ?? false,
      enableMcpTasks: parsed.data.enableMcpTasks ?? false,
      enableAntigravitySwarm: parsed.data.enableAntigravitySwarm ?? false,
      enableRunnerPreviewIngress: parsed.data.enableRunnerPreviewIngress ?? false,
      enableWorktreeRunExecution: parsed.data.enableWorktreeRunExecution ?? false,
      // Interactive decision views graduated from Experimental; ignore historical off values.
      enableInteractiveDecisionViews: true,
      enableCodeMode: parsed.data.enableCodeMode ?? false,
      enableTeams: parsed.data.enableTeams ?? false,
      worktreeRunExecutionActivatedAt: parsed.data.worktreeRunExecutionActivatedAt ?? null,
      worktreeRunExecutionActivationInstanceId:
        parsed.data.worktreeRunExecutionActivationInstanceId ?? null,
    };
  }
  return {
    enableEnvironments: true,
    enableNativeRunner: true,
    enableAiConnectionRouters: false,
    enableManagedSandboxOnly: false,
    enableIsolatedWorkspaces: false,
    // An unrelated malformed field must not erase an explicit enrollment opt-out.
    remoteWorkspaceStorageEnabled: !(
      raw !== null && typeof raw === "object" && !Array.isArray(raw)
      && "remoteWorkspaceStorageEnabled" in raw && raw.remoteWorkspaceStorageEnabled === false
    ),
    enableIsolatedWorkspacesByDefault: false,
    enableStreamlinedLeftNavigation: true,
    enableStreamlinedUi: true,
    enableApps: true,
    enableMcpAggregators: true,
    enablePublicMcp: true,
    enableOpenAiDot: false,
    enableMuse: false,
    enableGrokBot: false,
    enableClaudeDuet: false,
    enableChatConnectors: false,
    enableMicrosoftTeamsBot: false,
    enableTelegramBot: false,
    enablePaperclipNotebook: false,
    enableGoogleWorkspaceConnector: false,
    enableGoogleWorkspaceSelfManagedConnector: true,
    enableAwsConnector: true,
    enableAzureFoundry: false,
    enableAwsAgentcore: false,
    enableByocStorage: false,
    enableAgentChat: true,
    // An unrelated malformed field must not erase an explicit opt-out.
    enableCombinedInboxTasks: !(
      raw !== null && typeof raw === "object" && !Array.isArray(raw)
      && "enableCombinedInboxTasks" in raw && raw.enableCombinedInboxTasks === false
    ),
    enableArtifactsV1: true,
    enableClassicTaskInterface: false,
    enableLegacyComposerSubmit: false,
    enableIssuePlanDecompositions: false,
    enableExperimentalFileViewer: false,
    enableDottasRightTask: true,
    enableExternalObjects: true,
    enableBuiltInAgents: false,
    enableBetaSkills: false,
    enableStatusCards: false,
    enableResponsibilities: false,
    enableRecords: true,
    enableThreeColumnDecisionInbox: false,
    enableInstallableRoutines: false,
    enableFastResponses: true,
    enableDecisionPrioritization: false,
    enableGoalsSidebarLink: false,
    enableServerInfoDebugView: false,
    enablePaperclipDeveloperMode: false,
    enableSimplifiedEnglishInteractions: false,
    enableCloudTrialInference: false,
    autoRestartDevServerWhenIdle: false,
    enableWorkspaceBranchReconcileForward: true,
    enableWorkspaceDirtyQuarantineRepair: true,
    enableOwnerInstanceAdmin: false,
    enableSandboxDuplexBridge: false,
    enableMcpTasks: false,
    enableInteractiveDecisionViews: true,
    enableCodeMode: false,
    enableTeams: false,
    enableAntigravitySwarm: false,
    enableRunnerPreviewIngress: false,
    enableWorktreeRunExecution: false,
    worktreeRunExecutionActivatedAt: null,
    worktreeRunExecutionActivationInstanceId: null,
  };
}

export type ManagedExperimentalKeyMetadata = Partial<
  Record<ManagedExperimentalFeatureKey, ManagedSettingMetadata>
>;

/**
 * Overlay the cloud managed-config feature values over normalized settings.
 *
 * Read-time precedence: code floor (cloud) > managed overlay > tenant DB
 * value > schema default. (No code floors are expressed as flags today —
 * floors are enforced in code at the guarded routes, independent of any
 * flag value.) The overlay is deliberately never persisted: it re-asserts on
 * every read, so a DB restore or manual row edit cannot resurrect a
 * capability the harness has disabled.
 */
export function applyManagedExperimentalOverlay(
  experimental: InstanceExperimentalSettings,
  managedConfig: ManagedInstanceConfig | null,
): { experimental: InstanceExperimentalSettings; managedKeys: ManagedExperimentalKeyMetadata } {
  if (!managedConfig) return { experimental, managedKeys: {} };
  const next: InstanceExperimentalSettings = { ...experimental };
  const managedKeys: ManagedExperimentalKeyMetadata = {};
  for (const [key, value] of Object.entries(managedConfig.features) as Array<
    [ManagedExperimentalFeatureKey, boolean]
  >) {
    // Existing Cloud stack configs may still carry retired flags. Accept the
    // document during rollout, but never let retired flags override always-on or removed features.
    if (
      key === "enableApps"
      || key === "enableAgentChat"
      || key === "enableMcpAggregators"
      || key === "enablePublicMcp"
      || key === "enableEnvironments"
      || key === "enableNativeRunner"
      || key === "enableAwsConnector"
      || key === "enableExternalObjects"
      || key === "enableRecords"
      || key === "enableFastResponses"
      || key === "enableInteractiveDecisionViews"
      || key === "enableDottasRightTask"
      || key === "enableStatusCards"
      || key === "enableClassicTaskInterface"
      || key === "enableStreamlinedUi"
    ) continue;
    next[key] = value;
    managedKeys[key] = { managed: true, managedBy: PAPERCLIP_CLOUD_MANAGED_BY };
  }
  return { experimental: next, managedKeys };
}

/**
 * Flags whose `cloudDefault: true` elevates instance authority and must stay
 * opt-in via explicit `PAPERCLIP_MANAGED_CONFIG` rather than being auto-enabled
 * by `applyCloudCatalogDefaults`.
 */
const CLOUD_DEFAULT_OPT_IN_ONLY_KEYS = new Set<string>(["enableOwnerInstanceAdmin"]);

function isGuardedCloudCatalogDefault(
  key: string,
  entry: { cloudDefault: boolean; selfHostedDefault: boolean },
): boolean {
  return entry.cloudDefault !== entry.selfHostedDefault && !CLOUD_DEFAULT_OPT_IN_ONLY_KEYS.has(key);
}

/**
 * Apply catalog-declared Cloud defaults when Cloud and self-hosted diverge.
 *
 * The experimental schema carries one default per flag, and the feature
 * catalog pins it to `selfHostedDefault`. A flag whose `cloudDefault` differs
 * from `selfHostedDefault` would therefore normalize to the self-hosted default
 * on a managed instance whose tenant row and managed overlay both leave it
 * unset. Re-assert the declared `cloudDefault` for those flags (except
 * authority-elevating flags in `CLOUD_DEFAULT_OPT_IN_ONLY_KEYS`, which require
 * explicit managed config). An explicit tenant value or a managed feature value
 * still wins (the overlay is applied afterwards).
 */
export function applyCloudCatalogDefaults(
  experimental: InstanceExperimentalSettings,
  rawStored: unknown,
  managedConfig: ManagedInstanceConfig | null,
): InstanceExperimentalSettings {
  if (!managedConfig) return experimental;
  const stored =
    rawStored && typeof rawStored === "object" && !Array.isArray(rawStored)
      ? (rawStored as Record<string, unknown>)
      : {};
  const next: InstanceExperimentalSettings = { ...experimental };
  for (const [key, entry] of Object.entries(INSTANCE_FEATURE_CATALOG)) {
    if (!isGuardedCloudCatalogDefault(key, entry)) continue;
    if (typeof stored[key] === "boolean") continue;
    if (typeof managedConfig.features[key as ManagedExperimentalFeatureKey] === "boolean") continue;
    (next as unknown as Record<string, unknown>)[key] = entry.cloudDefault;
  }
  return next;
}

/**
 * Keep the write path from freezing a self-hosted default into a Cloud row.
 *
 * `updateExperimental` persists the whole normalized object, and the schema
 * normalizes an omitted flag to its self-hosted default. Without this step an
 * unrelated experimental write (say, turning on Decisions) would store
 * `enableChatConnectors: false` on a managed
 * instance whose tenant row had never mentioned the flag; every later read
 * would then treat the stored boolean as an explicit tenant choice and stop
 * re-asserting the Cloud default.
 *
 * For each guarded flag (see `applyCloudCatalogDefaults`), the stored key is
 * left absent unless the tenant already stored a boolean or this patch sets
 * the flag to something other than the Cloud default. A patch value equal to
 * the Cloud default is a full-GET echo of the read-time overlay, not a
 * choice, and is stripped the same way `stripOperatorGeneralEchoes` treats
 * operator defaults. Self-hosted rows are returned untouched.
 */
export function stripCloudCatalogDefaultEchoes(
  rawStored: unknown,
  patch: PatchInstanceExperimentalSettings | Record<string, unknown>,
  next: InstanceExperimentalSettings,
  managedConfig: ManagedInstanceConfig | null,
): Partial<InstanceExperimentalSettings> {
  if (!managedConfig) return next;
  const stored =
    rawStored && typeof rawStored === "object" && !Array.isArray(rawStored)
      ? (rawStored as Record<string, unknown>)
      : {};
  const patchRecord = patch as Record<string, unknown>;
  const result: Record<string, unknown> = { ...next };
  for (const [key, entry] of Object.entries(INSTANCE_FEATURE_CATALOG)) {
    if (!isGuardedCloudCatalogDefault(key, entry)) continue;
    if (typeof stored[key] === "boolean") continue;
    if (
      Object.prototype.hasOwnProperty.call(patchRecord, key) &&
      typeof patchRecord[key] === "boolean" &&
      patchRecord[key] !== entry.cloudDefault
    ) {
      continue;
    }
    delete result[key];
  }
  return result as Partial<InstanceExperimentalSettings>;
}

let experimentalSettingsMutationTail: Promise<void> = Promise.resolve();

function serializeExperimentalSettingsMutation<T>(work: () => Promise<T>): Promise<T> {
  const next = experimentalSettingsMutationTail.then(work, work);
  experimentalSettingsMutationTail = next.then(() => undefined, () => undefined);
  return next;
}

/**
 * Registers the server's delivery-work retry loop for failed post-activation
 * managed-config refreshes. Runs zero timers or DB queries while idle and holds
 * idle-sleep readiness until pending refreshes succeed.
 */
export function registerManagedConfigRefreshWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  db: Pick<Db, "select" | "insert" | "update" | "transaction">,
  options?: { retryMs?: number },
) {
  const svc = instanceSettingsService(db);
  return registerManagedConfigRefreshWorker(
    coordinator,
    () => svc.flushPendingLiveManagedConfigSideEffects(),
    options,
  );
}

export function instanceSettingsService(db: Pick<Db, "select" | "insert" | "update" | "transaction">, options: InstanceSettingsServiceOptions = {}) {
  // Fail closed: a malformed PAPERCLIP_MANAGED_CONFIG throws here (and at
  // boot in index.ts) rather than silently running without the overlay.
  const runtimeEnv = options.runtimeEnv ?? process.env;
  const computeManagedStateFor = (
    managedConfig: ManagedInstanceConfig | null,
    generation: number,
  ) => {
    const explicitVisible = resolveVisibleExperimentalSettingsForManagedConfig(managedConfig, runtimeEnv);
    const hasVisibleExperimentalOverrides = explicitVisible.configured && explicitVisible.keys.size > 0;
    const enforcedManagedConfig = hasVisibleExperimentalOverrides && managedConfig
      ? {
        ...managedConfig,
        features: Object.fromEntries(Object.entries(managedConfig.features)
          .filter(([key, enabled]) => enabled || !explicitVisible.keys.has(key))),
      }
      : managedConfig;
    return {
      generation,
      managedConfig,
      hasVisibleExperimentalOverrides,
      enforcedManagedConfig,
    };
  };
  const computeManagedState = () => computeManagedStateFor(
    getManagedInstanceConfig(runtimeEnv),
    runtimeEnv === process.env ? getLiveManagedConfigGeneration() : -1,
  );
  let managedState = computeManagedState();
  const resolveManagedState = () => {
    if (runtimeEnv === process.env && managedState.generation !== getLiveManagedConfigGeneration()) {
      managedState = computeManagedState();
    }
    return managedState;
  };
  // Same posture for PAPERCLIP_SETTING_DEFAULTS: parsed once, applied per
  // read, never persisted (see applyOperatorGeneralDefaults) — including on
  // the write path, where a full-GET echo of the overlaid value is stripped
  // back to the schema default (see stripOperatorGeneralEchoes).
  const operatorDefaults = getOperatorSettingDefaults(runtimeEnv);

  function toGeneralView(raw: unknown): InstanceGeneralSettings {
    return applyOperatorGeneralDefaults(normalizeGeneralSettings(raw), operatorDefaults);
  }

  function toExperimentalViewForState(
    raw: unknown,
    state: ReturnType<typeof computeManagedStateFor>,
    viewOptions: { syncTrialInference?: boolean } = {},
  ): InstanceExperimentalSettingsWithManaged {
    const { managedConfig, hasVisibleExperimentalOverrides, enforcedManagedConfig } = state;
    const stored = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const defaults = hasVisibleExperimentalOverrides ? { ...managedConfig?.features, ...stored } : raw;
    const { experimental, managedKeys } = applyManagedExperimentalOverlay(
      applyCloudCatalogDefaults(normalizeExperimentalSettings(defaults), defaults, managedConfig),
      enforcedManagedConfig,
    );
    if (viewOptions.syncTrialInference !== false && !options.runtimeEnv) {
      setResolvedCloudTrialInferenceEnabled(experimental.enableCloudTrialInference === true);
    }
    // Self-hosted responses stay byte-identical: no managedKeys field at all.
    return managedConfig ? { ...experimental, managedKeys } : experimental;
  }

  function toExperimentalView(raw: unknown): InstanceExperimentalSettingsWithManaged {
    return toExperimentalViewForState(raw, resolveManagedState());
  }

  function toInstanceSettings(row: typeof instanceSettings.$inferSelect): InstanceSettings {
    return {
      id: row.id,
      defaultEnvironmentId: row.defaultEnvironmentId ?? null,
      general: toGeneralView(row.general),
      experimental: toExperimentalView(row.experimental),
      createdAt: new Date(row.createdAt.getTime()),
      updatedAt: new Date(row.updatedAt.getTime()),
    } as InstanceSettings;
  }
  async function getOrCreateRow(runner: InstanceSettingsWriteDb = db) {
    const existing = await runner
      .select()
      .from(instanceSettings)
      .where(eq(instanceSettings.singletonKey, DEFAULT_SINGLETON_KEY))
      .then((rows) => rows[0] ?? null);
    if (existing) return existing;

    const now = new Date();
    const [created] = await runner
      .insert(instanceSettings)
      .values({
        singletonKey: DEFAULT_SINGLETON_KEY,
        general: {},
        experimental: {},
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [instanceSettings.singletonKey],
        set: {
          updatedAt: now,
        },
      })
      .returning();

    if (created) return created;

    const raced = await runner
      .select()
      .from(instanceSettings)
      .where(eq(instanceSettings.singletonKey, DEFAULT_SINGLETON_KEY))
      .then((rows) => rows[0] ?? null);
    if (raced) return raced;

    throw new Error("Failed to initialize instance settings row");
  }

  // The singleton load is replay-safe: the read is pure, and the create path is
  // an upsert on the fixed singleton key whose conflict branch only touches
  // updatedAt, so a replay after a write that may have committed resolves to the
  // same row. A transaction's lost connection cannot recover, so it is not replayed.
  function loadRowForRead(runner: InstanceSettingsWriteDb) {
    const load = () => getOrCreateRow(runner);
    return isDatabaseTransaction(runner) ? load() : retryIdempotentDatabaseOperation(load);
  }

  function getCachedRow(runner: InstanceSettingsWriteDb = db) {
    return readThroughInstanceSettings(runner, () => loadRowForRead(runner), { clone: false });
  }

  const runPendingLiveSideEffects = async (pending: PendingLiveManagedSideEffects): Promise<void> => {
    await db.transaction(async (tx) => {
      const [latestRow] = await tx
        .select({ experimental: instanceSettings.experimental })
        .from(instanceSettings)
        .where(eq(instanceSettings.singletonKey, DEFAULT_SINGLETON_KEY));
      const latestStored = latestRow?.experimental ?? {};
      const latestBefore = toExperimentalViewForState(latestStored, pending.beforeManagedState, {
        syncTrialInference: false,
      });
      const latestAfter = toExperimentalViewForState(latestStored, pending.afterManagedState, {
        syncTrialInference: false,
      });
      if (pending.connectorInvalidation || hasConnectorFlagDiff(latestBefore, latestAfter)) {
        await invalidateConnectorRuntimes(tx);
      }
      if (pending.experimentalChanged || hasExperimentalFlagDiff(latestBefore, latestAfter)) {
        await notifyExperimentalFlagSideEffects(tx, pending.beforeExperimental, pending.afterExperimental, {
          forceMcpTasks: pending.mcpTasksChanged || latestBefore.enableMcpTasks !== latestAfter.enableMcpTasks,
          forceMuse: pending.museChanged || latestBefore.enableMuse !== latestAfter.enableMuse,
          forceWorktreeRunExecution:
            pending.worktreeChanged || latestBefore.enableWorktreeRunExecution !== latestAfter.enableWorktreeRunExecution,
        });
      }
      await announceInstanceSettingsChange(tx);
    });
  };

  return {
    get: async (): Promise<InstanceSettings> => toInstanceSettings(await getCachedRow()),

    update: async (
      patch: PatchInstanceSettings,
      writeOptions?: { db?: InstanceSettingsWriteDb },
    ): Promise<InstanceSettings> => {
      // The write may run inside a caller-supplied transaction so it commits
      // atomically with a sibling write (e.g. clearing the managed-default
      // stamp on the environment row alongside a defaultEnvironmentId
      // change). Reads use the same runner so the row is visible to the tx.
      const runner = writeOptions?.db ?? db;
      const current = await getOrCreateRow(runner);
      const now = new Date();
      const [updated] = await runner
        .update(instanceSettings)
        .set({
          ...(Object.prototype.hasOwnProperty.call(patch, "defaultEnvironmentId")
            ? { defaultEnvironmentId: patch.defaultEnvironmentId ?? null }
            : {}),
          updatedAt: now,
        })
        .where(eq(instanceSettings.id, current.id))
        .returning();
      await announceInstanceSettingsChange(runner);
      return toInstanceSettings(updated ?? current);
    },

    getGeneral: async (
      readOptions?: { db?: InstanceSettingsWriteDb },
    ): Promise<InstanceGeneralSettings> => {
      const row = await getCachedRow(readOptions?.db);
      return toGeneralView(row.general);
    },

    getExperimentalReadOnly: async (runner: Pick<Db, "select"> = db): Promise<InstanceExperimentalSettingsWithManaged> => {
      const [row] = await runner.select({ experimental: instanceSettings.experimental }).from(instanceSettings)
        .where(eq(instanceSettings.singletonKey, DEFAULT_SINGLETON_KEY));
      return toExperimentalView(row?.experimental);
    },

    getExperimental: async (
      readOptions?: { db?: InstanceSettingsWriteDb },
    ): Promise<InstanceExperimentalSettingsWithManaged> => {
      const row = await getCachedRow(readOptions?.db);
      return toExperimentalView(row.experimental);
    },

    updateGeneral: async (patch: PatchInstanceGeneralSettings): Promise<InstanceSettings> => {
      const current = await getOrCreateRow();
      const storedGeneral = normalizeGeneralSettings(current.general);
      // A full-GET echo carries the overlaid operator value for a field the
      // user never chose; stripping it keeps the overlay strictly read-time,
      // so changing or unsetting the variable later still takes effect.
      const nextGeneral = stripOperatorGeneralEchoes(
        storedGeneral,
        normalizeGeneralSettings({ ...storedGeneral, ...patch }),
        operatorDefaults,
      );
      const now = new Date();
      const [updated] = await db
        .update(instanceSettings)
        .set({
          general: { ...nextGeneral },
          updatedAt: now,
        })
        .where(eq(instanceSettings.id, current.id))
        .returning();
      await announceInstanceSettingsChange(db);
      return toInstanceSettings(updated ?? current);
    },

    updateExperimental: (patch: PatchInstanceExperimentalSettings): Promise<InstanceSettings> =>
      serializeExperimentalSettingsMutation(async () => {
      const { managedConfig, hasVisibleExperimentalOverrides, enforcedManagedConfig } = resolveManagedState();
      for (const [key, enabled] of Object.entries(managedConfig?.features ?? {})) {
        // Retired keys are ignored on read, so an old client's write must not be rejected.
        if (
          key === "enablePublicMcp"
          || key === "enableEnvironments"
          || key === "enableNativeRunner"
          || key === "enableAwsConnector"
          || key === "enableExternalObjects"
          || key === "enableRecords"
          || key === "enableFastResponses"
          || key === "enableInteractiveDecisionViews"
          || key === "enableDottasRightTask"
          || key === "enableStatusCards"
          || key === "enableClassicTaskInterface"
          || key === "enableStreamlinedUi"
        ) continue;
        if (enabled && patch[key as ManagedExperimentalFeatureKey] === false) {
          throw forbidden(`${key} is enabled by Paperclip Cloud and cannot be disabled on this instance`, {
            code: "settings_operator_managed",
          });
        }
      }
      const current = await getOrCreateRow();
      const effectivePatch: PatchInstanceExperimentalSettings = { ...patch };
      if (enforcedManagedConfig) {
        for (const [key, managedValue] of Object.entries(enforcedManagedConfig.features) as Array<
          [ManagedExperimentalFeatureKey, boolean]
        >) {
          if (
            Object.prototype.hasOwnProperty.call(effectivePatch, key)
            && effectivePatch[key] === managedValue
          ) {
            delete effectivePatch[key];
          }
        }
      }
      // Build from the raw stored record so enforced managed overlays never
      // overwrite unrelated saved choices. Guarded Cloud flags stay absent from
      // the row unless chosen, so the read-time catalog default keeps applying
      // (see stripCloudCatalogDefaultEchoes).
      const patchedExperimental = applyExperimentalSettingsPatch(
        current.experimental,
        effectivePatch,
        options,
      );
      const nextExperimental: Partial<InstanceExperimentalSettings> = hasVisibleExperimentalOverrides
        ? { ...patchedExperimental }
        : stripCloudCatalogDefaultEchoes(
          current.experimental,
          effectivePatch,
          patchedExperimental,
          managedConfig,
        );
      if (hasVisibleExperimentalOverrides) {
        const stored =
          current.experimental && typeof current.experimental === "object" && !Array.isArray(current.experimental)
            ? (current.experimental as Record<string, unknown>)
            : null;
        for (const key of Object.keys(INSTANCE_FEATURE_CATALOG) as ManagedExperimentalFeatureKey[]) {
          if (typeof stored?.[key] !== "boolean" && !Object.prototype.hasOwnProperty.call(effectivePatch, key)) {
            delete nextExperimental[key];
          }
        }
      }
      const now = new Date();
      const [updated] = await db.transaction(async tx => {
        await announceInstanceSettingsChange(tx);
        await notifyExperimentalFlagSideEffects(
          tx,
          toExperimentalView(current.experimental),
          toExperimentalView(nextExperimental),
          {
            forceMcpTasks: patch.enableMcpTasks !== undefined,
            forceWorktreeRunExecution: patch.enableWorktreeRunExecution !== undefined,
          },
        );
        return tx
          .update(instanceSettings)
          .set({
            experimental: { ...nextExperimental },
            updatedAt: now,
          })
          .where(eq(instanceSettings.id, current.id))
          .returning();
      });
      return toInstanceSettings(updated ?? current);
      }),

    /**
     * Applies a validated live `PAPERCLIP_MANAGED_CONFIG` overlay without
     * exposing uncommitted flags or racing `updateExperimental`:
     * 1. Serializes with `updateExperimental`, locks `instance_settings`
     *    `FOR SHARE`, computes the effective diff, and commits `beforeCommit`.
     * 2. Activates the overlay, trial-inference state, and cache invalidation
     *    strictly post-commit.
     * 3. Runs post-activation connector invalidation and worker wakes; on
     *    failure, retains pending flags and wakes the coordinator retry worker.
     */
    applyLiveManagedConfig: (
      prepared: Extract<PreparedLiveManagedConfig, { ok: true }>,
      hooks?: {
        beforeCommit?: (tx: InstanceSettingsTransaction) => Promise<void>;
        afterCommit?: () => void;
      },
    ): Promise<Extract<LiveManagedConfigApplyResult, { applied: true }>> =>
      serializeExperimentalSettingsMutation(async () => {
        const useProcessOverlay = runtimeEnv === process.env;
        const activePending = useProcessOverlay ? getActivePendingLiveSideEffects() : null;
        const beforeManagedState = resolveManagedState();
        const afterManagedState = computeManagedStateFor(prepared.config, -1);

        let beforeExperimental!: InstanceExperimentalSettings;
        let afterExperimental!: InstanceExperimentalSettings;
        await db.transaction(async (tx) => {
          const query = tx
            .select({ experimental: instanceSettings.experimental })
            .from(instanceSettings)
            .where(eq(instanceSettings.singletonKey, DEFAULT_SINGLETON_KEY));
          const [row] = await ("for" in query && typeof query.for === "function" ? query.for("share") : query);
          const storedExperimental = row?.experimental ?? {};
          beforeExperimental = toExperimentalViewForState(storedExperimental, beforeManagedState, {
            syncTrialInference: false,
          });
          afterExperimental = toExperimentalViewForState(storedExperimental, afterManagedState, {
            syncTrialInference: false,
          });
          if (hooks?.beforeCommit) {
            await hooks.beforeCommit(tx);
          }
        });

        const committed = commitLiveManagedInstanceConfig(prepared, runtimeEnv);
        if (!options.runtimeEnv) {
          setResolvedCloudTrialInferenceEnabled(afterExperimental.enableCloudTrialInference === true);
        }
        invalidateInstanceSettingsCache();
        hooks?.afterCommit?.();

        const pending: PendingLiveManagedSideEffects = {
          generation: getLiveManagedConfigGeneration(),
          connectorInvalidation:
            Boolean(activePending?.connectorInvalidation)
            || hasConnectorFlagDiff(beforeExperimental, afterExperimental),
          experimentalChanged:
            Boolean(activePending?.experimentalChanged)
            || hasExperimentalFlagDiff(beforeExperimental, afterExperimental),
          mcpTasksChanged:
            Boolean(activePending?.mcpTasksChanged)
            || beforeExperimental.enableMcpTasks !== afterExperimental.enableMcpTasks,
          museChanged:
            Boolean(activePending?.museChanged)
            || beforeExperimental.enableMuse !== afterExperimental.enableMuse,
          worktreeChanged:
            Boolean(activePending?.worktreeChanged)
            || beforeExperimental.enableWorktreeRunExecution !== afterExperimental.enableWorktreeRunExecution,
          beforeExperimental,
          afterExperimental,
          beforeManagedState,
          afterManagedState,
        };
        if (useProcessOverlay) setPendingLiveSideEffects(pending);

        try {
          await runPendingLiveSideEffects(pending);
        } catch (error) {
          if (useProcessOverlay) notifyLiveManagedConfigRefreshListeners();
          throw error;
        }
        if (useProcessOverlay) setPendingLiveSideEffects(null);
        return committed;
      }),

    flushPendingLiveManagedConfigSideEffects: (): Promise<boolean> =>
      serializeExperimentalSettingsMutation(async () => {
        if (runtimeEnv !== process.env) return false;
        const pending = getActivePendingLiveSideEffects();
        if (!pending) return false;
        await runPendingLiveSideEffects(pending);
        setPendingLiveSideEffects(null);
        return true;
      }),

    listCompanyIds: async (): Promise<string[]> => {
      const read = () => db
        .select({ id: companies.id })
        .from(companies)
        .then((rows) => rows.map((row) => row.id));
      return isDatabaseTransaction(db) ? read() : retryIdempotentDatabaseOperation(read);
    },

    /** The company of each named agent that exists. */
    listAgentCompanies: async (agentIds: string[]): Promise<Map<string, string>> =>
      agentIds.length === 0
        ? new Map()
        : db
          .select({ id: agents.id, companyId: agents.companyId })
          .from(agents)
          .where(inArray(agents.id, agentIds))
          .then((rows) => new Map(rows.map((row) => [row.id, row.companyId]))),
  };
}

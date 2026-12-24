import { z } from "zod";
import { DEFAULT_FEEDBACK_DATA_SHARING_PREFERENCE } from "../types/feedback.js";
import {
  DAILY_RETENTION_PRESETS,
  WEEKLY_RETENTION_PRESETS,
  MONTHLY_RETENTION_PRESETS,
  DEFAULT_BACKUP_RETENTION,
  DEFAULT_REMOTE_MCP_RESPONSE_MAX_BYTES,
  MIN_REMOTE_MCP_RESPONSE_MAX_BYTES,
  MAX_REMOTE_MCP_RESPONSE_MAX_BYTES,
} from "../types/instance.js";
import { feedbackDataSharingPreferenceSchema } from "./feedback.js";
import { shapeWithoutDefaults } from "./partial.js";

function presetSchema<T extends readonly number[]>(presets: T, label: string) {
  return z.number().refine(
    (v): v is T[number] => (presets as readonly number[]).includes(v),
    { message: `${label} must be one of: ${presets.join(", ")}` },
  );
}

export const backupRetentionPolicySchema = z.object({
  dailyDays: presetSchema(DAILY_RETENTION_PRESETS, "dailyDays").default(DEFAULT_BACKUP_RETENTION.dailyDays),
  weeklyWeeks: presetSchema(WEEKLY_RETENTION_PRESETS, "weeklyWeeks").default(DEFAULT_BACKUP_RETENTION.weeklyWeeks),
  monthlyMonths: presetSchema(MONTHLY_RETENTION_PRESETS, "monthlyMonths").default(DEFAULT_BACKUP_RETENTION.monthlyMonths),
});

export const remoteMcpResponseMaxBytesSchema = z
  .number()
  .int()
  .min(MIN_REMOTE_MCP_RESPONSE_MAX_BYTES)
  .max(MAX_REMOTE_MCP_RESPONSE_MAX_BYTES);

export const instanceGeneralSettingsSchema = z.object({
  censorUsernameInLogs: z.boolean().default(false),
  feedbackDataSharingPreference: feedbackDataSharingPreferenceSchema.default(
    DEFAULT_FEEDBACK_DATA_SHARING_PREFERENCE,
  ),
  backupRetention: backupRetentionPolicySchema.default(DEFAULT_BACKUP_RETENTION),
  maxRemoteMcpResponseBytes: remoteMcpResponseMaxBytesSchema.default(DEFAULT_REMOTE_MCP_RESPONSE_MAX_BYTES),
  // Execution policy. Absent/"any" = unrestricted; "kubernetes" forces the
  // Kubernetes sandbox provider and denies local/ssh execution (cloud_tenant).
  executionMode: z.enum(["kubernetes", "any"]).optional(),
}).strict();

export const patchInstanceGeneralSettingsSchema = z
  .object(shapeWithoutDefaults(instanceGeneralSettingsSchema.shape))
  .partial()
  .strict();

export const instanceExperimentalSettingsSchema = z.object({
  // Deprecated compatibility key. Environments graduated from Experimental
  // and are always enabled; older stored rows, managed configs, and clients may still send it.
  enableEnvironments: z.boolean().default(true),
  // Deprecated compatibility key. Paperclip Runner graduated from Experimental
  // and is always enabled; older stored rows, managed configs, and clients may still send it.
  enableNativeRunner: z.boolean().default(true),
  enableAiConnectionRouters: z.boolean().default(false),
  enableManagedSandboxOnly: z.boolean().default(false),
  enableIsolatedWorkspaces: z.boolean().default(false),
  remoteWorkspaceStorageEnabled: z.boolean().default(true),
  enableIsolatedWorkspacesByDefault: z.boolean().default(false),
  enableStreamlinedLeftNavigation: z.boolean().default(true),
  // Deprecated compatibility key. Streamlined UI graduated from Experimental
  // and is always enabled; older stored rows, managed configs, and clients may
  // still send it.
  enableStreamlinedUi: z.boolean().default(true),
  // Deprecated compatibility key. Apps is a standard product surface and is
  // always enabled; this remains accepted so older stored rows and managed
  // configs continue to load during upgrades.
  enableApps: z.boolean().default(true),
  // Deprecated compatibility key. Assistant connections (MCP) graduated from
  // Experimental and are always enabled; older stored rows, managed configs
  // and clients may still send it.
  enablePublicMcp: z.boolean().default(true),
  enableOpenAiDot: z.boolean().default(false),
  enableGrokBot: z.boolean().default(false),
  enableMuse: z.boolean().default(false),
  enableChatConnectors: z.boolean().default(false),
  enableMicrosoftTeamsBot: z.boolean().default(false),
  // Deprecated compatibility key. GitHub review bots graduated from
  // Experimental and are always enabled; older stored rows, managed configs
  // and clients may still send it.
  enableGitHubReviewBots: z.boolean().default(true),
  // Compatibility only: old stored and managed values must still parse.
  enableMcpAggregators: z.boolean().default(true),
  // Deprecated compatibility key. Memory connectors graduated from Experimental
  // and are always enabled; older stored rows and managed configs may still send it.
  enableMemoryConnectors: z.boolean().default(true),
  enablePaperclipNotebook: z.boolean().default(false),
  enableGoogleWorkspaceConnector: z.boolean().default(false),
  // Deprecated compatibility key. The Dreamdata connector graduated from Experimental
  // and is always enabled; older stored rows and managed configs may still send it.
  enableDreamdataConnector: z.boolean().default(true),
  enableGoogleWorkspaceSelfManagedConnector: z.boolean().default(true),
  enableAwsConnector: z.boolean().default(true),
  enableAzureFoundry: z.boolean().default(false),
  enableAgentChat: z.boolean().default(true),
  enableCombinedInboxTasks: z.boolean().default(false),
  enableArtifactsV1: z.boolean().default(true),
  enableConferenceRoomChat: z.boolean().default(false),
  enableClassicTaskInterface: z.boolean().default(false),
  enableLegacyComposerSubmit: z.boolean().default(false),
  enableIssuePlanDecompositions: z.boolean().default(false),
  enableExperimentalFileViewer: z.boolean().default(false),
  // Deprecated compatibility key. External objects graduated from Experimental
  // and are always enabled; older stored rows, managed configs, and clients may
  // still send it.
  enableExternalObjects: z.boolean().default(true),
  enableSmokeLab: z.boolean().default(false),
  enableBuiltInAgents: z.boolean().default(false),
  enableBetaSkills: z.boolean().default(false),
  // Deprecated compatibility key. Summaries have been removed; older stored
  // rows, managed configs, and clients may still reference it.
  enableSummaries: z.boolean().default(false),
  // Deprecated compatibility key. Status Cards have been removed; older stored
  // rows, managed configs, and clients may still reference it.
  enableStatusCards: z.boolean().default(false),
  enableResponsibilities: z.boolean().default(false),
  enableRecords: z.boolean().default(false),
  // Deprecated compatibility key. The Decisions sidebar link was retired; older
  // stored rows and clients may still send it.
  enableDecisions: z.boolean().default(false),
  // Deprecated compatibility key. Fast responses graduated from Experimental
  // and are always enabled; older stored rows, managed configs, and clients may
  // still send it.
  enableFastResponses: z.boolean().default(true),
  enableDecisionPrioritization: z.boolean().default(false),
  enableGoalsSidebarLink: z.boolean().default(false),
  enableServerInfoDebugView: z.boolean().default(false),
  enablePaperclipDeveloperMode: z.boolean().default(false),
  enableSimplifiedEnglishInteractions: z.boolean().default(false),
  enableCloudTrialInference: z.boolean().default(false),
  autoRestartDevServerWhenIdle: z.boolean().default(false),
  enableWorkspaceBranchReconcileForward: z.boolean().default(true),
  enableWorkspaceDirtyQuarantineRepair: z.boolean().default(true),
  enableOwnerInstanceAdmin: z.boolean().default(false),
  // Kill switch for the sandbox duplex command-stream bridge. Default off. When
  // off the host keeps the file bridge for every run with no manifest change and
  // no redeploy. The host reads this per run before it selects the transport.
  enableSandboxDuplexBridge: z.boolean().default(false),
  // MCP Tasks (io.modelcontextprotocol/tasks): durable long provider calls.
  // Off: Paperclip never declares the extension, so servers never return tasks.
  enableMcpTasks: z.boolean().default(false),
  // Trusted /swarm for Google Antigravity agents (Antigravity CLI route). Default off.
  enableAntigravitySwarm: z.boolean().default(false),
  // Deprecated compatibility key. Provider WebSocket ingress is always enabled
  // with Paperclip Runner; this remains accepted so older stored rows and managed configs keep loading.
  enableRunnerPreviewIngress: z.boolean().default(false),
  enableWorktreeRunExecution: z.boolean().default(false),
  // Deprecated compatibility key. Interactive decision views graduated from
  // Experimental and are always enabled; older stored rows, managed configs,
  // and clients may still send it.
  enableInteractiveDecisionViews: z.boolean().default(true),
  enableCodeMode: z.boolean().default(false),
  worktreeRunExecutionActivatedAt: z.string().datetime().nullable().default(null),
  worktreeRunExecutionActivationInstanceId: z.string().min(1).nullable().default(null),
}).strict();

export const patchInstanceExperimentalSettingsSchema = z
  .object(
    shapeWithoutDefaults(
      instanceExperimentalSettingsSchema
        .omit({
          worktreeRunExecutionActivatedAt: true,
          worktreeRunExecutionActivationInstanceId: true,
        })
        .shape,
    ),
  )
  .partial()
  .strip();

export const managedSettingMetadataSchema = z.object({
  managed: z.literal(true),
  managedBy: z.literal("paperclip-cloud"),
}).strict();

// Response shape of the experimental settings endpoints: on cloud-managed
// instances every overlaid key is listed in `managedKeys`; self-hosted
// responses omit the field entirely.
export const instanceExperimentalSettingsWithManagedSchema = instanceExperimentalSettingsSchema.extend({
  managedKeys: z.record(z.string(), managedSettingMetadataSchema).optional(),
}).strict();

export const patchInstanceSettingsSchema = z.object({
  defaultEnvironmentId: z.string().guid().nullable().optional(),
}).strict();

// The longest time a task drain can run before it expires on its own. A
// caller can send a shorter `ttlMs`, but not a longer one — the request must
// fail instead of the server silently clamping the value.
export const MAX_TASK_DRAIN_TTL_MS = 24 * 60 * 60 * 1000;

export const startTaskDrainRequestSchema = z.object({
  purpose: z.literal("idle").optional(),
  ttlMs: z.number().int().positive().max(MAX_TASK_DRAIN_TTL_MS).nullable().optional(),
}).strict().refine(value => value.purpose !== "idle" ||
  (typeof value.ttlMs === "number" && value.ttlMs >= 5_000 && value.ttlMs <= 300_000),
  { message: "Idle holds require ttlMs between 5000 and 300000", path: ["ttlMs"] });

export type InstanceGeneralSettings = z.infer<typeof instanceGeneralSettingsSchema>;
// The patch schema removes each default so an absent key stays absent. Declare
// the type from the full settings type, so every field keeps its precise type.
export type PatchInstanceGeneralSettings = Partial<InstanceGeneralSettings>;
export type InstanceExperimentalSettings = z.infer<typeof instanceExperimentalSettingsSchema>;
export type PatchInstanceExperimentalSettings = Partial<
  Omit<
    InstanceExperimentalSettings,
    "worktreeRunExecutionActivatedAt" | "worktreeRunExecutionActivationInstanceId"
  >
>;
export type PatchInstanceSettings = z.infer<typeof patchInstanceSettingsSchema>;
export type StartTaskDrainRequest = z.infer<typeof startTaskDrainRequestSchema>;

export const instanceSettingsSchema = z.object({
  id: z.string().guid(),
  defaultEnvironmentId: z.string().guid().nullable(),
  general: instanceGeneralSettingsSchema,
  experimental: instanceExperimentalSettingsWithManagedSchema,
  createdAt: z.union([z.date(), z.string().datetime()]),
  updatedAt: z.union([z.date(), z.string().datetime()]),
}).strict();

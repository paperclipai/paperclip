import type { FeedbackDataSharingPreference } from "./feedback.js";

export const DAILY_RETENTION_PRESETS = [3, 7, 14] as const;
export const WEEKLY_RETENTION_PRESETS = [1, 2, 4] as const;
export const MONTHLY_RETENTION_PRESETS = [1, 3, 6] as const;
export interface BackupRetentionPolicy {
  dailyDays: (typeof DAILY_RETENTION_PRESETS)[number];
  weeklyWeeks: (typeof WEEKLY_RETENTION_PRESETS)[number];
  monthlyMonths: (typeof MONTHLY_RETENTION_PRESETS)[number];
}

export const DEFAULT_BACKUP_RETENTION: BackupRetentionPolicy = {
  dailyDays: 7,
  weeklyWeeks: 4,
  monthlyMonths: 1,
};

export const DEFAULT_REMOTE_MCP_RESPONSE_MAX_BYTES = 1_000_000;
export const MIN_REMOTE_MCP_RESPONSE_MAX_BYTES = 262_144;
export const MAX_REMOTE_MCP_RESPONSE_MAX_BYTES = 10_000_000;
export const REMOTE_MCP_RESPONSE_MAX_BYTES_PRESETS = [
  262_144,
  524_288,
  1_000_000,
  2_000_000,
  5_000_000,
  10_000_000,
] as const;

/**
 * Instance-wide execution policy.
 *
 * - `"any"` (default / absent): unrestricted — any environment driver (local,
 *   ssh, sandbox) may run agents. Preserves single-tenant / local-trusted
 *   behavior.
 * - `"kubernetes"`: force ALL agent execution onto the Kubernetes
 *   sandbox-provider environment and REFUSE local/in-process execution. Used by
 *   shared cloud (cloud_tenant) instances so untrusted tenant agents can never
 *   run in the server process or on an unsandboxed local/ssh adapter.
 */
export type InstanceExecutionMode = "kubernetes" | "any";

export interface InstanceGeneralSettings {
  censorUsernameInLogs: boolean;
  feedbackDataSharingPreference: FeedbackDataSharingPreference;
  backupRetention: BackupRetentionPolicy;
  maxRemoteMcpResponseBytes: number;
  /**
   * Execution policy. Absent/`"any"` = unrestricted; `"kubernetes"` forces the
   * Kubernetes sandbox provider and denies local/ssh execution.
   */
  executionMode?: InstanceExecutionMode;
}

export interface InstanceExperimentalSettings {
  enableEnvironments: boolean;
  /**
   * Exposes the experimental Paperclip Runner adapter for new selections.
   * Existing native runs ignore later flag changes so they remain recoverable.
   */
  enableNativeRunner: boolean;
  enableAiConnectionRouters: boolean;
  /**
   * Hide the local environment and run all agents in the platform-managed
   * sandbox environment. Run selection refuses local while this is on.
   */
  enableManagedSandboxOnly: boolean;
  enableIsolatedWorkspaces: boolean;
  /** Enroll eligible native sandbox workspaces in remote, snapshot-backed storage. */
  remoteWorkspaceStorageEnabled: boolean;
  /**
   * Move the execution workspace default for a project that carries no policy
   * of its own from the shared project checkout to an isolated per-task
   * worktree. Inert unless `enableIsolatedWorkspaces` is also on, and never
   * overrides a project that stores its own policy.
   */
  enableIsolatedWorkspacesByDefault: boolean;
  enableStreamlinedLeftNavigation: boolean;
  /**
   * Use the streamlined shell, navigation, and contextual-sidebar experience.
   * Missing legacy values default on; the retired left-navigation preference
   * remains separate so an old opt-out cannot disable the broader UI.
   */
  enableStreamlinedUi: boolean;
  /** @deprecated Compatibility key only. Apps is always enabled. */
  enableApps: boolean;
  /** Exposes chat connector setup and Board surfaces; existing delivery continues when hidden. */
  enableChatConnectors: boolean;
  /** @deprecated Compatibility key only. GitHub review bots are always enabled. */
  enableGitHubReviewBots: boolean;
  /** @deprecated Compatibility key only. Assistant connections (MCP) are always enabled. */
  enablePublicMcp: boolean;
  /** Enable the standalone Dot choice and dedicated agent MCP connection independently of the general Runner rollout. */
  enableOpenAiDot: boolean;
  /** Enable experimental Grok Bot agents; requires MCP and the managed/native Runner. */
  enableGrokBot: boolean;
  enableMuse: boolean;
  /** @deprecated Compatibility key only. MCP aggregators are always enabled. */
  enableMcpAggregators: boolean;
  /** Show experimental memory connection setup. Existing connections remain usable. */
  enableMemoryConnectors: boolean;
  enablePaperclipNotebook: boolean;
  /** Show and allow the built-in Google Workspace connector while its Google verification is pending. */
  enableGoogleWorkspaceConnector: boolean;
  /** Show and allow the built-in Dreamdata MCP connector while Dreamdata OAuth allowlist approval is pending. */
  enableDreamdataConnector: boolean;
  /** Show and allow the self-managed Google Workspace Paperclip Closed Beta connector. */
  enableGoogleWorkspaceSelfManagedConnector: boolean;
  /** Show and allow the AWS connector (minted per-connection AWS credentials). */
  enableAwsConnector: boolean;
  /** Show and allow Microsoft Foundry project connections, hired custom Foundry agents, and Azure Foundry Hosted Agents / BYO AKS environments. */
  enableAzureFoundry: boolean;
  enableAgentChat: boolean;
  /** Reorganized left nav, Inbox-as-Tasks-views, and the chat agent rail + task cards. */
  enableCombinedInboxTasks: boolean;
  /** The artifact presentation from the artifact directions lab (MVP V1) on the Artifacts page, the panel's Artifacts tab and the task thread. */
  enableArtifactsV1: boolean;
  enableConferenceRoomChat: boolean;
  enableClassicTaskInterface: boolean;
  /** Require Cmd/Ctrl+Enter to submit task replies and new tasks. */
  enableLegacyComposerSubmit: boolean;
  enableIssuePlanDecompositions: boolean;
  enableExperimentalFileViewer: boolean;
  enableExternalObjects: boolean;
  enableSmokeLab: boolean;
  enableBuiltInAgents: boolean;
  enableBetaSkills: boolean;
  enableSummaries: boolean;
  enableStatusCards: boolean;
  /** Areas of responsibility: per-user areas with the projects, tasks and routines under them. */
  enableResponsibilities: boolean;
  /** Structured company Record Databases, views, bidirectional relations, and row-backed documents. */
  enableRecords: boolean;
  enableDecisions: boolean;
  /** Show company connection settings and allow contextual fast-response acknowledgements. */
  enableFastResponses: boolean;
  /** Personalized /decisions prioritization using a daily learned textual profile and the Decision Model. */
  enableDecisionPrioritization: boolean;
  enableGoalsSidebarLink: boolean;
  enableServerInfoDebugView: boolean;
  /** Shows internal Paperclip maintainer tools and observability links. */
  enablePaperclipDeveloperMode: boolean;
  /**
   * Instructs agents to write user-interaction content (confirmations,
   * questions, suggested tasks, checkbox prompts) in ASD-STE100 Simplified
   * Technical English with brief decision context. Prompt-side only; no
   * behavior change outside interaction wording.
   */
  enableSimplifiedEnglishInteractions: boolean;
  /**
   * When the user's first onboarding request is a single task, the chief of
   * staff proposes with a short plan document and a checkbox card instead of a
   * one-card confirmation. Read once, when the onboarding first task is created;
   * flipping it later does not change an existing first task.
   */
  enableFirstTaskPlanProposal: boolean;
  /**
   * Experimental Paperclip Cloud onboarding starter inference: provides a
   * Cloud-funded $1 OpenRouter allowance (defaulting to OpenCode / Luna) via
   * the tenant server proxy so the user's first agent works out of the box,
   * then prompts to connect their own subscription when exhausted.
   */
  enableCloudTrialInference: boolean;
  autoRestartDevServerWhenIdle: boolean;
  enableWorkspaceBranchReconcileForward: boolean;
  enableWorkspaceDirtyQuarantineRepair: boolean;
  /**
   * On cloud-managed instances, grant the stack owner instance-admin access
   * to their own dedicated instance. Elevation is computed per request at the
   * trusted-header auth boundary (owner stack role + this flag); no
   * `instance_user_roles` row is ever written. Inert on self-hosted
   * instances, which have no trusted cloud tenant path.
   */
  enableOwnerInstanceAdmin: boolean;
  /**
   * Kill switch for the sandbox duplex command-stream bridge. Default off. The
   * host reads this per run before it selects the callback bridge transport.
   * Off forces the file bridge for every run with no manifest change and no
   * redeploy.
   */
  enableSandboxDuplexBridge: boolean;
  /**
   * MCP Tasks: long provider tool calls become durable tasks that survive
   * timeouts, restarts, and deploys. Default off: the extension is not
   * declared, so behavior matches a client without it.
   */
  enableMcpTasks: boolean;
  /**
   * Let a signed-in user start Google Antigravity's native swarm with `/swarm`
   * at the start of a task comment. Local hosts with a Google sign-in only. Default off.
   */
  enableAntigravitySwarm: boolean;
  /**
   * @deprecated Compatibility-only. Provider WebSocket ingress now follows
   * enableNativeRunner and this value has no runtime effect.
   */
  enableRunnerPreviewIngress: boolean;
  /**
   * Worktree preview instances (`PAPERCLIP_IN_WORKTREE=true`) suppress the
   * heartbeat run engine by default so previews never self-execute tasks. When
   * this is enabled the worktree-instance scheduling suppression is lifted so
   * runs actually execute inside the preview. Ignored outside a worktree.
   */
  enableWorktreeRunExecution: boolean;
  /**
   * Allow agents to attach sandboxed interactive HTML/JS review and decision
   * surfaces (`request_decision_view`) to task decisions. Agents only receive
   * the decision view tool when enabled.
   */
  enableInteractiveDecisionViews: boolean;
  /**
   * Expose the sandboxed `run_paperclip_script` tool (Code Mode) to Paperclip
   * Runner agents so they can compose multiple Paperclip and connector tool
   * calls, filter payloads, and reduce results in a single JavaScript step.
   */
  enableCodeMode: boolean;
  /**
   * Server-managed cutoff recorded when worktree run execution is enabled in
   * this instance. Client PATCH payloads must not control this value.
   */
  worktreeRunExecutionActivatedAt: string | null;
  /**
   * Server-managed instance id captured with the cutoff so copied settings rows
   * from another instance fail closed.
   */
  worktreeRunExecutionActivationInstanceId: string | null;
}

/**
 * Boolean feature-flag keys of the experimental settings — the only keys a
 * cloud managed-config overlay may target. Server-managed bookkeeping fields
 * (activation cutoffs, lookback hours) are excluded by construction.
 */
export type ManagedExperimentalFeatureKey = {
  [K in keyof InstanceExperimentalSettings]-?: InstanceExperimentalSettings[K] extends boolean
    ? K
    : never;
}[keyof InstanceExperimentalSettings];

export const PAPERCLIP_CLOUD_MANAGED_BY = "paperclip-cloud" as const;

/** Per-key metadata attached to settings responses for cloud-overlaid keys. */
export interface ManagedSettingMetadata {
  managed: true;
  managedBy: typeof PAPERCLIP_CLOUD_MANAGED_BY;
}

/**
 * Experimental settings as returned by the settings API. On cloud-managed
 * instances (`PAPERCLIP_MANAGED_CONFIG` present) `managedKeys` lists every key
 * whose value is overlaid by the harness; self-hosted responses omit it.
 */
export interface InstanceExperimentalSettingsWithManaged extends InstanceExperimentalSettings {
  managedKeys?: Partial<Record<ManagedExperimentalFeatureKey, ManagedSettingMetadata>>;
}

export interface InstanceSettings {
  id: string;
  defaultEnvironmentId: string | null;
  general: InstanceGeneralSettings;
  experimental: InstanceExperimentalSettingsWithManaged;
  createdAt: Date;
  updatedAt: Date;
}

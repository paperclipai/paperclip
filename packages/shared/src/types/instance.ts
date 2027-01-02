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
  /** @deprecated Compatibility key only. Environments are always enabled. */
  enableEnvironments: boolean;
  /** @deprecated Compatibility key only. Paperclip Runner is always enabled. */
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
  /** @deprecated Compatibility key only. Streamlined UI is always enabled. */
  enableStreamlinedUi: boolean;
  /** @deprecated Compatibility key only. Apps is always enabled. */
  enableApps: boolean;
  /** Exposes chat connector setup and Board surfaces; existing delivery continues when hidden. */
  enableChatConnectors: boolean;
  /** Exposes Microsoft Teams Bot setup and Board surfaces independently of other chat connectors; existing delivery continues when hidden. */
  enableMicrosoftTeamsBot: boolean;
  /** Exposes Telegram Bot setup and Board surfaces independently of other chat connectors; existing delivery continues when hidden. */
  enableTelegramBot: boolean;
  /** @deprecated Compatibility key only. Assistant connections (MCP) are always enabled. */
  enablePublicMcp: boolean;
  /** Enable the standalone Dot choice and dedicated agent MCP connection independently of the general Runner rollout. */
  enableOpenAiDot: boolean;
  /** Allow Grok Bot agents on this instance. Requires Paperclip Runner. */
  enableGrokBot: boolean;
  enableClaudeDuet: boolean;
  enableMuse: boolean;
  /** @deprecated Compatibility key only. MCP aggregators are always enabled. */
  enableMcpAggregators: boolean;
  enablePaperclipNotebook: boolean;
  /** Show and allow the built-in Google Workspace connector while its Google verification is pending. */
  enableGoogleWorkspaceConnector: boolean;
  /** Show and allow the self-managed Google Workspace Paperclip Closed Beta connector. */
  enableGoogleWorkspaceSelfManagedConnector: boolean;
  /** Show and allow the AWS connector (minted per-connection AWS credentials). */
  enableAwsConnector: boolean;
  /** Show and allow Microsoft Foundry project connections, hired custom Foundry agents, and Azure Foundry Hosted Agents / BYO AKS environments. */
  enableAzureFoundry: boolean;
  /** Show and allow AWS Bedrock & AgentCore connections, hired custom AgentCore runtimes, and AWS AgentCore Runtime / BYO EKS + EFS environments. */
  enableAwsAgentcore: boolean;
  /** Route company object storage and run logs to a company-configured BYO S3 or Azure Blob backend. */
  enableByocStorage: boolean;
  enableAgentChat: boolean;
  /** Reorganized left nav, Inbox-as-Tasks-views, and the chat agent rail + task cards. */
  enableCombinedInboxTasks: boolean;
  /** The artifact presentation from the artifact directions lab (MVP V1) on the Artifacts page, the panel's Artifacts tab and the task thread. */
  enableArtifactsV1: boolean;
  /** @deprecated Compatibility key only. Classic Task Interface has been removed. */
  enableClassicTaskInterface: boolean;
  /** Instance default for people who have not set their personal send shortcut (WorkspacePreference.submitWithModEnter). */
  enableLegacyComposerSubmit: boolean;
  enableIssuePlanDecompositions: boolean;
  enableExperimentalFileViewer: boolean;
  /** @deprecated Compatibility key only. External objects are always enabled. */
  enableExternalObjects: boolean;
  enableBuiltInAgents: boolean;
  enableBetaSkills: boolean;
  /** @deprecated Compatibility key only. Status Cards have been removed. */
  enableStatusCards: boolean;
  /** Areas of responsibility: per-user areas with the projects, tasks and routines under them. */
  enableResponsibilities: boolean;
  /** @deprecated Compatibility key only. Record Databases are always enabled. */
  enableRecords: boolean;
  enableThreeColumnDecisionInbox: boolean;
  /** Browse and install ready-made routine templates in the Routines Directory and let agents recommend them inline. */
  enableInstallableRoutines: boolean;
  /** @deprecated Compatibility key only. Fast responses are always enabled. */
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
   * Experimental starter inference: provides a hosted starter allowance
   * supplied by an authorized `ai.trial.provide` plugin via the tenant server
   * proxy so the user's first agent works out of the box, then prompts to
   * connect their own model provider when exhausted.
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
   * @deprecated Compatibility-only. Provider WebSocket ingress is always
   * enabled with Paperclip Runner and this value has no runtime effect.
   */
  enableRunnerPreviewIngress: boolean;
  /**
   * Worktree preview instances (`PAPERCLIP_IN_WORKTREE=true`) suppress the
   * heartbeat run engine by default so previews never self-execute tasks. When
   * this is enabled the worktree-instance scheduling suppression is lifted so
   * runs actually execute inside the preview. Ignored outside a worktree.
   */
  enableWorktreeRunExecution: boolean;
  /** @deprecated Compatibility key only. Interactive decision views are always enabled. */
  enableInteractiveDecisionViews: boolean;
  /**
   * Expose the sandboxed `run_paperclip_script` tool (Code Mode) to Paperclip
   * Runner agents so they can compose multiple Paperclip and connector tool
   * calls, filter payloads, and reduce results in a single JavaScript step.
   */
  enableCodeMode: boolean;
  /**
   * Render tasks opened in the right side panel using the full task view
   * (header, conversation thread, bottom-aligned composer) with a top Open task
   * link and breadcrumb drill-down for nested side-panel views.
   */
  enableDottasRightTask: boolean;
  /**
   * Show the experimental Teams management UI (/company/settings/teams) and
   * unified Person, Agent, or Team sharing controls across private resources.
   * Core Teams APIs and security boundary enforcement remain active when hidden.
   */
  enableTeams: boolean;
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
  canUseThreeColumnDecisionInbox?: true;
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

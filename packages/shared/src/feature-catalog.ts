import { z } from "zod";
import { instanceExperimentalSettingsSchema } from "./validators/instance.js";

/**
 * Feature catalog for cloud-managed instances.
 *
 * The instance-settings zod schema is the feature manifest; this module adds
 * only metadata about the flags the schema already declares. Keys are derived
 * from the schema type, so adding, removing, or renaming a boolean flag in
 * `instanceExperimentalSettingsSchema` without updating the metadata map is a
 * compile error (and vice versa).
 *
 * Tiers:
 * - `preference`: tenant-controllable taste setting; the cloud harness does
 *   not manage it.
 * - `managed`: the cloud harness may set this per fleet/stack via
 *   `PAPERCLIP_MANAGED_CONFIG`.
 * - `floor`: pinned by code on managed instances; no flag value may widen it.
 */
export const FEATURE_TIERS = ["preference", "managed", "floor"] as const;

export type FeatureTier = (typeof FEATURE_TIERS)[number];

type ExperimentalSettings = z.infer<typeof instanceExperimentalSettingsSchema>;

/**
 * The boolean flag keys of the experimental settings schema. Non-flag keys
 * (activation timestamps, numeric tuning values) are excluded.
 */
export type InstanceFeatureKey = {
  [K in keyof ExperimentalSettings]: ExperimentalSettings[K] extends boolean ? K : never;
}[keyof ExperimentalSettings];

export interface FeatureCatalogEntry {
  title: string;
  description: string;
  tier: FeatureTier;
  /** Desired default on cloud-managed instances. */
  cloudDefault: boolean;
  /** Must match the schema default; enforced by test. */
  selfHostedDefault: boolean;
}

export const INSTANCE_FEATURE_CATALOG: Record<InstanceFeatureKey, FeatureCatalogEntry> = {
  enableEnvironments: {
    title: "Environments (Deprecated)",
    description:
      "Compatibility-only key retained for older stored settings and managed configs. Environments are always enabled.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableAiConnectionRouters: {
    title: "AI connection routers",
    description: "Allow experimental plugin connections to choose task-pinned accounts and harnesses.",
    tier: "managed", cloudDefault: false, selfHostedDefault: false,
  },
  enableNativeRunner: {
    title: "Paperclip Runner (Deprecated)",
    description:
      "Compatibility-only key retained for older stored settings and managed configs. Paperclip Runner is always enabled.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableManagedSandboxOnly: {
    title: "Managed Environment Only",
    description:
      "Hide the local environment and run all agents in the platform-managed environment.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableIsolatedWorkspaces: {
    title: "Isolated Workspaces",
    description:
      "Show execution workspace controls in project configuration and allow isolated workspace behavior for task runs.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  remoteWorkspaceStorageEnabled: {
    title: "Remote workspace storage",
    description: "Keep eligible new native sandbox workspaces remote when durable storage is configured, and save verified snapshots in object storage.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableIsolatedWorkspacesByDefault: {
    title: "Isolated Workspaces By Default",
    description:
      "Treat a project that has no execution workspace policy of its own as if it selected isolated workspaces, so its tasks get a per-task worktree instead of sharing the project checkout. Requires Isolated Workspaces. A project that carries its own policy keeps it.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableStreamlinedLeftNavigation: {
    title: "Streamlined Left Navigation",
    description: "Use the streamlined main sidebar navigation layout.",
    tier: "preference",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableStreamlinedUi: {
    title: "Streamlined UI (compatibility)",
    description:
      "Deprecated compatibility key. Streamlined UI is always enabled; stored and managed values are ignored.",
    tier: "preference",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableApps: {
    title: "Apps (compatibility)",
    description:
      "Deprecated compatibility key. Apps is always enabled; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enablePublicMcp: {
    title: "Assistant connections (compatibility)",
    description:
      "Deprecated compatibility key. Assistant connections (MCP) are always enabled; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableOpenAiDot: {
    title: "OpenAI Dot",
    description: "Add OpenAI Dot as a standalone agent choice with its own experimental opt-in. Requires an authenticated instance with a public HTTPS URL.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableClaudeDuet: {
    title: "Claude Duet",
    description: "Connect an existing Claude Duet to a named Paperclip agent. Requires an authenticated public HTTPS instance. Claude manages the model and does not report spending.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableGrokBot: {
    title: "Grok Bot",
    description: "Connect an existing Grok Bot as a Paperclip agent. Requires Paperclip Runner and an authenticated public HTTPS instance. Provider spending is not reported.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableMuse: {
    title: "Muse — Personal agent",
    description: "Connect your personal Meta Muse through its managed background receiver and the external Paperclip Runner. Experimental; requires authenticated public HTTPS and Paperclip Runner.",
    tier: "managed", cloudDefault: false, selfHostedDefault: false,
  },
  enableChatConnectors: {
    title: "Chat connectors",
    description:
      "Show experimental chat connector setup and task conversation controls. Existing connections keep running when hidden; AgentMail, GitHub review bots, Speko voice, and tool connectors are unaffected.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: false,
  },
  enableMicrosoftTeamsBot: {
    title: "Microsoft Teams Bot",
    description:
      "Show Microsoft Teams Bot setup and task conversation controls. Existing connections keep running when hidden; aggregator Microsoft Teams tool connections are unaffected.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableTelegramBot: {
    title: "Telegram Bot",
    description:
      "Show Telegram Bot setup and task conversation controls independently of other experimental chat connectors. Existing connections keep running when hidden.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enablePaperclipNotebook: {
    title: "Paperclip Notebook",
    description: "Allow Paperclip Notebook connections and publishing through an explicitly enabled instance rollout.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableGoogleWorkspaceConnector: {
    title: "Google Workspace connector (Paperclip)",
    description: "Show and allow the built-in Google Workspace connector while its Google app verification is pending. When off, Google apps are offered through Composio and Arcade instead.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableGoogleWorkspaceSelfManagedConnector: {
    title: "Google Workspace Paperclip Closed Beta",
    description: "Show and allow the self-managed Google Workspace Closed Beta connector using your own Google OAuth client while Paperclip's official Google connector is in review.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableAwsConnector: {
    title: "AWS connector (compatibility)",
    description: "Deprecated compatibility key. The AWS connector is always available; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableAzureFoundry: {
    title: "Azure Foundry",
    description:
      "Show Microsoft Foundry project connections in Onboarding and Connectors, allow hiring custom Foundry agents, and enable Azure Foundry Hosted Agents and BYO AKS sandbox environments.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableAwsAgentcore: {
    title: "AWS Bedrock & AgentCore",
    description:
      "Show AWS Bedrock & AgentCore connections (Workload Identity OIDC or IAM keys) in Onboarding and Connectors, allow hiring custom AgentCore runtimes, and enable AWS AgentCore Runtime and BYO EKS + EFS environments.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableByocStorage: {
    title: "Company BYO Object Storage",
    description:
      "Route company attachments, artifacts, skill packages, runner checkpoints, workspace snapshots, and run logs to a company-configured AWS S3 / S3-compatible bucket or Azure Blob container.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableMcpAggregators: {
    title: "MCP aggregators (compatibility)",
    description: "Deprecated compatibility key. MCP aggregators are always enabled; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableAgentChat: {
    title: "Agent Chat (compatibility)",
    description: "Deprecated compatibility key. Agent Chat is always enabled; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableCombinedInboxTasks: {
    title: "Combined Inbox + Task List",
    description:
      "Enabled by default: Inbox is a set of views inside Tasks, one Tasks row in the nav carries the unread badge, and a Views menu reaches every inbox and task view. Set to false to restore the legacy separate Inbox.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableArtifactsV1: {
    title: "Artifacts V1",
    description:
      "The artifact presentation from the artifact directions lab: paper stacks and tiles on the Artifacts page, compact rows in the panel's Artifacts tab, and grouped rows in the task thread.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableClassicTaskInterface: {
    title: "Classic Task Interface (compatibility)",
    description:
      "Deprecated compatibility key. Classic Task Interface has been removed; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableLegacyComposerSubmit: {
    title: "Command/Ctrl+Enter to Submit",
    description:
      "Default send shortcut for people who have not chosen their own in Settings → Profile. When on, Command/Ctrl+Enter sends and Enter adds a new line.",
    tier: "preference",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableIssuePlanDecompositions: {
    title: "Task Plan Decomposition",
    description: "Show accepted-plan decomposition history on task detail pages.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableExperimentalFileViewer: {
    title: "Experimental File Viewer",
    description:
      "Show task detail controls for browsing and previewing workspace files relative to a task.",
    tier: "preference",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableStatusCards: {
    title: "Status Cards (compatibility)",
    description:
      "Deprecated compatibility key. Status Cards have been removed; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableResponsibilities: {
    title: "Areas & Responsibilities dashboard",
    description:
      "Replace the classic dashboard with the experimental one built on areas and responsibilities, and enable its API: per-person areas with the projects, tasks and routines under them, rolled-up health, agent proposals and delegation.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableRecords: {
    title: "Record Databases (compatibility)",
    description:
      "Deprecated compatibility key. Record Databases are always enabled; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableInstallableRoutines: {
    title: "Installable routines",
    description:
      "Browse and install ready-made routine templates in the Routines Directory, and let agents search and recommend routine templates as inline cards in tasks and chats.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableExternalObjects: {
    title: "External Objects (compatibility)",
    description:
      "Deprecated compatibility key. External Objects are always enabled; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableBuiltInAgents: {
    title: "Built-in Agents",
    description:
      "Show Paperclip-managed built-in agent surfaces, including roster badges, the Built-in agents tab, and setup controls.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableBetaSkills: {
    title: "Beta skills",
    description: "Allow agents to pin beta releases of the Paperclip core skill.",
    tier: "preference",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableThreeColumnDecisionInbox: {
    title: "3-column decision inbox",
    description: "Show navigation, the decision list and the selected card side by side. On smaller screens, open one decision at a time.",
    tier: "preference",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableInteractiveDecisionViews: {
    title: "Interactive Decision Views (compatibility)",
    description:
      "Deprecated compatibility key. Interactive Decision Views are always enabled; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableFastResponses: {
    title: "Fast responses (compatibility)",
    description:
      "Deprecated compatibility key. Fast responses are always enabled; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableDecisionPrioritization: {
    title: "Personalized Decisions Prioritization",
    description:
      "Prioritize /decisions for each user using a daily learned preference profile and the company Decision Model. Requires a Decision Model in Settings → Connections.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableGoalsSidebarLink: {
    title: "Goals Sidebar Link",
    description: "Restore the Goals item in the main sidebar while the goals surface is being evaluated.",
    tier: "preference",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableSimplifiedEnglishInteractions: {
    title: "Simplified English Interactions",
    description:
      "Instruct agents to write user interactions (confirmations, questions, suggested tasks) in ASD-STE100 Simplified Technical English with brief decision context.",
    tier: "preference",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableServerInfoDebugView: {
    title: "Server Info Debug View",
    description:
      "Show a Server section in the account drawer with the current server restart time and running commit.",
    tier: "preference",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enablePaperclipDeveloperMode: {
    title: "Paperclip Developer Mode",
    description:
      "Show internal Paperclip maintainer tools and observability links on run pages.",
    tier: "preference",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  autoRestartDevServerWhenIdle: {
    title: "Auto-Restart Dev Server When Idle",
    description:
      "In local development, wait for queued and running agent runs to finish, then restart the server automatically when backend changes make the current boot stale.",
    tier: "preference",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableWorkspaceBranchReconcileForward: {
    title: "Workspace Branch Reconcile Forward",
    description:
      "Let execution workspaces reconcile a diverged recorded branch forward instead of failing branch containment.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableWorkspaceDirtyQuarantineRepair: {
    title: "Workspace Dirty Quarantine Repair",
    description:
      "Let workspace runtime recovery quarantine and repair dirty execution workspaces before runs.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableOwnerInstanceAdmin: {
    title: "Owner Instance Admin",
    description:
      "On cloud-managed instances, grant the stack owner instance-admin access to their own dedicated instance. Elevation is computed at the trusted-header auth boundary; no instance admin role rows are created. Inert on self-hosted instances.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: false,
  },
  enableMcpTasks: {
    title: "Durable app actions (MCP Tasks)",
    description:
      "Let connected apps run long actions, such as CI runs or deploys, as tasks that Paperclip keeps track of across timeouts, restarts, and deploys, so the work is never started twice.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableAntigravitySwarm: {
    title: "Google Antigravity swarm",
    description:
      "Let you start Google Antigravity's native swarm by starting a comment on a task with /swarm. Helper actions are approved automatically by Antigravity's auto mode. Paperclip does not sandbox the helpers: their shell commands can write outside the task folder, for example in temp directories. Local computers with a Google sign-in only.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableSandboxDuplexBridge: {
    title: "Sandbox Duplex Bridge",
    description:
      "Let a run open the sandbox duplex command-stream bridge when the provider grants the capability. The host reads this per run before it selects the transport. Off keeps the file bridge for every run.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableCreateLatchOwnership: {
    title: "Creator-latch ownership",
    description:
      "An agent run that creates a task holds the checkout lock from creation; the run's wake claim adopts the latch instead of failing with a checkout conflict. Stale-latch recovery still runs when the creating run is gone.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableRunnerPreviewIngress: {
    title: "Runner Preview Ingress (Deprecated)",
    description:
      "Compatibility-only key retained for older managed configs. Runner ingress is always enabled with Paperclip Runner.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableWorktreeRunExecution: {
    title: "Worktree Run Execution",
    description:
      "Let the scheduler execute runs inside an isolated git-worktree preview instance for tasks created after activation.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableCloudTrialInference: {
    title: "Cloud starter inference",
    description:
      "Lets new workspaces start their first agent right away via an authorized starter-inference plugin before asking the user to connect a model provider.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableCodeMode: {
    title: "Code Mode",
    description:
      "Expose the sandboxed run_paperclip_script tool to Paperclip Runner agents so they can compose multiple Paperclip and connector tool calls, filter payloads, and reduce results in a single JavaScript step.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
  enableDottasRightTask: {
    title: "Dotta's Right Task (compatibility)",
    description:
      "Deprecated compatibility key. The right side panel always shows tasks in the full task view; stored and managed values are ignored.",
    tier: "managed",
    cloudDefault: true,
    selfHostedDefault: true,
  },
  enableTeams: {
    title: "Teams",
    description:
      "Show the Teams settings page and allow selecting teams alongside people and agents when sharing private record databases, projects, and tasks.",
    tier: "managed",
    cloudDefault: false,
    selfHostedDefault: false,
  },
};

export const INSTANCE_FEATURE_KEYS = Object.keys(INSTANCE_FEATURE_CATALOG).sort() as InstanceFeatureKey[];

/**
 * Shape of the `feature-catalog.json` release artifact the cloud harness
 * imports per app release and validates feature writes against.
 */
export const featureCatalogArtifactSchema = z
  .object({
    catalogVersion: z.string().min(1),
    features: z.record(
      z.string().min(1),
      z.object({ tier: z.enum(FEATURE_TIERS) }).strict(),
    ),
  })
  .strict();

export type FeatureCatalogArtifact = z.infer<typeof featureCatalogArtifactSchema>;

export function buildFeatureCatalogArtifact(catalogVersion: string): FeatureCatalogArtifact {
  if (catalogVersion.trim().length === 0) {
    throw new Error("catalogVersion must be a non-empty string");
  }
  const features: FeatureCatalogArtifact["features"] = {};
  for (const key of INSTANCE_FEATURE_KEYS) {
    features[key] = { tier: INSTANCE_FEATURE_CATALOG[key].tier };
  }
  return { catalogVersion, features };
}

/** Deterministic serialization (sorted keys, trailing newline) for the artifact file. */
export function renderFeatureCatalogArtifact(catalogVersion: string): string {
  return `${JSON.stringify(buildFeatureCatalogArtifact(catalogVersion), null, 2)}\n`;
}

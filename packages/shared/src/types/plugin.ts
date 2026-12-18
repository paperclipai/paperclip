import type {
  PluginStatus,
  PluginCategory,
  PluginCapability,
  PluginUiSlotType,
  PluginUiSlotEntityType,
  PluginStateScopeKind,
  PluginLauncherPlacementZone,
  PluginLauncherAction,
  PluginLauncherBounds,
  PluginLauncherRenderEnvironment,
  PluginApiRouteAuthMode,
  PluginApiRouteCheckoutPolicy,
  PluginApiRouteMethod,
  PluginDatabaseCoreReadTable,
  PluginDatabaseMigrationStatus,
  PluginDatabaseNamespaceMode,
  PluginDatabaseNamespaceStatus,
  AgentAdapterType,
  AgentRole,
  AgentStatus,
  IssuePriority,
  ProjectStatus,
  RoutineCatchUpPolicy,
  RoutineActivityGatePolicy,
  RoutineActivityGateScope,
  RoutineConcurrencyPolicy,
  RoutineStatus,
  IssueSurfaceVisibility,
} from "../constants.js";
import type { Agent } from "./agent.js";
import type { CompanySkill } from "./company-skill.js";
import type { Project } from "./project.js";
import type { Routine, RoutineTrigger, RoutineVariable } from "./routine.js";

// ---------------------------------------------------------------------------
// JSON Schema placeholder – plugins declare config schemas as JSON Schema
// ---------------------------------------------------------------------------

/**
 * A JSON Schema object used for plugin config schemas and tool parameter schemas.
 * Plugins provide these as plain JSON Schema compatible objects.
 *
 * The Paperclip extension keywords below are recognised by the Paperclip UI
 * but are otherwise ignored by standard JSON Schema validators.
 */
export type JsonSchema = {
  /**
   * When true, the Paperclip config UI hides this property behind an
   * "Advanced options" disclosure. Defaults to false (always visible).
   */
  "x-paperclip-advanced"?: boolean;
  /**
   * Optional sub-section heading used to group advanced properties inside
   * the disclosure (e.g. "SSH access", "VM resources"). Ignored when
   * `x-paperclip-advanced` is not true.
   */
  "x-paperclip-group"?: string;
  /**
   * Object: ordered sections, `[{ id, title, description?, collapsed? }]`.
   * A property joins one with `x-paperclip-section`; a `collapsed` section
   * starts closed (a validation error inside opens it).
   */
  "x-paperclip-sections"?: Array<{ id: string; title: string; description?: string; collapsed?: boolean }>;
  /** The `x-paperclip-sections` id this property renders under. */
  "x-paperclip-section"?: string;
  /**
   * Render the property only when the condition(s) hold:
   * `{ field, equals? | notEquals? | in? | notEmpty? | empty? }` or an array
   * (all must hold). A `field` starting with "/" reads the root config
   * ("/project/number"); otherwise the object holding the property. Hidden
   * values are kept and not validated by the form.
   */
  "x-paperclip-show-when"?: JsonSchemaShowWhen | JsonSchemaShowWhen[];
  /** Never render the property; its saved value is kept. */
  "x-paperclip-hidden"?: boolean;
  /**
   * A legacy property: never rendered, its saved value kept. With
   * `{ replacedBy: "<sibling key>" }` the form copies the value into that
   * sibling on load when the sibling is empty.
   */
  "x-paperclip-deprecated"?: boolean | { replacedBy?: string };
  /**
   * A searchable picker that shows names and stores the ID:
   * "agent-picker" (same as `format: "agent-ref"`), "project-picker",
   * "goal-picker", or "connection-picker".
   */
  "x-paperclip-widget"?: "agent-picker" | "project-picker" | "goal-picker" | "connection-picker";
  /**
   * Array of objects: the header of each item, with `{path|filter}`
   * placeholders read from the item, e.g. "{kind} = {match} → {agentId|agent}".
   * Filters: count, join[:sep], or:<fallback>, agent, project, goal, connection.
   */
  "x-paperclip-item-title"?: string;
  /** Object: "row" lays its fields out on one line, descriptions as tooltips. */
  "x-paperclip-layout"?: "row";
  /** Object: render its properties in place, without the collapsible box. */
  "x-paperclip-flat"?: boolean;
  /**
   * String: suggested values. A list, or `{ values?, fromFields?, byField?,
   * cases? }` where `cases[<value of byField>]` adds more values and
   * `fromFields` reads other fields (strings or lists).
   */
  "x-paperclip-suggestions"?: unknown[] | JsonSchemaSuggestions;
  /**
   * Root object: summary shown above the form, one segment per entry
   * (`string` or `{ text, when? }`); a segment whose placeholder is empty is left out.
   */
  "x-paperclip-summary"?: Array<string | { text: string; when?: JsonSchemaShowWhen | JsonSchemaShowWhen[] }>;
  /** Secret-ref: secrets whose name or key contains this text are listed first. */
  "x-paperclip-secret-match"?: string;
  [key: string]: unknown;
};

export interface JsonSchemaShowWhen {
  field: string;
  equals?: unknown;
  notEquals?: unknown;
  in?: unknown[];
  notEmpty?: boolean;
  empty?: boolean;
}

export interface JsonSchemaSuggestionSource {
  values?: unknown[];
  fromFields?: string[];
}

export interface JsonSchemaSuggestions extends JsonSchemaSuggestionSource {
  byField?: string;
  cases?: Record<string, JsonSchemaSuggestionSource>;
}

export type {
  PluginDatabaseCoreReadTable,
  PluginDatabaseMigrationStatus,
  PluginDatabaseNamespaceMode,
  PluginDatabaseNamespaceStatus,
} from "../constants.js";

// ---------------------------------------------------------------------------
// Manifest sub-types — nested declarations within PaperclipPluginManifestV1
// ---------------------------------------------------------------------------

/**
 * Declares a scheduled job a plugin can run.
 *
 * @see PLUGIN_SPEC.md §17 — Scheduled Jobs
 */
export interface PluginJobDeclaration {
  /** Stable identifier for this job, unique within the plugin. */
  jobKey: string;
  /** Human-readable name shown in the operator UI. */
  displayName: string;
  /** Optional description of what the job does. */
  description?: string;
  /** Cron expression for the schedule (e.g. "star/15 star star star star" or "0 * * * *"). */
  schedule?: string;
}

/**
 * Declares a webhook endpoint the plugin can receive.
 * Route: `POST /api/plugins/:pluginId/webhooks/:endpointKey`
 *
 * @see PLUGIN_SPEC.md §18 — Webhooks
 */
export interface PluginWebhookDeclaration {
  /** Stable identifier for this endpoint, unique within the plugin. */
  endpointKey: string;
  /** Human-readable name shown in the operator UI. */
  displayName: string;
  /** Optional description of what this webhook handles. */
  description?: string;
}

/**
 * Declares an agent tool contributed by the plugin. Tools are namespaced
 * by plugin ID at runtime (e.g. `linear:search-issues`).
 *
 * Requires the `agent.tools.register` capability.
 *
 * @see PLUGIN_SPEC.md §11 — Agent Tools
 */
export interface PluginToolDeclaration {
  /** Tool name, unique within the plugin. Namespaced by plugin ID at runtime. */
  name: string;
  /** Human-readable name shown to agents and in the UI. */
  displayName: string;
  /** Description provided to the agent so it knows when to use this tool. */
  description: string;
  /** JSON Schema describing the tool's input parameters. */
  parametersSchema: JsonSchema;
}

/**
 * Declares an environment runtime driver contributed by the plugin.
 *
 * Requires the `environment.drivers.register` capability.
 */
export interface PluginEnvironmentTemplateConfigBinding {
  /** Top-level provider config field that should receive the captured template ref. */
  field: string;
  /** Top-level provider config fields to remove when the captured template ref is applied. */
  unsetFields?: string[];
}

/**
 * Optional capability declaration for a sandbox provider driver.
 *
 * Each flag states that the provider intends to support one behavior. The
 * declaration is a request, not a grant: the host resolves the effective
 * capability as the intersection of the declaration, the live worker's verified
 * methods, and any narrowing from the provider config or lease. A declared flag
 * never grants a capability the live worker did not verify. Every flag is
 * optional; an absent flag defers to the verified discovery baseline.
 */
export interface SandboxProviderCapabilities {
  /** Provider can retain and resume a provider lease across runs. */
  reusableLeases?: boolean;
  /** Provider can transfer files into the sandbox through a native inbound hook. */
  nativeSyncIn?: boolean;
  /** Provider can transfer files out of the sandbox through a native outbound hook. */
  nativeSyncOut?: boolean;
  /** Provider can keep a persistent process session open across commands. */
  persistentProcessSessions?: boolean;
  /** Provider can run a control command that does not wait for the main command. */
  independentControlCommands?: boolean;
  /**
   * Provider streams incremental stdout and stderr from a persistent session
   * while the command runs. This is an opt-in behavioral guarantee, not a worker
   * method property: a generic one-shot provider can keep persistent sessions and
   * run independent control commands yet never emit incremental session output.
   * An omitted key denies the capability. Only a provider that declares this key
   * `true` selects the session-output streaming path; every other provider keeps
   * the output-file poll path.
   */
  incrementalSessionOutput?: boolean;
  /**
   * Provider can run file transfers into and out of the sandbox in parallel, in
   * both directions. This is an opt-in behavioral guarantee. An omitted key
   * denies the capability, so the host keeps the serial transfer path. The host
   * resolves the capability `true` only when the provider declares this key
   * `true` and the live worker verifies both sync verbs (`environmentSyncIn` and
   * `environmentSyncOut`). A provider that verifies only one verb resolves
   * `false`.
   */
  concurrentSyncOperations?: boolean;
  /**
   * Provider opens one persistent, bidirectional duplex channel that carries the
   * command stream, in place of the file transport of the callback bridge. This
   * is an opt-in behavioral guarantee, not a worker-method property: a provider
   * that keeps persistent sessions and runs independent control commands still
   * does not carry a framed duplex stream unless it declares this key. An omitted
   * key denies the capability, so the provider keeps the file bridge. Only a
   * provider that declares this key `true` and whose worker verifies the duplex
   * open method selects the duplex channel path.
   *
   * HTTP/2 is the preferred transport. `queue_v1` is the soft-deprecated fallback.
   */
  duplexCommandStream?: boolean;
  /** Provider can expose runnerd through a private authenticated WebSocket ingress. */
  runnerWebSocketIngress?: boolean;
}

export interface PluginEnvironmentDriverDeclaration {
  /** Plugin-managed skill keys automatically included when this environment is selected. */
  skillKeys?: string[];
  /** Leases require a saved agent and its lifecycle preparation, including during setup. */
  requiresAgent?: boolean;
  /** Provides Runner execution, resource preparation, and PRP connections via environmentTask. */
  supportsTasks?: boolean;
  defaultMaxConcurrentRuns?: number;
  supportedAdapters?: string[];
  freshWorkspaceVersion?: 1;
  creationOperationVersion?: 1;
  /** Codex task retention and authorized run attachment, version 1. */
  warmTaskVersion?: 1;
  /**
   * Harnesses (the `supportedAdapters` names) this driver has proven it keeps
   * warm, in addition to Claude and Codex. Core runs any other harness one turn
   * at a time on a Runner task driver.
   */
  warmAdapters?: string[];
  sessionHandoffVersion?: 1;
  protectedEnvironmentKeys?: string[];
  /** Stable driver key, unique within the plugin. Namespaced by plugin ID at runtime. */
  driverKey: string;
  /**
   * Driver classification.
   *
   * `environment_driver` is used by core `driver: "plugin"` environments.
   * `sandbox_provider` is used by core `driver: "sandbox"` environments whose
   * provider key is implemented by a plugin.
   */
  kind?: "environment_driver" | "sandbox_provider";
  /** Human-readable name shown in environment configuration UI. */
  displayName: string;
  /** Optional description for operator-facing docs or UI affordances. */
  description?: string;
  /**
   * Default provider budget for a fresh lease acquisition, in milliseconds.
   * The host adds RPC overhead. A valid explicit config.timeoutMs overrides
   * this default; bridgeRequestTimeoutMs can extend the resulting budget.
   * Omit to retain the worker's normal RPC timeout. This is not lease lifetime.
   */
  defaultAcquireTimeoutMs?: number;
  /**
   * Sandbox providers must opt in before the host retains and resumes provider
   * leases across runs. Providers without this flag keep per-run acquire/release
   * behavior even if their config schema exposes a reuse-like setting.
   */
  supportsReusableLeases?: boolean;
  /**
   * Fine-grained sandbox capability declaration. Optional and partial. The host
   * resolves the effective capability as declaration ∩ verified ∩ narrowing;
   * see {@link SandboxProviderCapabilities}. When both `supportsReusableLeases`
   * and `sandboxCapabilities.reusableLeases` are present, the nested value wins.
   */
  sandboxCapabilities?: SandboxProviderCapabilities;
  /** Provider can keep a temporary setup sandbox alive for user-driven sandbox customization and capture. */
  supportsInteractiveSetup?: boolean;
  /** Connection types the setup sandbox can expose. Initially `ssh`; providers may add custom values. */
  interactiveSetupConnectionTypes?: string[];
  /** Provider can capture a reusable template from a live setup sandbox. */
  supportsTemplateCapture?: boolean;
  /** Kind of template reference returned by the provider's capture hook. */
  templateRefKind?: "snapshot" | "image" | "provider_template" | "unknown" | (string & {});
  /**
   * How Paperclip should apply a captured template ref back into this provider's
   * runtime config. Omit to use the standard key for `templateRefKind`.
   */
  templateConfigBinding?: PluginEnvironmentTemplateConfigBinding;
  /**
   * Config paths (dot notation) that scope where captured templates live for
   * this provider, such as an API endpoint. When one of these changes on a
   * saved environment, captured templates cannot be re-linked to the updated
   * config and a fresh capture is required.
   */
  templateIdentityPaths?: string[];
  /** Provider supports best-effort deletion/cleanup of captured templates. */
  supportsTemplateDelete?: boolean;
  /**
   * Provider can host an interactive login on a real pseudo-terminal. Only a
   * provider with this flag exposes the login pseudo-terminal methods. The login
   * server and the login UI both gate on this flag, so a provider without it
   * never starts a login.
   */
  supportsLoginPty?: boolean;
  /** Browser login can acquire a dedicated environment lease before any agent exists. */
  supportsAgentlessLogin?: boolean;
  /**
   * Deprecated alias for `supportsLoginPty`. It exists only so an external
   * plugin manifest that declares the old name still loads. The manifest
   * validator canonicalizes it onto `supportsLoginPty` and drops it. Do not read
   * this field; read `supportsLoginPty`.
   *
   * @deprecated Use `supportsLoginPty`.
   */
  supportsSetupTokenLogin?: boolean;
  /** JSON Schema describing the driver's provider-specific configuration. */
  configSchema: JsonSchema;
}

/**
 * Declares a normal Paperclip agent that a plugin can provision and later
 * resolve by stable key within each company.
 */
export interface PluginManagedAgentDeclaration {
  /** Stable identifier for this managed agent, unique within the plugin. */
  agentKey: string;
  /** Suggested visible agent name. */
  displayName: string;
  /** Optional suggested role. Defaults to `general`. */
  role?: AgentRole | string;
  /** Optional suggested title shown in agent surfaces. */
  title?: string | null;
  /** Optional icon for agent list/detail surfaces. */
  icon?: string | null;
  /** Suggested capability summary for the agent. */
  capabilities?: string | null;
  /** Suggested adapter type. Defaults to `process`. */
  adapterType?: AgentAdapterType | string;
  /**
   * Optional ordered list of compatible adapter types. When present, the host
   * prefers the most-used compatible adapter already configured in the company,
   * falling back to `adapterType`.
   */
  adapterPreference?: Array<AgentAdapterType | string>;
  /** Suggested adapter configuration. */
  adapterConfig?: Record<string, unknown>;
  /** Suggested Paperclip runtime configuration. */
  runtimeConfig?: Record<string, unknown>;
  /** Suggested permissions object. Normalized by the host on create/reset. */
  permissions?: Record<string, unknown>;
  /** Suggested starting status when no board approval is required. */
  status?: Extract<AgentStatus, "idle" | "paused">;
  /** Suggested monthly budget in cents. */
  budgetMonthlyCents?: number;
  /** Optional managed instructions content or pointer metadata for plugin UI. */
  instructions?: {
    entryFile?: string;
    content?: string;
    files?: Record<string, string>;
    assetPath?: string;
  };
}

/**
 * Declares a company-scoped local folder a trusted plugin wants the operator
 * to configure. The host treats this as a generic filesystem root: plugin
 * code may request required relative folders/files, then use SDK helpers for
 * path-safe reads and atomic writes under that root.
 */
export interface PluginLocalFolderDeclaration {
  /** Stable identifier for this folder, unique within the plugin. */
  folderKey: string;
  /** Human-readable name shown in plugin settings. */
  displayName: string;
  /** Optional operator-facing description. */
  description?: string;
  /** Access level requested by the plugin. Defaults to `readWrite`. */
  access?: "read" | "readWrite";
  /** Relative directories expected to exist under the configured root. */
  requiredDirectories?: string[];
  /** Relative files expected to exist under the configured root. */
  requiredFiles?: string[];
}

/**
 * Declares a normal Paperclip project that a plugin can provision and later
 * resolve by stable key within each company.
 */
export interface PluginManagedProjectDeclaration {
  /** Stable identifier for this managed project, unique within the plugin. */
  projectKey: string;
  /** Suggested visible project name. */
  displayName: string;
  /** Suggested project description. */
  description?: string | null;
  /** Suggested starting status. Defaults to `in_progress`. */
  status?: ProjectStatus;
  /** Suggested project color. Defaults to the normal project palette. */
  color?: string | null;
  /** Optional plugin-specific defaults retained for reset/reconcile UI. */
  settings?: Record<string, unknown>;
}

export interface PluginManagedSkillFileDeclaration {
  /** Relative path inside the skill folder, for example `references/guide.md`. */
  path: string;
  /** File contents written when the skill is installed or reset. */
  content: string;
}

/**
 * Declares a company skill that a plugin can install into each company's
 * skills library and later resolve by stable key.
 */
export interface PluginManagedSkillDeclaration {
  /** Stable identifier for this managed skill, unique within the plugin. */
  skillKey: string;
  /** Suggested visible skill name. */
  displayName: string;
  /** Suggested skill slug. Defaults to `skillKey`. */
  slug?: string;
  /** Suggested skill description. */
  description?: string | null;
  /** Full `SKILL.md` contents. Defaults to generated markdown from display metadata. */
  markdown?: string;
  /** Additional files installed with the skill. */
  files?: PluginManagedSkillFileDeclaration[];
}

export type PluginManagedResourceKind = "agent" | "project" | "routine" | "skill";

export interface PluginManagedResourceRef {
  pluginKey?: string;
  resourceKind: PluginManagedResourceKind;
  resourceKey: string;
}

export interface PluginManagedRoutineDeclaration {
  /** Stable identifier for this managed routine, unique within the plugin. */
  routineKey: string;
  /** Suggested routine title template. */
  title: string;
  /** Suggested routine description template. */
  description?: string | null;
  /** Stable managed agent reference for the default assignee. */
  assigneeRef?: PluginManagedResourceRef | null;
  /** Stable managed project reference for routine-created issues. */
  projectRef?: PluginManagedResourceRef | null;
  /** Optional goal id to set on the routine in this company. */
  goalId?: string | null;
  /** Suggested starting status. Defaults to `paused` when no assignee is resolved, otherwise `active`. */
  status?: RoutineStatus;
  /** Suggested issue priority. Defaults to `medium`. */
  priority?: IssuePriority;
  /** Suggested concurrency behavior. Defaults to core routine default. */
  concurrencyPolicy?: RoutineConcurrencyPolicy;
  /** Suggested missed-trigger behavior. Defaults to core routine default. */
  catchUpPolicy?: RoutineCatchUpPolicy;
  /** Suggested external-activity gate behavior. Defaults to `always`. */
  activityGatePolicy?: RoutineActivityGatePolicy;
  /** Suggested external-activity gate scope. Defaults to `company`. */
  activityGateScope?: RoutineActivityGateScope;
  /** Suggested routine variables. */
  variables?: RoutineVariable[];
  /** Suggested triggers created when the routine is first reconciled. */
  triggers?: Array<Pick<RoutineTrigger, "kind" | "label" | "enabled" | "cronExpression" | "timezone" | "signingMode" | "replayWindowSec">>;
  /** Defaults for issues created by this routine. */
  issueTemplate?: {
    surfaceVisibility?: IssueSurfaceVisibility;
    originId?: string | null;
    billingCode?: string | null;
  };
}

export interface PluginManagedAgentResolution {
  pluginKey: string;
  resourceKind: "agent";
  resourceKey: string;
  companyId: string;
  agentId: string | null;
  agent: Agent | null;
  status: "missing" | "resolved" | "created" | "relinked" | "reset";
  approvalId?: string | null;
  defaultDrift?: {
    entryFile: string;
    changedFiles: string[];
  } | null;
}

export interface PluginManagedProjectResolution {
  pluginKey: string;
  resourceKind: "project";
  resourceKey: string;
  companyId: string;
  projectId: string | null;
  project: Project | null;
  status: "missing" | "resolved" | "created" | "relinked" | "reset";
}

export interface PluginManagedRoutineResolution {
  pluginKey: string;
  resourceKind: "routine";
  resourceKey: string;
  companyId: string;
  routineId: string | null;
  routine: Routine | null;
  status: "missing" | "missing_refs" | "resolved" | "created" | "relinked" | "reset";
  missingRefs?: PluginManagedResourceRef[];
}

export interface PluginManagedSkillResolution {
  pluginKey: string;
  resourceKind: "skill";
  resourceKey: string;
  companyId: string;
  skillId: string | null;
  skill: CompanySkill | null;
  status: "missing" | "resolved" | "created" | "relinked" | "reset";
  defaultDrift?: {
    changedFiles: string[];
  } | null;
}

export interface IssuePluginChatEmbed {
  runId: string;
  agentId: string;
  pluginKey: string;
  slotId: string;
  lastSeq: number;
  recordedAt: string;
}

/**
 * Declares a UI extension slot the plugin fills with a React component.
 *
 * @see PLUGIN_SPEC.md §19 — UI Extension Model
 */
export interface PluginUiSlotDeclaration {
  /** The type of UI mount point (page, detailTab, taskDetailView, toolbarButton, etc.). */
  type: PluginUiSlotType;
  /** Unique slot identifier within the plugin. */
  id: string;
  /** Human-readable name shown in navigation or tab labels. */
  displayName: string;
  /** Which export name in the UI bundle provides this component. */
  exportName: string;
  /**
   * Entity targets for context-sensitive slots.
   * Required for `detailTab`, `taskDetailView`, and `contextMenuItem`.
   */
  entityTypes?: PluginUiSlotEntityType[];
  /** Only show this agent detail tab when the agent uses this plugin environment driver key. */
  agentEnvironmentDriver?: string;
  /** Also offer this agent detail tab for manual selection beside a task.
   * It uses the running agent, or the assigned agent while idle.
   * Matching run activity and readiness also open the panel automatically.
   * GET this plugin-relative path with :entityId replaced by the agent ID,
   * and runId/issueId query parameters for the active task.
   * The board-only, agent-scoped route returns { available: boolean }.
   */
  taskSidePanel?: {
    availabilityPath: string;
    closePath?: string;
    /** Runtime activity that requests automatic opening; manual selection needs no mapping. */
    activation?: { namespace: string; activityKey: string };
  };
  /**
   * Also render this agent detail tab inline below the agent's reply in task
   * and agent chat threads whenever a run records the declared runtime activity.
   * GET `availabilityPath` with `:entityId` replaced by the run's agent ID
   * (plus `runId` and `issueId` query parameters) returns `{ available: boolean }`.
   */
  chatEmbed?: {
    availabilityPath: string;
    closePath?: string;
    /** Runtime activity that attaches this embed to a turn in chat. */
    activation: { namespace: string; activityKey: string };
    /** When true, prefer inline chat embedding over auto-opening TaskSidePanel. */
    preferInline?: boolean;
  };

  /**
   * Optional company-scoped route segment for page, routeSidebar, and
   * companySettingsPage slots.
   * Example: `kitchensink` becomes `/:companyPrefix/kitchensink`.
   * For companySettingsPage, `permissions` becomes
   * `/:companyPrefix/company/settings/permissions`.
   */
  routePath?: string;
  /**
   * Optional ordering hint within a slot surface. Lower numbers appear first.
   * Defaults to host-defined ordering if omitted.
   */
  order?: number;
}

/**
 * Describes the action triggered by a plugin launcher surface.
 */
export interface PluginLauncherActionDeclaration {
  /** What kind of launch behavior the host should perform. */
  type: PluginLauncherAction;
  /**
   * Stable target identifier or URL. The meaning depends on `type`
   * (for example a route, tab key, action key, or external URL).
   */
  target: string;
  /** Optional arbitrary parameters passed along to the target. */
  params?: Record<string, unknown>;
}

/**
 * Optional render metadata for the destination opened by a launcher.
 */
export interface PluginLauncherRenderDeclaration {
  /** High-level container the launcher expects the host to use. */
  environment: PluginLauncherRenderEnvironment;
  /** Optional size hint for the destination surface. */
  bounds?: PluginLauncherBounds;
}

/**
 * Serializable runtime snapshot of the host launcher/container environment.
 */
export interface PluginLauncherRenderContextSnapshot {
  /** The current launcher/container environment selected by the host. */
  environment: PluginLauncherRenderEnvironment | null;
  /** Launcher id that opened this surface, if any. */
  launcherId: string | null;
  /** Current host-applied bounds hint for the environment, if any. */
  bounds: PluginLauncherBounds | null;
}

/**
 * Declares a plugin launcher surface independent of the low-level slot
 * implementation that mounts it.
 */
export interface PluginLauncherDeclaration {
  /** Stable identifier for this launcher, unique within the plugin. */
  id: string;
  /** Human-readable label shown for the launcher. */
  displayName: string;
  /** Optional description for operator-facing docs or future UI affordances. */
  description?: string;
  /** Where in the host UI this launcher should be placed. */
  placementZone: PluginLauncherPlacementZone;
  /** Optional export name in the UI bundle when the launcher has custom UI. */
  exportName?: string;
  /**
   * Optional entity targeting for context-sensitive launcher zones.
   * Reuses the same entity union as UI slots for consistency.
   */
  entityTypes?: PluginUiSlotEntityType[];
  /** Optional ordering hint within the placement zone. */
  order?: number;
  /** What should happen when the launcher is activated. */
  action: PluginLauncherActionDeclaration;
  /** Optional render/container hints for the launched destination. */
  render?: PluginLauncherRenderDeclaration;
}

/**
 * Lower-bound semver requirement for the Paperclip host.
 *
 * The host should reject installation when its running version is lower than
 * the declared minimum.
 */
export type PluginMinimumHostVersion = string;

/**
 * Groups plugin UI declarations that are served from the shared UI bundle
 * root declared in `entrypoints.ui`.
 */
export interface PluginUiDeclaration {
  /** UI extension slots this plugin fills. */
  slots?: PluginUiSlotDeclaration[];
  /** Declarative launcher metadata for host-mounted plugin entry points. */
  launchers?: PluginLauncherDeclaration[];
}

/**
 * Declares restricted database access for trusted orchestration plugins.
 *
 * The host derives the final namespace from the plugin key and optional slug,
 * applies SQL migrations before worker startup, and gates runtime SQL through
 * the `database.namespace.*` capabilities.
 */
export interface PluginDatabaseDeclaration {
  /** Optional stable human-readable slug included in the host-derived namespace. */
  namespaceSlug?: string;
  /** SQL migration directory relative to the plugin package root. */
  migrationsDir: string;
  /** Public core tables this plugin may read or join at runtime. */
  coreReadTables?: PluginDatabaseCoreReadTable[];
}

export type PluginApiRouteCompanyResolution =
  | { from: "body"; key: string }
  | { from: "query"; key: string }
  | { from: "issue"; param: string }
  | { from: "agent"; param: string };

export interface PluginApiRouteDeclaration {
  /** Stable plugin-defined route key passed to the worker. */
  routeKey: string;
  /** HTTP method accepted by this route. */
  method: PluginApiRouteMethod;
  /** Browser WebSocket upgrade, authorized through the ordinary HTTP middleware. */
  transport?: "websocket";
  /** Plugin-local path under `/api/plugins/:pluginId/api`, e.g. `/issues/:issueId/smoke`. */
  path: string;
  /** Actor class allowed to call the route. */
  auth: PluginApiRouteAuthMode;
  /** Capability required to expose the route. Currently `api.routes.register`. */
  capability: "api.routes.register";
  /** Optional checkout policy enforced by the host before worker dispatch. */
  checkoutPolicy?: PluginApiRouteCheckoutPolicy;
  /** How the host resolves company access for this route. */
  companyResolution?: PluginApiRouteCompanyResolution;
}

export interface PluginObjectReferenceRefreshPolicy {
  /** Default freshness window for resolved objects from this provider. */
  defaultTtlSeconds?: number;
  /** UI-visible staleness window. Core still stores liveness separately from remote status. */
  staleAfterSeconds?: number;
}

export interface PluginObjectReferenceProviderDeclaration {
  /** Stable provider key such as "github", "linear", or "mocktracker". */
  providerKey: string;
  /** Human-readable provider name shown in operator-facing surfaces. */
  displayName: string;
  /** Provider object types this plugin can detect and resolve. */
  objectTypes: string[];
  /**
   * Human-readable URL patterns this provider recognizes.
   * These are metadata for operators and docs; workers still perform detection.
   */
  urlPatterns?: string[];
  /** Optional default refresh behavior for this provider. */
  refreshPolicy?: PluginObjectReferenceRefreshPolicy;
  /** Optional webhook endpoint keys declared under `webhooks` that can refresh these objects. */
  webhookEndpointKeys?: string[];
}

// ---------------------------------------------------------------------------
// Plugin Manifest V1
// ---------------------------------------------------------------------------

/**
 * The manifest shape every plugin package must export.
 * See PLUGIN_SPEC.md §10.1 for the normative definition.
 */
export interface PaperclipPluginManifestV1 {
  /** Globally unique plugin identifier (e.g. `"acme.linear-sync"`). Must be lowercase alphanumeric with dots, hyphens, or underscores. */
  id: string;
  /** Plugin API version. Must be `1` for the current spec. */
  apiVersion: 1;
  /** Semver version of the plugin package (e.g. `"1.2.0"`). */
  version: string;
  /** Human-readable name (max 100 chars). */
  displayName: string;
  /** Short description (max 500 chars). */
  description: string;
  /** Author name (max 200 chars). May include email in angle brackets, e.g. `"Jane Doe <jane@example.com>"`. */
  author: string;
  /** One or more categories classifying this plugin. */
  categories: PluginCategory[];
  /**
   * Minimum host version required (semver lower bound).
   * Preferred generic field for new manifests.
   */
  minimumHostVersion?: PluginMinimumHostVersion;
  /**
   * Legacy alias for `minimumHostVersion`.
   * Kept for backwards compatibility with existing manifests and docs.
   */
  minimumPaperclipVersion?: PluginMinimumHostVersion;
  /** Capabilities this plugin requires from the host. Enforced at runtime. */
  capabilities: PluginCapability[];
  /** Required participant in agent preparation, stop, resume, and cleanup. */
  agentLifecycle?: true;
  /** Own project storage and durable workspace operations as one contract. */
  workspaceProvider?: {
    /** Supports bounded run completion separately from removal-safety inspection. */
    finalizationVersion?: 1;
    workspaceVerificationVersion?: 1;
    supportsMergeAncestry?: boolean;
    recoveryPullRequestVersion?: 1;
    freshWorkspaceVersion?: 1;
    /** Accepts the run's selected environment (one of this plugin's drivers) in workspace params. */
    workspaceEnvironmentVersion?: 1;
    modes: Array<"shared_workspace" | "isolated_workspace" | "operator_branch">;
    strategies: Array<"project_primary" | "git_worktree">;
    defaultForProjects?: {
      mode: "shared_workspace" | "isolated_workspace" | "operator_branch";
      strategy: "project_primary" | "git_worktree";
    };
  };
  /** Durable, acknowledged resource events delivered to onResourceLifecycle. Requires events.subscribe. */
  resourceLifecycle?: Array<"agent" | "project" | "agent_runtime">;
  /** Opt into the native pooled-connection catalog, setup, and management UI. */
  aiConnectionRouter?: { name: string; description: string };
  /** Opt into the native AI Connections catalog and dynamic runtime auth for a plugin-managed AI provider. */
  aiProvider?: import("../ai-provider-plugin.js").AiProviderPluginDescriptor;
  /** Entrypoint paths relative to the package root. */
  entrypoints: {
    /** Path to the worker entrypoint (required). */
    worker: string;
    /** Path to the UI bundle directory (required when `ui.slots` is declared). */
    ui?: string;
  };
  /** JSON Schema for operator-editable instance configuration. */
  instanceConfigSchema?: JsonSchema;
  /** Scheduled jobs this plugin declares. Requires `jobs.schedule` capability. */
  jobs?: PluginJobDeclaration[];
  /** Webhook endpoints this plugin declares. Requires `webhooks.receive` capability. */
  webhooks?: PluginWebhookDeclaration[];
  /** Agent tools this plugin contributes. Requires `agent.tools.register` capability. */
  tools?: PluginToolDeclaration[];
  /**
   * Connector types this plugin adds to the Connectors catalog. Each entry
   * uses the built-in app-definition schema; the host namespaces its slug by
   * plugin key. Declaring an app grants no tools: agents get tools only from
   * a connection installed for them or for the whole company. Requires the
   * `connectors.provide` capability.
   */
  apps?: import("./app-definition.js").AppDefinition[];
  /** Restricted plugin-owned database namespace declaration. */
  database?: PluginDatabaseDeclaration;
  /** Scoped JSON API routes mounted under `/api/plugins/:pluginId/api/*`. */
  apiRoutes?: PluginApiRouteDeclaration[];
  /** Environment drivers this plugin contributes. Requires `environment.drivers.register` capability. */
  environmentDrivers?: PluginEnvironmentDriverDeclaration[];
  /** Ordered environment drivers for new harness logins started on this plugin. */
  loginDriverPreference?: string[];
  /** Suggested company-scoped agents this plugin can provision and resolve by stable key. */
  agents?: PluginManagedAgentDeclaration[];
  /** Suggested company-scoped projects this plugin can provision and resolve by stable key. */
  projects?: PluginManagedProjectDeclaration[];
  /** Suggested company-scoped routines this plugin can provision and resolve by stable key. */
  routines?: PluginManagedRoutineDeclaration[];
  /** Suggested company skills this plugin can install and resolve by stable key. */
  skills?: PluginManagedSkillDeclaration[];
  /** Trusted local folders this plugin can configure and access by stable key. */
  localFolders?: PluginLocalFolderDeclaration[];
  /** External object reference providers this plugin contributes. */
  objectReferences?: PluginObjectReferenceProviderDeclaration[];
  /**
   * Legacy top-level launcher declarations.
   * Prefer `ui.launchers` for new manifests.
   */
  launchers?: PluginLauncherDeclaration[];
  /** UI bundle declarations. Requires `entrypoints.ui` when populated. */
  ui?: PluginUiDeclaration;
}

// ---------------------------------------------------------------------------
// Plugin Record – represents a row in the `plugins` table
// ---------------------------------------------------------------------------

/**
 * Domain type for an installed plugin as persisted in the `plugins` table.
 * See PLUGIN_SPEC.md §21.3 for the schema definition.
 */
export interface PluginRecord {
  /** UUID primary key. */
  id: string;
  /** Unique key derived from `manifest.id`. Used for lookups. */
  pluginKey: string;
  /** npm package name (e.g. `"@acme/plugin-linear"`). */
  packageName: string;
  /** Installed semver version. */
  version: string;
  /** Plugin API version from the manifest. */
  apiVersion: number;
  /** Plugin categories from the manifest. */
  categories: PluginCategory[];
  /** Full manifest snapshot persisted at install/upgrade time. */
  manifestJson: PaperclipPluginManifestV1;
  /** Current lifecycle status. */
  status: PluginStatus;
  /** Deterministic load order (null if not yet assigned). */
  installOrder: number | null;
  /** Resolved package path for local-path installs; used to find worker entrypoint. */
  packagePath: string | null;
  /** Most recent error message, or operator-provided disable reason. */
  lastError: string | null;
  /** Timestamp when the plugin was first installed. */
  installedAt: Date;
  /** Timestamp of the most recent status or metadata change. */
  updatedAt: Date;
}

export interface PluginDatabaseNamespaceRecord {
  id: string;
  pluginId: string;
  pluginKey: string;
  namespaceName: string;
  namespaceMode: PluginDatabaseNamespaceMode;
  status: PluginDatabaseNamespaceStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface PluginMigrationRecord {
  id: string;
  pluginId: string;
  pluginKey: string;
  namespaceName: string;
  migrationKey: string;
  checksum: string;
  pluginVersion: string;
  status: PluginDatabaseMigrationStatus;
  startedAt: Date;
  appliedAt: Date | null;
  errorMessage: string | null;
}

// ---------------------------------------------------------------------------
// Plugin State – represents a row in the `plugin_state` table
// ---------------------------------------------------------------------------

/**
 * Domain type for a single scoped key-value entry in the `plugin_state` table.
 * Plugins read and write these entries through `ctx.state` in the SDK.
 *
 * The five-part composite key `(pluginId, scopeKind, scopeId, namespace, stateKey)`
 * uniquely identifies a state entry.
 *
 * @see PLUGIN_SPEC.md §21.3 — `plugin_state`
 */
export interface PluginStateRecord {
  /** UUID primary key. */
  id: string;
  /** FK to `plugins.id`. */
  pluginId: string;
  /** Granularity of the scope. */
  scopeKind: PluginStateScopeKind;
  /**
   * UUID or text identifier for the scoped object.
   * `null` for `instance` scope (no associated entity).
   */
  scopeId: string | null;
  /**
   * Sub-namespace within the scope to avoid key collisions.
   * Defaults to `"default"` if not explicitly set by the plugin.
   */
  namespace: string;
  /** The key for this state entry within the namespace. */
  stateKey: string;
  /** Stored JSON value. May be any JSON-serializable type. */
  valueJson: unknown;
  /** Timestamp of the most recent write. */
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Plugin Config – represents a row in the `plugin_config` table
// ---------------------------------------------------------------------------

/**
 * Domain type for a plugin's company-scoped configuration as persisted in the
 * `plugin_config` table.
 * See PLUGIN_SPEC.md §21.3 for the schema definition.
 */
export interface PluginConfig {
  /** UUID primary key. */
  id: string;
  /** FK to `plugins.id`. Unique together with `companyId`. */
  pluginId: string;
  /** FK to `companies.id`. */
  companyId: string;
  /** Operator-provided configuration values (validated against `instanceConfigSchema`). */
  configJson: Record<string, unknown>;
  /** Most recent config validation error, if any. */
  lastError: string | null;
  /** Timestamp when the config row was created. */
  createdAt: Date;
  /** Timestamp of the most recent config update. */
  updatedAt: Date;
}

/**
 * Company-scoped plugin settings row. This is intentionally generic; plugin
 * features such as local folders live inside `settingsJson` under namespaced
 * keys instead of requiring feature-specific database columns.
 */
export interface PluginCompanySettings {
  id: string;
  companyId: string;
  pluginId: string;
  enabled: boolean;
  settingsJson: Record<string, unknown>;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Query filter for `ctx.entities.list`.
 */
export interface PluginEntityQuery {
  scopeKind?: PluginStateScopeKind;
  scopeId?: string;
  /** Optional filter by entity type (e.g. 'project', 'issue'). */
  entityType?: string;
  /** Optional filter by external system identifier. */
  externalId?: string;
  /** Maximum number of records to return. Defaults to 100. */
  limit?: number;
  /** Number of records to skip. Defaults to 0. */
  offset?: number;
}

// ---------------------------------------------------------------------------
// Plugin Entity – represents a row in the `plugin_entities` table
// ---------------------------------------------------------------------------

/**
 * Domain type for an external entity mapping as persisted in the `plugin_entities` table.
 */
export interface PluginEntityRecord {
  /** UUID primary key. */
  id: string;
  /** FK to `plugins.id`. */
  pluginId: string;
  /** Plugin-defined entity type. */
  entityType: string;
  /** Scope where this entity lives. */
  scopeKind: PluginStateScopeKind;
  /** UUID or text identifier for the scoped object. */
  scopeId: string | null;
  /** External identifier in the remote system. */
  externalId: string | null;
  /** Human-readable title. */
  title: string | null;
  /** Optional status string. */
  status: string | null;
  /** Full entity data blob. */
  data: Record<string, unknown>;
  /** ISO 8601 creation timestamp. */
  createdAt: Date;
  /** ISO 8601 last-updated timestamp. */
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Plugin Job – represents a row in the `plugin_jobs` table
// ---------------------------------------------------------------------------

/**
 * Domain type for a registered plugin job as persisted in the `plugin_jobs` table.
 */
export interface PluginJobRecord {
  /** UUID primary key. */
  id: string;
  /** FK to `plugins.id`. */
  pluginId: string;
  /** Job key matching the manifest declaration. */
  jobKey: string;
  /** Cron expression for the schedule. */
  schedule: string;
  /** Current job status. */
  status: "active" | "paused" | "failed";
  /** Last time the job was executed. */
  lastRunAt: Date | null;
  /** Next scheduled execution time. */
  nextRunAt: Date | null;
  /** ISO 8601 creation timestamp. */
  createdAt: Date;
  /** ISO 8601 last-updated timestamp. */
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Plugin Job Run – represents a row in the `plugin_job_runs` table
// ---------------------------------------------------------------------------

/**
 * Domain type for a job execution history record.
 */
export interface PluginJobRunRecord {
  /** UUID primary key. */
  id: string;
  /** FK to `plugin_jobs.id`. */
  jobId: string;
  /** FK to `plugins.id`. */
  pluginId: string;
  /** What triggered this run. */
  trigger: "schedule" | "manual" | "retry";
  /** Current run status. */
  status: "pending" | "queued" | "running" | "succeeded" | "failed" | "cancelled";
  /** Run duration in milliseconds. */
  durationMs: number | null;
  /** Error message if the run failed. */
  error: string | null;
  /** Run logs. */
  logs: string[];
  /** ISO 8601 start timestamp. */
  startedAt: Date | null;
  /** ISO 8601 finish timestamp. */
  finishedAt: Date | null;
  /** ISO 8601 creation timestamp. */
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// Plugin Webhook Delivery – represents a row in the `plugin_webhook_deliveries` table
// ---------------------------------------------------------------------------

/**
 * Domain type for an inbound webhook delivery record.
 */
export interface PluginWebhookDeliveryRecord {
  /** UUID primary key. */
  id: string;
  /** FK to `plugins.id`. */
  pluginId: string;
  /** Webhook endpoint key matching the manifest. */
  webhookKey: string;
  /** External identifier from the remote system. */
  externalId: string | null;
  /** Delivery status. */
  status: "pending" | "success" | "failed";
  /** Processing duration in milliseconds. */
  durationMs: number | null;
  /** Error message if processing failed. */
  error: string | null;
  /** Webhook payload. */
  payload: Record<string, unknown>;
  /** Webhook headers. */
  headers: Record<string, string>;
  /** ISO 8601 start timestamp. */
  startedAt: Date | null;
  /** ISO 8601 finish timestamp. */
  finishedAt: Date | null;
  /** ISO 8601 creation timestamp. */
  createdAt: Date;
}

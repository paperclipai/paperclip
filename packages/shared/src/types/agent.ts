import type { AgentLifecycleState } from "./agent-lifecycle.js";
import type { AgentAppearance } from "../agent-appearance.js";
import type { AiConnectionLoginIntent } from "../ai-connections.js";
import type {
  AgentAdapterType,
  PauseReason,
  AgentRole,
  AgentStatus,
} from "../constants.js";
import type {
  CompanyMembership,
  PrincipalPermissionGrant,
} from "./access.js";
import type {
  TrustAuthorizationPolicy,
  TrustPreset,
} from "../trust-policy.js";
import type { AgentOrgChainHealth } from "../agent-eligibility.js";
import type { AgentApiKeyScope } from "../validators/agent.js";
import type { AgentInteractionPermissions } from "../agent-interaction-permissions.js";

export interface AgentPermissions extends Record<string, unknown> {
  canCreateAgents: boolean;
  canCreateSkills?: boolean;
  canAssignTasks?: boolean;
  canManageRecordDatabases?: boolean;
  trustPreset?: TrustPreset;
  authorizationPolicy?: TrustAuthorizationPolicy;
  interactions?: AgentInteractionPermissions;
}

export const AGENT_VISIBILITIES = ["open", "private"] as const;
export type AgentVisibility = (typeof AGENT_VISIBILITIES)[number];

export const AGENT_ACCESS_SUBJECT_TYPES = ["user", "agent", "team"] as const;
export type AgentAccessSubjectType = (typeof AGENT_ACCESS_SUBJECT_TYPES)[number];

export interface AgentAccessMember {
  id: string;
  companyId: string;
  agentId: string;
  subjectType: AgentAccessSubjectType;
  subjectId: string;
  createdAt: Date;
  label?: string;
}

export interface AgentProjectAccess {
  projectIds: string[];
  canManage: boolean;
}

export type AgentRuntimeConfig = Record<string, unknown> & {
  aiConnection?: import("../ai-connection-router.js").AiRuntimeConnectionBinding;
};

export type AgentInstructionsBundleMode = "managed" | "external";

export interface AgentInstructionsFileSummary {
  path: string;
  /** Creation is exposed only when recorded; historical files may only have a modification date. */
  createdAt?: string;
  updatedAt?: string;
  contentHash?: string;
  binary?: boolean;
  size: number;
  language: string;
  markdown: boolean;
  isEntryFile: boolean;
  editable: boolean;
  deprecated: boolean;
  virtual: boolean;
}

export interface AgentInstructionsFileDetail extends AgentInstructionsFileSummary {
  content: string;
  revision?: AgentInstructionRevision;
  receipt?: AgentInstructionCommitReceipt;
}

export interface AgentInstructionsBundle {
  agentId: string;
  companyId: string;
  persistence?: "agent_files";
  mode: AgentInstructionsBundleMode | null;
  rootPath: string | null;
  managedRootPath: string;
  entryFile: string;
  resolvedEntryPath: string | null;
  editable: boolean;
  warnings: string[];
  legacyPromptTemplateActive: boolean;
  legacyBootstrapPromptTemplateActive: boolean;
  files: AgentInstructionsFileSummary[];
}

export interface AgentAccessState {
  canAssignTasks: boolean;
  taskAssignSource: "simple_default" | "explicit_grant" | "agent_creator" | "ceo_role" | "none";
  canConfigureAgentHostCommands?: boolean;
  canRetryTasks?: boolean;
  membership: CompanyMembership | null;
  grants: PrincipalPermissionGrant[];
}

export interface AgentChainOfCommandEntry {
  id: string;
  name: string;
  role: AgentRole;
  title: string | null;
}

export interface Agent {
  id: string;
  companyId: string;
  name: string;
  urlKey: string;
  role: AgentRole;
  title: string | null;
  icon: string | null;
  appearance?: AgentAppearance | null;
  avatarUrl?: string;
  status: AgentStatus;
  lifecycleState?: AgentLifecycleState;
  lifecycleHolds?: string[];
  lifecycleVersion?: number;
  lifecycleError?: string | null;
  reportsTo: string | null;
  capabilities: string | null;
  adapterType: AgentAdapterType;
  adapterConfig: Record<string, unknown>;
  /** Non-fatal options ignored by this configuration write; not persisted. */
  configurationWarnings?: import("../runner-configuration-warnings.js").AgentConfigurationWarning[];
  runtimeConfig: AgentRuntimeConfig;
  defaultEnvironmentId?: string | null;
  ownerTeamId?: string | null;
  visibility?: AgentVisibility;
  privacyOwnerUserId?: string | null;
  budgetMonthlyCents: number;
  spentMonthlyCents: number;
  pauseReason: PauseReason | null;
  pausedAt: Date | null;
  errorReason?: string | null;
  permissions: AgentPermissions;
  lastHeartbeatAt: Date | null;
  metadata: Record<string, unknown> | null;
  orgChainHealth?: AgentOrgChainHealth;
  createdByUserId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AgentDetail extends Agent {
  chainOfCommand: AgentChainOfCommandEntry[];
  access: AgentAccessState;
}

export type ClearAgentErrorResponse = Agent;

export interface AgentKeyCreated {
  id: string;
  name: string;
  scope: AgentApiKeyScope;
  token: string;
  createdAt: Date;
}

export interface AgentConfigRevision {
  id: string;
  companyId: string;
  agentId: string;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  source: string;
  rolledBackFromRevisionId: string | null;
  changedKeys: string[];
  beforeConfig: Record<string, unknown>;
  afterConfig: Record<string, unknown>;
  createdAt: Date;
}

// The public status union for an adapter login session. The name is neutral: it
// carries no vendor word and no roadmap word. The union is closed. A public
// response returns only one of these six values.
export const ADAPTER_AUTH_SESSION_STATUSES = [
  "starting",
  "waiting_for_user",
  "authenticated",
  "failed",
  "timed_out",
  "cancelled",
] as const;
export type AdapterAuthSessionStatus = (typeof ADAPTER_AUTH_SESSION_STATUSES)[number];

// The internal status union. It extends the public union with two server-only
// states. The server never returns these two states in a public response.
//
// - `promoting`: the readiness-and-promotion window. The server maps this state
//   to the public `waiting_for_user` state.
// - `cleanup_pending`: a terminal outcome whose sandbox delete failed. A reaper
//   retries the delete. The server never projects this state to a public status;
//   it resolves the terminal status first.
export const ADAPTER_AUTH_SESSION_INTERNAL_STATUSES = [
  ...ADAPTER_AUTH_SESSION_STATUSES,
  "promoting",
  "cleanup_pending",
] as const;
export type AdapterAuthSessionInternalStatus =
  (typeof ADAPTER_AUTH_SESSION_INTERNAL_STATUSES)[number];

// Fixed, non-secret failure information. The `reason` is a stable code. The
// `message` is a short, non-secret sentence. Neither field carries a prompt, a
// credential byte, an account identifier, or a provider lease identifier.
export interface AdapterAuthSessionFailure {
  reason: string;
  message: string | null;
}

// The public login-session response. It carries only these five fields. It never
// carries the prompt, a credential byte, an account identifier, or the provider
// lease identifier. The `status` is always a public status.
export interface AdapterAuthSessionResponse {
  sessionId: string;
  environmentId: string;
  status: AdapterAuthSessionStatus;
  expiresAt: string | null;
  failure: AdapterAuthSessionFailure | null;
}

// The one-time login prompt. The server returns it only through an owner read.
export interface AdapterAuthSessionPrompt {
  url: string;
  code: string;
}

// The account-binding claim of a finished Codex login. `secretId` is the
// opaque company secret that names the signed-in account's own Codex home.
// `companyIdentityDiffers` is true when the company default home stayed on a
// DIFFERENT account — the promotion never displaces another account's claim —
// which is exactly when binding an agent to this secret is the only way the
// login can take effect for it. The claim carries no account identifier and
// no credential byte, and the server returns it only through an owner read of
// an `authenticated` session.
export interface CodexAccountBindingClaim {
  secretId: string;
  companyIdentityDiffers: boolean;
}

// The owner read of a login session. It adds the one-time prompt to the public
// response. Only the owner principal that started the session reads this shape.
export interface AdapterAuthSessionOwnerResponse extends AdapterAuthSessionResponse {
  /** The saved computer executing this login; independent of account grants. */
  agentId?: string;
  aiConnection?: AiConnectionLoginIntent;
  prompt: AdapterAuthSessionPrompt | null;
  codexAccountBinding?: CodexAccountBindingClaim | null;
}

// The request that starts a login session for one adapter in one environment.
// The owner principal comes from the authenticated caller, not from this body.
export interface StartAdapterAuthSessionRequest {
  agentId?: string;
  aiConnection?: AiConnectionLoginIntent;
  environmentId: string;
  adapterType: AgentAdapterType;
  ttlSeconds?: number;
}

// The login-panel mode. It tells the client which login panel to render.
//
// - `displayed_code`: the server shows a one-time code. The user reads the code
//   into the provider prompt. The Codex login prompt above uses this mode.
// - `submitted_browser_code`: the provider shows a code in the browser. The user
//   submits that code back to the server. The Claude login uses this mode.
export const ADAPTER_AUTH_PANEL_MODES = [
  "displayed_code",
  "submitted_browser_code",
] as const;
export type AdapterAuthPanelMode = (typeof ADAPTER_AUTH_PANEL_MODES)[number];

// The company-and-environment Claude login session. The scope binds one login to
// one company, one owner user, one adapter, and one environment. The scope
// carries no agent id, so a hire flow with no agent still starts one session.
//
// The Codex prompt above carries a server-displayed code. The Claude login is
// different: the provider shows a browser code, and the user submits that code.
// So this contract carries a submitted browser code, not a displayed code.

// The transport advisory for a setup-token confidential response. The product
// owner set a non-negotiable requirement: do not force TLS. Many users run
// Paperclip over plain HTTP on a home server or a Tailscale tailnet. So the
// setup-token routes do not block a non-confidential transport. They attach this
// advisory to the confidential response instead. The client shows a visible,
// non-blocking disclaimer and the login still proceeds. A confidential transport
// (direct TLS, a local-trusted loopback, or an allowlisted TLS proxy) carries no
// advisory.
export const SETUP_TOKEN_TRANSPORT_ADVISORY_CODE = "insecure_transport" as const;
export type SetupTokenTransportAdvisoryCode = typeof SETUP_TOKEN_TRANSPORT_ADVISORY_CODE;

// The advisory signal on a setup-token confidential response. A `null` or an
// absent value means the transport is confidential and needs no disclaimer.
export interface SetupTokenTransportAdvisory {
  code: SetupTokenTransportAdvisoryCode;
}

// The one-time Claude login prompt. The server returns it only through an owner
// read. It carries the authorization URL the user opens. The provider shows the
// browser code in the browser; the user submits that code back to the server.
// This prompt carries no server-displayed code.
export interface ClaudeSetupTokenSessionPrompt {
  authorizationUrl: string;
  // The transport advisory. It is present and non-null when the login rides a
  // non-confidential transport. The client shows a disclaimer, not a block.
  transportAdvisory?: SetupTokenTransportAdvisory | null;
}

// The public Claude login-session response. It reuses the adapter login-session
// response fields; every field has the same meaning. It carries no secret. It
// never carries the browser code, a token, an account identifier, or the
// provider lease identifier. The `status` is always a public status.
export interface ClaudeSetupTokenSessionResponse {
  sessionId: string;
  environmentId: string;
  status: AdapterAuthSessionStatus;
  expiresAt: string | null;
  failure: AdapterAuthSessionFailure | null;
  // The transport advisory. A guarded route (the browser-code submit) sets it
  // when the login rides a non-confidential transport. The status and the start
  // responses omit it, because they carry no confidential value.
  transportAdvisory?: SetupTokenTransportAdvisory | null;
}

// The owner read of a Claude login session. It adds the panel mode and the
// one-time prompt to the public response. Only the owner principal that started
// the session reads this shape.
export interface ClaudeSetupTokenSessionOwnerResponse
  extends ClaudeSetupTokenSessionResponse {
  agentId?: string;
  aiConnection?: AiConnectionLoginIntent;
  panelMode: AdapterAuthPanelMode;
  prompt: ClaudeSetupTokenSessionPrompt | null;
}

// The request that submits the browser code for a Claude login session. The user
// copies the code from the browser and submits it here. The validator rejects a
// control byte and an oversized code, so a malformed code never reaches the
// live login process.
export interface SubmitBrowserCodeRequest {
  browserCode: string;
}

// The completion response for a Claude login session. It carries the non-secret
// `storedSessionId` claim and no token. The `storedSessionId` is the durable
// session id; the agent-create transaction consumes it as the one-time
// stored-session claim.
export interface ClaudeSetupTokenCompletionResponse {
  storedSessionId: string;
}

export type AdapterEnvironmentCheckLevel = "info" | "warn" | "error";
export type AdapterEnvironmentTestStatus = "pass" | "warn" | "fail";

export interface AdapterEnvironmentCheck {
  code: string;
  level: AdapterEnvironmentCheckLevel;
  message: string;
  detail?: string | null;
  hint?: string | null;
  /** The check could not complete because its execution target was unavailable. */
  retryable?: boolean;
}

export interface AdapterEnvironmentTestResult {
  adapterType: string;
  status: AdapterEnvironmentTestStatus;
  checks: AdapterEnvironmentCheck[];
  testedAt: string;
}

// The cheap tri-state authentication signal for one adapter type. "present"
// means the host already has a usable credential. "absent" means the host has
// no usable credential yet, but the caller can add one. "unknown" means the
// route could not check, or the adapter type has no cheap signal. The route
// that returns this value reads host-local state only; it never leases a
// sandbox and never runs a shell command or a model request.
export type AdapterAuthSignal = "present" | "absent" | "unknown";

export interface AdapterAuthSignalResponse {
  status: AdapterAuthSignal;
}

export type AgentInstructionSource = "seed" | "board" | "api" | "tool" | "cleanup" | "restore";
export interface AgentInstructionRevision {
  id: string;
  companyId: string;
  agentId: string;
  entryFile: string;
  contentHash: string;
  byteLength: number;
  parentRevisionId: string | null;
  baseRevisionId: string | null;
  restoredFromRevisionId: string | null;
  actorAgentId: string | null;
  actorUserId: string | null;
  responsibleUserId: string | null;
  sourceRunId: string | null;
  source: AgentInstructionSource;
  createdAt: string;
}
export interface AgentInstructionSnapshot {
  revision: AgentInstructionRevision;
  content: string;
}
export interface AgentInstructionCommitReceipt extends AgentInstructionSnapshot {
  changed: boolean;
  materialization: "current" | "pending";
}
export interface AgentInstructionHistory {
  revisions: AgentInstructionRevision[];
  nextCursor: string | null;
}
export interface AgentInstructionDiff {
  from: AgentInstructionSnapshot;
  to: AgentInstructionSnapshot;
  prefix: string;
  removed: string;
  added: string;
  suffix: string;
}

export type AgentInstructionErrorCode =
  | "INSTRUCTION_BASE_REQUIRED"
  | "INSTRUCTION_REVISION_REQUIRED"
  | "INSTRUCTION_REVISION_CONFLICT"
  | "INSTRUCTION_ENTRY_CHANGED"
  | "INSTRUCTION_MANAGED_BUNDLE_REQUIRED"
  | "INSTRUCTION_IDENTITY_INVALID"
  | "INSTRUCTION_CONTENT_INVALID"
  | "INSTRUCTION_PATH_INVALID"
  | "RESPONSIBLE_USER_UNAVAILABLE"
  | "RESPONSIBLE_USER_UNAUTHORIZED";
export interface AgentInstructionErrorDetails {
  code: AgentInstructionErrorCode;
  baseRevisionId?: string | null;
  currentRevisionId?: string | null;
  entryFile?: string;
  reason?: string;
}

/** Preserved instruction edits; filesystem locations and responsible identity stay server-side. */
export interface AgentInstructionCandidate {
  contract?: "agent_files" | "legacy";
  runId: string;
  entryFile: string;
  baseRevisionId: string | null;
  baseHash: string;
  state: "conflict" | "pending_collection" | "pending_commit" | "unavailable";
  candidateHash: string | null;
  content: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Public cryptographic identity; private material is runtime-only. */
export interface AgentPublicIdentity {
  algorithm: "Ed25519";
  keyId: string;
  publicKeyPem: string;
  createdAt: string;
}

import type { CommentReaction, TaskGroup } from "../chat-coordination.js";
import type { ChatProvider } from "./chat-channels.js";
import type { SuggestRoutinePayload, SuggestRoutineResult } from "../routine-suggestions.js";
import type { RecommendRoutineTemplatePayload, RecommendRoutineTemplateResult } from "./routine-templates.js";
import type { ProposeResponsibilityBarPayload, ProposeResponsibilityBarResult } from "../responsibility-bars.js";
import type { ProposeAutomationPayload, ProposeAutomationResult } from "../responsibility-automation.js";
import type { ProposeDashboardChangesPayload, ProposeDashboardChangesResult } from "../responsibility-dashboard.js";
import type { TaskWorkspaceIntent, TaskWorkspacePendingSelection } from "./task-workspace.js";
import type { ExecutionProjection, ExecutionBlocker, TaskInterruptionPresentation } from "./execution-projection.js";
import type {
  IssueCommentAuthorType,
  IssueCommentMetadataRowType,
  MinichatContextKind,
  IssueCommentPresentationKind,
  IssueCommentPresentationTone,
  IssueCommentPresentationDensity,
  IssueExecutionMonitorClearReason,
  IssueExecutionMonitorForge,
  IssueExecutionMonitorKind,
  IssueExecutionMonitorRecoveryPolicy,
  IssueExecutionMonitorStateStatus,
  IssueExecutionDecisionOutcome,
  IssueMonitorScheduledBy,
  IssueExecutionPolicyMode,
  IssueReferenceSourceKind,
  IssueExecutionStageType,
  IssueExecutionStateStatus,
  IssueHarnessKind,
  IssueOriginKind,
  IssuePriority,
  IssueDisplayStatus,
  IssueReviewPolicy,
  IssueRecoveryActionKind,
  IssueRecoveryActionOutcome,
  IssueRecoveryActionOwnerType,
  IssueBlockerStallRelation,
  IssueRecoveryActionStatus,
  IssueScope,
  IssueWorkMode,
  IssueThreadInteractionContinuationPolicy,
  IssueThreadInteractionCanonicalResolverPolicy,
  IssueThreadInteractionEffectiveResolverPolicySource,
  IssueThreadInteractionKind,
  IssueThreadInteractionLegacyResolverPolicyAlias,
  IssueThreadInteractionResolverPolicy,
  IssueThreadInteractionResolverPolicyProvenance,
  IssueThreadInteractionStatus,
  IssueStatus,
} from "../constants.js";
import type { ActivityEvent } from "./activity.js";
import type { Goal } from "./goal.js";
import type { Project, ProjectWorkspace } from "./project.js";
import type { ExecutionWorkspace, IssueExecutionWorkspaceSettings } from "./workspace-runtime.js";
import type { IssueWorkProduct } from "./work-product.js";
import type { SchemaBlock } from "../headless/schemas.js";
import type {
  LowTrustReviewPresetPolicy,
  SourceTrustMetadata,
  TrustAuthorizationPolicy,
} from "../trust-policy.js";

export type { IssueWorkMode };

export type IssueVisibility = "open" | "private";
export interface IssuePrivacyLowTrustAssignee {
  id: string;
  name: string;
}
export interface IssuePrivacyDescendantLowTrustAssignee {
  issueId: string;
  identifier: string | null;
  agentId: string;
  agentName: string;
}
export interface IssuePrivacyReferencedPrivateIssue {
  id: string;
  identifier: string | null;
  title: string;
}
export interface IssuePrivacyLinkedRestrictedDatabase {
  id: string;
  path: string;
  name: string;
  hasLowTrustWriters: boolean;
}
/** Management hints for this task; never includes protected project/parent identity. */
export interface IssuePrivacyConstraints {
  publicBlockedBy: "parent" | "project" | null;
  leavesPersonalProject: boolean;
  assignedLowTrustAgent?: IssuePrivacyLowTrustAssignee | null;
  descendantLowTrustAssignees?: IssuePrivacyDescendantLowTrustAssignee[];
  /** Unique low-trust agent names across the entire private subtree that sharing would auto-unassign (omits unreadable task identities). */
  shareDescendantLowTrustAgentNames?: string[];
  privateSubtaskCount?: number;
  referencedPrivateIssues?: IssuePrivacyReferencedPrivateIssue[];
  linkedRestrictedDatabases?: IssuePrivacyLinkedRestrictedDatabase[];
}
export const ISSUE_ACCESS_SUBJECT_TYPES = ["user", "agent", "team"] as const;
export type IssueAccessGrantSubjectType = (typeof ISSUE_ACCESS_SUBJECT_TYPES)[number];
export const ISSUE_ACCESS_GRANT_SOURCES = ["explicit", "assignment", "project", "owner", "team"] as const;
export type IssueAccessGrantSource = (typeof ISSUE_ACCESS_GRANT_SOURCES)[number];
export type IssueAccessGrantAgentVisibility = "discoverable" | "private";

export interface IssueAccessGrant {
  id: string;
  issueId: string;
  subjectType: IssueAccessGrantSubjectType;
  subjectId: string;
  source: IssueAccessGrantSource;
  /** Effective access inherited from a parent or private project; not revocable here. */
  inherited?: boolean;
  grantedByUserId: string | null;
  grantedByAgentId: string | null;
  createdAt: Date;
  revokedAt: Date | null;
  subjectDisplayName: string | null;
  subjectAvatarUrl: string | null;
  subjectInitials: string | null;
  agentVisibility: IssueAccessGrantAgentVisibility | null;
}

/**
 * Existence-only projection used when a readable issue references an issue the
 * current principal cannot read. Edge projections may return this exact shape
 * in place of an IssueRelationIssueSummary; direct reads and list/search rows
 * never return locked stubs.
 */
export interface IssueLockedStub {
  id: string;
  identifier: string | null;
  locked: true;
}

export interface IssueAncestorProject {
  id: string;
  name: string;
  description: string | null;
  status: string;
  goalId: string | null;
  workspaces: ProjectWorkspace[];
  primaryWorkspace: ProjectWorkspace | null;
}

export interface IssueAncestorGoal {
  id: string;
  title: string;
  description: string | null;
  level: string;
  status: string;
}

export interface IssueAncestor {
  id: string;
  identifier: string | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  projectId: string | null;
  goalId: string | null;
  project: IssueAncestorProject | null;
  goal: IssueAncestorGoal | null;
}

export interface IssueLabel {
  id: string;
  companyId: string;
  name: string;
  labelKey?: string | null;
  labelValue?: string | null;
  color: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * The task a run was executing when it created this issue, from recorded run
 * provenance. Independent of the structural parent and of blockers. Only
 * present when the viewer may read the source task and its run.
 */
export interface IssueCreationSource {
  issue: {
    id: string;
    identifier: string | null;
    title: string;
    status: string;
  };
  /** The run that created the task, when one did and the viewer may see it. */
  run: { id: string; agentId: string } | null;
  agent: { id: string; name: string } | null;
}

/**
 * Why a create or move did not use the requested parent. `max_agent_depth`:
 * agents may only build parent → child trees, so the task was placed as a
 * sibling of the requested parent. `has_children`: an agent tried to move a task
 * that has its own children under a parent; the move was skipped.
 */
export type IssueParentAdjustmentReason = "max_agent_depth" | "has_children";

export interface IssueParentAdjustment {
  reason: IssueParentAdjustmentReason;
  /** Whether the parent change was applied, with `effectiveParent` in place of the request. */
  applied: boolean;
  requestedParent: { id: string; identifier: string | null } | null;
  effectiveParent: { id: string; identifier: string | null } | null;
}

export interface IssueAssigneeAdapterOverrides {
  adapterConfig?: Record<string, unknown>;
  useProjectWorkspace?: boolean;
}

export type DocumentFormat = "markdown";

export interface IssueDocumentSummary {
  id: string;
  companyId: string;
  issueId: string;
  key: string;
  title: string | null;
  format: DocumentFormat;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  updatedByAgentId: string | null;
  updatedByUserId: string | null;
  lockedAt: Date | null;
  lockedByAgentId: string | null;
  lockedByUserId: string | null;
  sourceTrust?: SourceTrustMetadata | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IssueDocument extends IssueDocumentSummary {
  body: string;
}

/** Unreadable or nonexistent tasks are omitted. A readable task without the key has document: null. */
export interface IssueDocumentBatch {
  key: string;
  items: Array<{ issueId: string; document: IssueDocument | IssueDocumentSummary | null }>;
}

export interface DocumentRevision {
  id: string;
  companyId: string;
  documentId: string;
  issueId: string;
  key: string;
  revisionNumber: number;
  title: string | null;
  format: DocumentFormat;
  body: string;
  changeSummary: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  contributorUserIds?: string[] | null;
  /** Writer provenance; reading a revision does not grant access to the run. */
  createdByRunId?: string | null;
  createdAt: Date;
}

export interface ExactDocumentRevision extends DocumentRevision {
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  isLatest: boolean;
}

export interface LegacyPlanDocument {
  key: "plan";
  body: string;
  source: "issue_description";
}

export type AcceptedPlanDecompositionStatus = "in_flight" | "completed";

export interface AcceptedPlanDecompositionChild {
  projectId?: string | null;
  projectWorkspaceId?: string | null;
  goalId?: string | null;
  blockedByIssueIds?: string[];
  title: string;
  description?: string | null;
  status: IssueStatus;
  workMode: IssueWorkMode;
  harnessKind?: IssueHarnessKind | null;
  priority: IssuePriority;
  reviewPolicy?: IssueReviewPolicy | null;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
  requestDepth?: number;
  billingCode?: string | null;
  assigneeAdapterOverrides?: IssueAssigneeAdapterOverrides | null;
  executionPolicy?: IssueExecutionPolicy | null;
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: string | null;
  executionWorkspaceSettings?: IssueExecutionWorkspaceSettings | null;
  labelIds?: string[];
  acceptanceCriteria?: string[];
  blockParentUntilDone?: boolean;
}

export interface AcceptedPlanDecomposition {
  id: string;
  companyId: string;
  sourceIssueId: string;
  acceptedPlanRevisionId: string;
  acceptedInteractionId: string | null;
  status: AcceptedPlanDecompositionStatus;
  requestFingerprint: string;
  requestedChildCount: number;
  childIssueIds: string[];
  ownerAgentId: string | null;
  ownerUserId: string | null;
  ownerRunId: string | null;
  completedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface AcceptedPlanDecompositionResult {
  decomposition: AcceptedPlanDecomposition;
  childIssueIds: string[];
  newlyCreatedChildIssueIds: string[];
}

export interface AcceptedPlanDecompositionChildIssue {
  id: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  priority: IssuePriority;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
}

export interface AcceptedPlanDecompositionSummary extends AcceptedPlanDecomposition {
  acceptedPlanRevisionNumber: number | null;
  childIssues: AcceptedPlanDecompositionChildIssue[];
}

export interface IssueRelationIssueSummary {
  displayStatus?: IssueDisplayStatus;
  id: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  priority: IssuePriority;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  terminalBlockers?: IssueRelationIssueSummary[];
  activeRecoveryAction?: IssueRecoveryAction | null;
  scheduledRetry?: IssueScheduledRetry | null;
}

export type IssueBlockerDiagnosticFlag =
  | "done_but_blocking"
  | "cancelled_blocker_in_set"
  | "workspace_finalize_pending";

export interface IssueBlockerDiagnosticIssueSummary {
  id: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  priority: IssuePriority;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
}

export interface IssueBlockerDiagnosticNode extends IssueBlockerDiagnosticIssueSummary {
  isUnresolved: boolean;
  isDependencyReady: boolean;
  isPendingFinalize: boolean;
  flags: IssueBlockerDiagnosticFlag[];
}

export interface IssueBlockerDiagnosticsReadiness {
  allBlockersDone: boolean;
  isDependencyReady: boolean;
  unresolvedBlockerCount: number;
  pendingFinalizeBlockerCount: number;
}

export interface IssueBlockerDiagnosticsResponse {
  issue: IssueBlockerDiagnosticIssueSummary;
  diagnosis: string | null;
  readiness: IssueBlockerDiagnosticsReadiness | null;
  blockers: IssueBlockerDiagnosticNode[];
  omittedUnauthorizedBlockerCount: number | null;
  truncated: boolean;
  caps: {
    maxBlockers: number;
  };
}

export type IssueWakeDiagnosticWakeFailureClass = "failed" | "cancelled" | "skipped";

export interface IssueWakeDiagnosticWakeRequest {
  kind: "wake_request";
  agentId: string | null;
  source: string;
  reason: string | null;
  status: string;
  coalescedCount: number;
  runId: string | null;
  requestedAt: string;
  claimedAt: string | null;
  finishedAt: string | null;
  failureClass: IssueWakeDiagnosticWakeFailureClass | null;
}

export interface IssueWakeDiagnosticActivityRecord {
  kind: "activity";
  action: string;
  entityType: string;
  agentId: string | null;
  runId: string | null;
  createdAt: string;
  source: string | null;
  requestedReason: string | null;
  previousReason: string | null;
  rootIssueId: string | null;
  holdId: string | null;
  summary: string;
}

export type IssueWakeDiagnosticEvent =
  | IssueWakeDiagnosticWakeRequest
  | IssueWakeDiagnosticActivityRecord;

export interface IssueWakeDiagnosticsResponse {
  issue: IssueBlockerDiagnosticIssueSummary;
  diagnosis: string | null;
  likelyReason: string | null;
  events: IssueWakeDiagnosticEvent[];
  wakeRequestCount: number;
  activityRecordCount: number;
  truncated: boolean;
  truncatedSections: {
    wakeRequests: boolean;
    activityRecords: boolean;
  };
  caps: {
    maxWakeRequests: number;
    maxActivityRecords: number;
    lookbackDays: number;
  };
}

export interface IssueSubtreeDiagnosticNode {
  issue: IssueBlockerDiagnosticIssueSummary;
  parentId: string | null;
  depth: number;
  diagnosis: string | null;
  likelyReason: string | null;
  blockers: IssueBlockerDiagnosticNode[];
  blockerReadiness: IssueBlockerDiagnosticsReadiness | null;
  omittedUnauthorizedBlockerCount: number | null;
  wakeEvents: IssueWakeDiagnosticEvent[];
  wakeRequestCount: number;
  activityRecordCount: number;
  truncated: boolean;
  truncatedSections: {
    blockers: boolean;
    wakeRequests: boolean;
    activityRecords: boolean;
  };
}

export type IssueSubtreeDiagnosticEdge =
  | {
    kind: "parent";
    fromIssueId: string;
    toIssueId: string;
    timestamp: string | null;
  }
  | {
    kind: "blocks";
    fromIssueId: string;
    toIssueId: string;
    timestamp: string | null;
  }
  | {
    kind: "wake_request";
    issueId: string;
    agentId: string | null;
    reason: string | null;
    status: string;
    timestamp: string;
  }
  | {
    kind: "activity";
    issueId: string;
    action: string;
    timestamp: string;
  };

export interface IssueSubtreeDiagnosticsResponse {
  issue: IssueBlockerDiagnosticIssueSummary;
  diagnosis: string | null;
  likelyReason: string | null;
  nodes: IssueSubtreeDiagnosticNode[];
  edges: IssueSubtreeDiagnosticEdge[];
  nodeCount: number;
  omittedUnauthorizedNodeCount: number | null;
  truncated: boolean;
  truncatedSections: {
    nodes: boolean;
    depth: boolean;
    blockers: boolean;
    wakeRequests: boolean;
    activityRecords: boolean;
  };
  caps: {
    maxDepth: number;
    maxNodes: number;
    maxBlockersPerNode: number;
    maxWakeRequestsPerNode: number;
    maxActivityRecordsPerNode: number;
    lookbackDays: number;
  };
}

export type IssueBlockerAttentionState = "none" | "covered" | "stalled" | "needs_attention";

export type IssueBlockerAttentionReason =
  | "active_child"
  | "active_dependency"
  | "stalled_review"
  | "attention_required"
  | null;

export interface IssueBlockerAttentionIssueSummary {
  id: string;
  identifier: string | null;
  title: string;
}

export interface IssueBlockerAttention {
  state: IssueBlockerAttentionState;
  reason: IssueBlockerAttentionReason;
  unresolvedBlockerCount: number;
  coveredBlockerCount: number;
  stalledBlockerCount: number;
  attentionBlockerCount: number;
  pendingFinalizeBlockerIssueIds?: string[];
  sampleBlockerIdentifier: string | null;
  sampleStalledBlockerIdentifier: string | null;
  /** True when a blocker or one of its open descendants is actively progressing. */
  blockingTreeLive?: boolean;
  /** The direct blocker whose chain contains the sampled terminal blocker. */
  directBlockerIssueId?: string | null;
  /** The sampled blocker that requires action, rather than the blocked root. */
  terminalBlockerIssueId?: string | null;
  /** Link-ready details for the sampled blocker, including non-terminal intermediate nodes. */
  terminalBlocker?: IssueBlockerAttentionIssueSummary | null;
}

export type IssueReviewAttentionState = "none" | "covered" | "stalled";

export type IssueReviewAttentionPathKind =
  | "execution_participant"
  | "interaction"
  | "approval"
  | "monitor"
  | "external_response"
  | "human_reviewer"
  | "active_run"
  | "queued_wake"
  | "recovery";

export interface IssueReviewAttentionPath {
  kind: IssueReviewAttentionPathKind;
  label: string;
  responder: string | null;
  since: string | null;
  ref: string | null;
}

export interface IssueReviewAttention {
  state: IssueReviewAttentionState;
  paths: IssueReviewAttentionPath[];
  reason: string | null;
}

export type StalledReviewDecisionAction = "approve" | "request_changes" | "send_back";

export interface StalledReviewDecisionResponse {
  issue: Issue;
  action: StalledReviewDecisionAction;
  comment: IssueComment | null;
  wakeQueued: boolean;
}

export type IssueInboxAttentionKind = "blocked";

export type IssueBlockedInboxState =
  | "needs_attention"
  | "awaiting_decision"
  | "external_wait"
  | "recovery_open"
  | "missing_disposition";

export type IssueBlockedInboxSeverity = "critical" | "high" | "medium" | "low";

export type IssueBlockedInboxReason =
  | "blocked_by_unassigned_issue"
  | "blocked_by_assigned_backlog_issue"
  | "blocked_by_uninvokable_assignee"
  | "blocked_by_cancelled_issue"
  | "blocked_chain_stalled"
  | "invalid_review_participant"
  | "in_review_without_action_path"
  | "missing_successful_run_disposition"
  | "pending_board_decision"
  | "pending_user_decision"
  | "external_owner_action"
  | "open_recovery_issue";

export type IssueBlockedInboxOwnerType = "agent" | "user" | "board" | "external" | "unknown";

export interface IssueBlockedInboxIssueRef {
  id: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  priority: IssuePriority;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
}

export interface IssueBlockedInboxOwner {
  type: IssueBlockedInboxOwnerType;
  agentId: string | null;
  userId: string | null;
  label: string | null;
}

export interface IssueBlockedInboxAction {
  label: string;
  detail: string | null;
}

export interface IssueBlockedInboxAttention {
  kind: IssueInboxAttentionKind;
  state: IssueBlockedInboxState;
  reason: IssueBlockedInboxReason;
  severity: IssueBlockedInboxSeverity;
  stoppedSinceAt: string | null;
  owner: IssueBlockedInboxOwner;
  action: IssueBlockedInboxAction;
  sourceIssue: IssueBlockedInboxIssueRef | null;
  leafIssue: IssueBlockedInboxIssueRef | null;
  recoveryIssue: IssueBlockedInboxIssueRef | null;
  approvalId: string | null;
  interactionId: string | null;
  sampleIssueIdentifier: string | null;
  redaction: {
    externalDetailsRedacted: boolean;
    secretFieldsOmitted: true;
  };
}

export type IssueUnblockOwner = { agentId: string } | { userId: string } | "board";

export interface IssueUnblockDescriptor {
  owner: IssueUnblockOwner;
  action: string;
}

/** Wake context of `issue_blocker_stalled`: the stalled issue and the recovery action it waits on. */
export interface IssueBlockerStalledWakeContext {
  stalledIssueId: string;
  stalledIssueIdentifier: string | null;
  stalledIssueTitle: string;
  stalledIssueStatus: string;
  relation: IssueBlockerStallRelation;
  recoveryAction: {
    id: string;
    kind: string;
    cause: string;
    status: string;
    ownerType: string;
    nextAction: string;
  };
}

export interface IssueRecoveryAction {
  /** Read-only activity of the exact native run named by the wake policy. */
  nativeRunActivity?: {
    runId: string;
    status: "queued" | "running";
    workspaceOperationId: string | null;
  } | null;
  id: string;
  companyId: string;
  sourceIssueId: string;
  recoveryIssueId: string | null;
  kind: IssueRecoveryActionKind;
  status: IssueRecoveryActionStatus;
  ownerType: IssueRecoveryActionOwnerType;
  ownerAgentId: string | null;
  ownerUserId: string | null;
  previousOwnerAgentId: string | null;
  returnOwnerAgentId: string | null;
  cause: string;
  fingerprint: string;
  evidence: Record<string, unknown>;
  nextAction: string;
  wakePolicy: Record<string, unknown> | null;
  monitorPolicy: Record<string, unknown> | null;
  attemptCount: number;
  maxAttempts: number | null;
  timeoutAt: Date | string | null;
  lastAttemptAt: Date | string | null;
  outcome: IssueRecoveryActionOutcome | null;
  resolutionNote: string | null;
  resolvedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export type SuccessfulRunHandoffStateKind = "required" | "resolved" | "escalated";

export interface SuccessfulRunHandoffState {
  state: SuccessfulRunHandoffStateKind;
  required: boolean;
  hasLiveContinuation: boolean;
  liveRunId?: string | null;
  sourceRunId: string | null;
  correctiveRunId: string | null;
  assigneeAgentId: string | null;
  detectedProgressSummary: string | null;
  createdAt: Date | string | null;
}

export type IssueScheduledRetryStatus = "scheduled_retry" | "queued" | "running" | "cancelled";

export interface IssueScheduledRetry {
  runId: string;
  status: IssueScheduledRetryStatus;
  agentId: string;
  agentName: string | null;
  retryOfRunId: string | null;
  scheduledRetryAt: Date | string | null;
  scheduledRetryAttempt: number;
  scheduledRetryReason: string | null;
  retryExhaustedReason?: string | null;
  error?: string | null;
  errorCode?: string | null;
}

export type IssueRetryNowOutcome =
  | "promoted"
  | "already_promoted"
  | "waiting"
  | "no_scheduled_retry"
  | "gate_suppressed";

export interface IssueRetryNowResponse {
  outcome: IssueRetryNowOutcome;
  message: string;
  scheduledRetry: IssueScheduledRetry | null;
}

export interface IssueRelation {
  id: string;
  companyId: string;
  issueId: string;
  relatedIssueId: string;
  type: "blocks";
  relatedIssue: IssueRelationIssueSummary;
}

export interface IssueReferenceSource {
  kind: IssueReferenceSourceKind;
  sourceRecordId: string | null;
  label: string;
  matchedText: string | null;
}

export interface IssueRelatedWorkItem {
  issue: IssueRelationIssueSummary;
  mentionCount: number;
  sources: IssueReferenceSource[];
}

export interface IssueRelatedWorkSummary {
  outbound: IssueRelatedWorkItem[];
  inbound: IssueRelatedWorkItem[];
}

export interface IssueExecutionStagePrincipal {
  type: "agent" | "user";
  agentId?: string | null;
  userId?: string | null;
}

export interface IssueExecutionStageParticipant extends IssueExecutionStagePrincipal {
  id: string;
}

export interface IssueExecutionStage {
  id: string;
  type: IssueExecutionStageType;
  approvalsNeeded: 1;
  participants: IssueExecutionStageParticipant[];
}

/** A pull/merge request whose change state gates scheduled monitor wakes. */
export interface IssueExecutionMonitorTarget {
  forge: IssueExecutionMonitorForge;
  /** `owner/name`, or `group/sub/project` on GitLab. */
  repo: string;
  /** Pull request number, or merge request IID on GitLab. */
  pr: number;
  /** API root for GitHub/GitLab (defaulted) or site root for Forgejo (required). */
  baseUrl?: string | null;
}

/** What the change gate compares between scheduled checks. */
export interface MonitorTargetFingerprint {
  head: string | null;
  state: "open" | "merged" | "closed";
  ci: "none" | "pending" | "success" | "failure";
  reviews: number;
  base: string | null;
}

export interface IssueExecutionMonitorPolicy {
  nextCheckAt: string;
  notes: string | null;
  scheduledBy: IssueMonitorScheduledBy;
  kind?: IssueExecutionMonitorKind | null;
  serviceName?: string | null;
  externalRef?: string | null;
  timeoutAt?: string | null;
  maxAttempts?: number | null;
  recoveryPolicy?: IssueExecutionMonitorRecoveryPolicy | null;
  /** When set, scheduled checks skip the wake while every target is unchanged. */
  targets?: IssueExecutionMonitorTarget[] | null;
}

export interface RequiredQualityReview {
  version: 1;
  /** Named outputs whose exact versions require a human quality verdict. */
  deliverables: Array<{ key: string; label: string }>;
}

export interface QualityReviewBinding {
  key: string;
  /** Server-stamped fingerprint; input values are never trusted. */
  requirementHash?: string;
}

export interface IssueExecutionPolicy {
  mode: IssueExecutionPolicyMode;
  requiredQualityReview?: RequiredQualityReview;
  commentRequired: boolean;
  stages: IssueExecutionStage[];
  monitor?: IssueExecutionMonitorPolicy | null;
  reviewPreset?: LowTrustReviewPresetPolicy;
  authorizationPolicy?: TrustAuthorizationPolicy;
  /**
   * Maximum consecutive agent-initiated changes-requested rounds before the
   * pending stage escalates to the responsible human. Null uses the server
   * default. Human decisions reset the round counter.
   */
  maxReviewRounds?: number | null;
}

export interface IssueExecutionMonitorState {
  status: IssueExecutionMonitorStateStatus;
  nextCheckAt: string | null;
  lastTriggeredAt: string | null;
  attemptCount: number;
  notes: string | null;
  scheduledBy: IssueMonitorScheduledBy | null;
  kind?: IssueExecutionMonitorKind | null;
  serviceName?: string | null;
  externalRef?: string | null;
  timeoutAt?: string | null;
  maxAttempts?: number | null;
  recoveryPolicy?: IssueExecutionMonitorRecoveryPolicy | null;
  clearedAt: string | null;
  clearReason: IssueExecutionMonitorClearReason | null;
  /** Target fingerprints from the last check that woke the agent, keyed by target. */
  changeSnapshot?: Record<string, MonitorTargetFingerprint> | null;
  /** When the current nextCheckAt was set; anchors the interval reused after a skip. */
  scheduledAt?: string | null;
}

export interface IssueReviewRequest {
  instructions: string;
}

export interface IssueExecutionState {
  status: IssueExecutionStateStatus;
  currentStageId: string | null;
  /** Unique token minted each time a stage enters pending (or changes active participant). */
  currentStageAttemptId?: string | null;
  currentStageIndex: number | null;
  currentStageType: IssueExecutionStageType | null;
  currentParticipant: IssueExecutionStagePrincipal | null;
  returnAssignee: IssueExecutionStagePrincipal | null;
  reviewRequest: IssueReviewRequest | null;
  completedStageIds: string[];
  lastDecisionId: string | null;
  lastDecisionOutcome: IssueExecutionDecisionOutcome | null;
  monitor?: IssueExecutionMonitorState | null;
  /** Consecutive agent-initiated changes-requested rounds on the current stage. */
  changesRequestedCount?: number;
}

export interface IssueExecutionDecision {
  id: string;
  companyId: string;
  issueId: string;
  stageId: string;
  stageType: IssueExecutionStageType;
  actorAgentId: string | null;
  actorUserId: string | null;
  outcome: IssueExecutionDecisionOutcome;
  body: string;
  createdByRunId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type IssueWatchdogStatus = "active" | "disabled";

export interface IssueWatchdogSummary {
  id: string;
  companyId: string;
  issueId: string;
  watchdogAgentId: string;
  instructions: string | null;
  status: IssueWatchdogStatus;
  watchdogIssueId: string | null;
  lastObservedFingerprint: string | null;
  lastReviewedFingerprint: string | null;
  lastTriggeredAt: Date | null;
  lastCompletedAt: Date | null;
  triggerCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface IssueWatchdog extends IssueWatchdogSummary {
  createdByAgentId: string | null;
  createdByUserId: string | null;
  createdByRunId: string | null;
  updatedByAgentId: string | null;
  updatedByUserId: string | null;
  updatedByRunId: string | null;
}

export interface IssueChangeReceiptEntry {
  from: unknown;
  to: unknown;
  updated?: true;
}

export type IssueChanges = Record<string, IssueChangeReceiptEntry>;

export type IssueSummary = Pick<
  Issue,
  "id" | "companyId" | "title" | "identifier" | "status" | "displayStatus" | "updatedAt"
> & {
  externalConversationState: "active" | "waiting" | null;
  /** Present for blocked tasks so summary views resolve the same status glyph as detail views. */
  blockerAttention?: IssueBlockerAttention;
  /** Navigation-only projection. Counts include only readable direct children. */
  parentId?: string | null;
  /** Viewer participates under the Mine rule, regardless of inbox archive state. Navigation only. */
  isParticipantForMe?: boolean;
  /**
   * Viewer participates, opened the task, or started the manual routine run
   * that created it. Gates Recents without adding the task to Mine. Navigation only.
   */
  isRecentEligibleForMe?: boolean;
  isArchivedForMe?: boolean;
  isUnreadForMe?: boolean;
  subtaskCount?: number;
  unreadSubtaskCount?: number;
};

export interface Issue {
  /** Number of posted, non-deleted comments when includeCommentCount=true is requested. */
  commentCount?: number;
  /** Read-only status for task presentation; never use it for execution admission. */
  displayStatus?: IssueDisplayStatus;
  /** Collection projections omit task bodies and cannot seed the detail cache. */
  listProjection?: "index" | "rows";
  statusVersion?: number;
  /** True only while the title is the provisional slice of the initial prompt. */
  titleNeedsGeneration?: boolean;
  conversationAgentId?: string | null;
  conversationAgentStatus?: import("../constants.js").AgentStatus | null;
  conversationUserId?: string | null;
  conversationProjectId?: string | null;
  /** Server-owned Slack lifecycle projection; not writable through task updates. */
  externalConversationState?: "active" | "waiting" | null;
  /** External chat provider when this task originated from a chat channel (e.g. slack, telegram, github). */
  externalChannelProvider?: import("./chat-channels.js").ChatProvider | null;
  conversationState?: "active" | "waiting" | null;
  conversationSessionGeneration?: number;
  conversationBoundaryCommentId?: string | null;
  activeRun?: { id: string; status: string; agentId: string; invocationSource: string;
    triggerDetail: string | null; startedAt: Date | string | null; finishedAt: Date | string | null;
    createdAt: Date | string; execution?: ExecutionProjection } | null;
  id: string;
  companyId: string;
  projectId: string | null;
  channelId?: string | null;
  /** Resolved from channels when channelId is present and accessible to the caller. */
  channelPath?: string | null;
  projectWorkspaceId: string | null;
  goalId: string | null;
  parentId: string | null;
  /** Present on current API responses; optional for compatibility with older plugin payloads. */
  visibility?: IssueVisibility;
  privacyRootIssueId?: string | null;
  /** Immediate task from which private access flows downward, including chat handoffs. */
  privacyParentIssueId?: string | null;
  ancestors?: IssueAncestor[];
  /** Detail responses only: access-checked creation provenance, or null. */
  createdFrom?: IssueCreationSource | null;
  /** Create/update responses only: present when the requested parent was not used as-is. */
  parentAdjusted?: IssueParentAdjustment | null;
  title: string;
  description: string | null;
  descriptionTruncated?: boolean;
  status: IssueStatus;
  scope?: IssueScope;
  workMode: IssueWorkMode;
  priority: IssuePriority;
  reviewPolicy: IssueReviewPolicy | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  checkoutRunId: string | null;
  executionRunId: string | null;
  executionAgentNameKey: string | null;
  executionLockedAt: Date | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  createdByProfile?: string | null;
  responsibleUserId: string | null;
  kvLabels?: Record<string, string>;
  schemaBlocks?: SchemaBlock[];
  resultSchemaRef?: string | null;
  claimEpoch?: number;
  claimHolderAgentId?: string | null;
  claimHolderUserId?: string | null;
  claimHolderProfile?: string | null;
  claimLeasedAt?: Date | string | null;
  claimLeaseExpiresAt?: Date | string | null;
  claimAttemptCount?: number;
  issueNumber: number | null;
  identifier: string | null;
  originKind?: IssueOriginKind;
  originId?: string | null;
  originRunId?: string | null;
  /** Audit-only: the task whose work created this one. Set by the server; not hierarchy. */
  originIssueId?: string | null;
  originIdentityContextId?: string | null;
  continuationIdentityContextId?: string | null;
  originFingerprint?: string | null;
  requestDepth: number;
  billingCode: string | null;
  assigneeAdapterOverrides: IssueAssigneeAdapterOverrides | null;
  executionPolicy?: IssueExecutionPolicy | null;
  executionState?: IssueExecutionState | null;
  monitorNextCheckAt?: Date | null;
  monitorLastTriggeredAt?: Date | null;
  monitorAttemptCount?: number;
  monitorNotes?: string | null;
  monitorScheduledBy?: IssueMonitorScheduledBy | null;
  workspaceBindingRevision?: number;
  workspaceSelection?: TaskWorkspaceIntent | null;
  workspacePendingSelection?: TaskWorkspacePendingSelection | null;
  executionWorkspaceId: string | null;
  executionWorkspacePreference: string | null;
  executionWorkspaceSettings: IssueExecutionWorkspaceSettings | null;
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  hiddenAt: Date | null;
  sourceTrust?: SourceTrustMetadata | null;
  labelIds?: string[];
  labels?: IssueLabel[];
  blockedBy?: IssueRelationIssueSummary[];
  blocks?: IssueRelationIssueSummary[];
  blockerAttention?: IssueBlockerAttention;
  reviewAttention?: IssueReviewAttention;
  blockedInboxAttention?: IssueBlockedInboxAttention | null;
  taskGroup?: TaskGroup;
  taskGroupReason?: string;
  unblockDescriptor?: IssueUnblockDescriptor | null;
  blockedTransitionAt?: Date | null;
  blockedOwnerNotifiedAt?: Date | null;
  activeRecoveryAction?: IssueRecoveryAction | null;
  /** Children and blockers stalled on a recovery action that needs the board (issue detail only). */
  stalledDependencies?: IssueBlockerStalledWakeContext[];
  successfulRunHandoff?: SuccessfulRunHandoffState | null;
  executionBlocker?: ExecutionBlocker | null;
  interruption?: TaskInterruptionPresentation | null;
  watchdog?: IssueWatchdogSummary | null;
  scheduledRetry?: IssueScheduledRetry | null;
  liveDescendantCount?: number;
  /** Descendants whose run started; excludes runs still waiting for an agent slot. */
  runningDescendantCount?: number;
  relatedWork?: IssueRelatedWorkSummary;
  referencedIssueIdentifiers?: string[];
  planDocument?: IssueDocument | null;
  documentSummaries?: IssueDocumentSummary[];
  legacyPlanDocument?: LegacyPlanDocument | null;
  project?: Project | null;
  goal?: Goal | null;
  currentExecutionWorkspace?: ExecutionWorkspace | null;
  workProducts?: IssueWorkProduct[];
  /** Present when this task is the durable counterpart of an external chat conversation. */
  externalChannelBinding?: import("./chat-channels.js").ExternalChannelBindingSummary | null;
  mentionedProjects?: Project[];
  myLastTouchAt?: Date | null;
  lastExternalCommentAt?: Date | null;
  lastActivityAt?: Date | null;
  isUnreadForMe?: boolean;
  unreadMessageCount?: number;
  isArchivedForMe?: boolean;
  archivedAt?: Date | null;
  archivedByActorType?: "user" | "agent" | null;
  archivedByAgentId?: string | null;
  archivedByRunId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type IssueInboxArchiveFilter = "include" | "archived";

export type CompactIssue = Pick<
  Issue,
  | "listProjection"
  | "externalConversationState"
  | "externalChannelProvider"
  | "id"
  | "companyId"
  | "projectId"
  | "projectWorkspaceId"
  | "goalId"
  | "parentId"
  | "visibility"
  | "privacyRootIssueId"
  | "title"
  | "description"
  | "displayStatus"
  | "status"
  | "scope"
  | "workMode"
  | "priority"
  | "reviewPolicy"
  | "assigneeAgentId"
  | "assigneeUserId"
  | "checkoutRunId"
  | "executionRunId"
  | "executionAgentNameKey"
  | "executionLockedAt"
  | "createdByAgentId"
  | "createdByUserId"
  | "issueNumber"
  | "identifier"
  | "originKind"
  | "originId"
  | "originRunId"
  | "requestDepth"
  | "billingCode"
  | "executionWorkspaceId"
  | "startedAt"
  | "completedAt"
  | "cancelledAt"
  | "createdAt"
  | "updatedAt"
> & {
  interruption?: TaskInterruptionPresentation | null;
  labelIds?: string[];
  labels?: IssueLabel[];
  blockedBy?: IssueRelationIssueSummary[];
  blockerAttention?: IssueBlockerAttention;
  reviewAttention?: IssueReviewAttention;
  blockedInboxAttention?: IssueBlockedInboxAttention | null;
  taskGroup?: TaskGroup;
  taskGroupReason?: string;
  scheduledRetry?: IssueScheduledRetry | null;
  liveDescendantCount?: number;
  /** Descendants whose run started; excludes runs still waiting for an agent slot. */
  runningDescendantCount?: number;
  myLastTouchAt?: Date | null;
  lastExternalCommentAt?: Date | null;
  lastActivityAt?: Date | null;
  isUnreadForMe?: boolean;
  isArchivedForMe?: boolean;
  archivedAt?: Date | null;
  archivedByActorType?: "user" | "agent" | null;
  archivedByAgentId?: string | null;
  archivedByRunId?: string | null;
  activeRecoveryAction: IssueRecoveryAction | null;
  successfulRunHandoff: SuccessfulRunHandoffState | null;
};

/**
 * Where a comment's derived (non-stored-author) agent attribution came from,
 * in descending confidence:
 * - `run_id`: comment carries a `createdByRunId`/`derivedCreatedByRunId` whose
 *   run resolves directly to an agent (lossless).
 * - `run_log_comment_post`: a run log within the comment window contains the
 *   `comment id: {id}` post marker (lossless: the run recorded posting it).
 *
 * Only lossless signals are used. Pure run-window timing overlap is NOT a
 * source — it cannot distinguish an agent comment from a human board comment
 * that coincided with a run (Option A).
 */
export type IssueCommentDerivedAuthorSource =
  | "run_id"
  | "run_log_comment_post";

export interface IssueCommentReferencedAttachment {
  id: string;
  contentType: string;
  byteSize: number;
  originalFilename: string | null;
  contentPath: string;
  openPath: string;
  downloadPath: string;
}

export interface IssueComment {
  clientRequestId?: string | null;
  replyToCommentId?: string | null;
  reactions?: CommentReaction[];
  /**
   * Server-resolved metadata for `/api/attachments/<id>/content` and
   * `/api/assets/<id>/content` links inside `body` that the requesting actor
   * is authorized to read (including cross-task and record attachments).
   */
  referencedAttachments?: IssueCommentReferencedAttachment[];
  conversationSessionGeneration?: number | null;
  conversationSessionStartedAt?: Date | null;
  id: string;
  companyId: string;
  issueId: string;
  authorType: IssueCommentAuthorType;
  /** Server-generated receipt provenance; not writable by comment callers. */
  origin?: "comment" | "fast_response";
  fastResponseRequestId?: string | null;
  /** Server-derived source comment that triggered this fast-response receipt, if any. */
  fastResponseSourceCommentId?: string | null;
  authorAgentId: string | null;
  authorUserId: string | null;
  /** Responsible user attribution. Legacy and plugin-provided comment values may omit it. */
  onBehalfOfUserId?: string | null;
  createdByRunId?: string | null;
  derivedAuthorAgentId?: string | null;
  derivedCreatedByRunId?: string | null;
  derivedAuthorSource?: IssueCommentDerivedAuthorSource | null;
  body: string;
  presentation: IssueCommentPresentation | null;
  metadata: IssueCommentMetadata | null;
  deletedAt?: Date | null;
  deletedByType?: "agent" | "user" | null;
  deletedByAgentId?: string | null;
  deletedByUserId?: string | null;
  deletedByRunId?: string | null;
  undoneAt?: Date | null;
  undoneRunId?: string | null;
  actorProfile?: string | null;
  kvLabels?: Record<string, string>;
  schemaBlocks?: SchemaBlock[];
  sourceTrust?: SourceTrustMetadata | null;
  followUpRequested?: boolean;
  /**
   * Server-derived and read-only: the user's message asked the assignee's
   * native command (Google Antigravity's `/swarm`), as recorded by the server
   * when it accepted the request. Never taken from comment text or metadata.
   */
  nativeCommand?: "swarm";
  createdAt: Date;
  updatedAt: Date;
}

export type IssueQueuedCommentProtocol = "paperclip_runner_v1" | "legacy";
export type IssueQueuedCommentQueueState = "deferred" | "queued";
export type IssueQueuedCommentSteeringDisposition =
  | "available"
  | "unsupported"
  | "temporarily_unavailable";

export interface IssueQueuedCommentEntry {
  /** Immutable response projected from its durable interaction receipt. */
  source?: {
    kind: "interaction";
    interactionId: string;
    interactionKind: string;
    requiresFreshSession?: boolean;
    /** Readable one-line status, such as "Declined: Slack connection". */
    summary?: string;
  };
  comment: IssueComment;
  position: number;
  canEdit: boolean;
  canDiscard: boolean;
}

/**
 * Authoritative projection of comments waiting to be delivered to an issue
 * run. `queueId` remains stable while a deferred wake is promoted to a queued
 * run. `revision` is opaque and must be echoed by queue mutations so a stale
 * browser cannot overwrite newer queue content or ordering.
 */
export interface IssueQueuedCommentQueue {
  issueId: string;
  queueId: string | null;
  state: IssueQueuedCommentQueueState | null;
  /** The currently-running turn that can accept same-turn steering. */
  targetRunId: string | null;
  revision: string;
  protocol: IssueQueuedCommentProtocol;
  steeringDisposition: IssueQueuedCommentSteeringDisposition;
  entries: IssueQueuedCommentEntry[];
  /** Current admission condition for a saved user continuation. */
  executionWait?: { reason: string; message: string } | null;
  /**
   * Messages the target run's first provider turn takes: ones it already
   * sealed into that turn, and ones it will take while it is still starting
   * (for example while its sandbox boots). They are sent, not waiting for
   * Steer or Interrupt. Omitted when there are none.
   */
  firstTurnCommentIds?: string[];
}

interface IssueCommentMetadataRowBase {
  type: IssueCommentMetadataRowType;
  label?: string | null;
}

export interface IssueCommentMetadataTextRow extends IssueCommentMetadataRowBase {
  type: "text";
  text: string;
}

export interface IssueCommentMetadataCodeRow extends IssueCommentMetadataRowBase {
  type: "code";
  code: string;
  language?: string | null;
}

export interface IssueCommentMetadataKeyValueRow extends IssueCommentMetadataRowBase {
  type: "key_value";
  label: string;
  value: string;
}

export interface IssueCommentMetadataIssueLinkRow extends IssueCommentMetadataRowBase {
  type: "issue_link";
  issueId?: string | null;
  identifier?: string | null;
  title?: string | null;
}

export interface IssueCommentMetadataAgentLinkRow extends IssueCommentMetadataRowBase {
  type: "agent_link";
  agentId: string;
  name?: string | null;
}

export interface IssueCommentMetadataRunLinkRow extends IssueCommentMetadataRowBase {
  type: "run_link";
  runId: string;
  agentId?: string | null;
  title?: string | null;
}

export type IssueCommentMetadataRow =
  | IssueCommentMetadataTextRow
  | IssueCommentMetadataCodeRow
  | IssueCommentMetadataKeyValueRow
  | IssueCommentMetadataIssueLinkRow
  | IssueCommentMetadataAgentLinkRow
  | IssueCommentMetadataRunLinkRow;

export interface IssueCommentMetadataSection {
  title?: string | null;
  rows: IssueCommentMetadataRow[];
}

export interface MinichatContextParam {
  label: string;
  value: string;
  mono?: boolean;
}

export interface MinichatPageContextPayload {
  kind: MinichatContextKind;
  kindLabel: string;
  entityTitle: string;
  entityId?: string;
  pageUrl: string;
  documentCommentId?: string;
  params: MinichatContextParam[];
}

export interface IssueCommentMetadata {
  version: 1;
  duetReset?: { bindingId: string; generation: number; operatorId: string };
  onboardingWelcomeAgentId?: string;
  /** Informational UI navigation context attached from Minichat; untrusted, never grants authority. */
  pageContext?: MinichatPageContextPayload;
  chatMessage?: {
    sourceTaskId: string;
    sourceTaskIdentifier: string;
    sourceRunId: string;
    contentHash: string;
  };
  /** Producer-classified diagnostics; task interruption UI owns system repair. */
  recoveryResponsibility?: "system" | "user";
  /** Generated file-preparation receipt; presentation only, never authorization. */
  attachmentPreparation?: { attachmentId: string };
  /** Inbound channel attribution; never an authorization input. */
  sourceChannel?: ChatProvider;
  sourceRunId?: string | null;
  sourceIdentityContextId?: string | null;
  authorizationReason?: string | null;
  /** Display snapshot only. Retry authority comes from the current recovery action. */
  recovery?: {
    kind: "disposition_repair_escalated";
    actionId: string;
    attemptCount: number;
    maxAttempts: number;
    reason: string;
    assigneeAgentId: string | null;
  };
  sections: IssueCommentMetadataSection[];
}

export interface IssueCommentPresentation {
  kind: IssueCommentPresentationKind;
  tone: IssueCommentPresentationTone;
  title?: string | null;
  detailsDefaultOpen: boolean;
  density?: IssueCommentPresentationDensity;
}

export interface IssueThreadInteractionActorFields {
  createdByAgentId?: string | null;
  createdByUserId?: string | null;
  resolvedByAgentId?: string | null;
  resolvedByRunId?: string | null;
  resolvedByUserId?: string | null;
}

export interface SuggestedTaskDraft {
  clientKey: string;
  parentClientKey?: string | null;
  parentId?: string | null;
  title: string;
  description?: string | null;
  /** Persisted atomically as the new task's initial plan after acceptance. */
  initialPlan?: string | null;
  requiredQualityReview?: RequiredQualityReview;
  priority?: IssuePriority | null;
  workMode?: IssueWorkMode | null;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
  projectId?: string | null;
  goalId?: string | null;
  billingCode?: string | null;
  labels?: string[];
  hiddenInPreview?: boolean;
}

export interface SuggestTasksPayload {
  version: 1;
  defaultParentId?: string | null;
  tasks: SuggestedTaskDraft[];
}

export interface SuggestTasksResultCreatedTask {
  clientKey: string;
  issueId: string;
  identifier?: string | null;
  title?: string | null;
  parentIssueId?: string | null;
  parentIdentifier?: string | null;
}

export interface SuggestTasksResult {
  version: 1;
  outcome?: "skipped" | "withdrawn" | "issue_closed" | "addressee_deleted";
  reason?: string | null;
  createdTasks?: SuggestTasksResultCreatedTask[];
  skippedClientKeys?: string[];
  rejectionReason?: string | null;
}

/** Server-recorded task creation in a standing chat's current session. */
export interface ConversationTaskHandoff {
  id: string;
  issueId: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  assigneeAgentId?: string | null;
  createdAt: string;
  /** Last update timestamp of the linked task. */
  updatedAt?: string;
  /** Durable creation provenance; null for older or human-created handoffs. */
  sourceRunId: string | null;
  /** When present, the accepted suggestion already renders this task card. */
  suggestionInteractionId: string | null;
  /** The conversation reply that reported this task's latest completion, once the server
   * settled that completion delivery; null while it is still owed. */
  completionReportCommentId?: string | null;
  reportCommentIds?: string[];
  checkInCommentIds?: string[];
  reportingRunId?: string | null;
  /** "asked": this chat did not start the task or send it work, but the task asked the person something here. */
  origin?: "created" | "followed" | "asked";
  sentMessages?: { commentId: string; runId: string }[];
  sourceCommentId?: string | null;
  group?: TaskGroup;
  groupReason?: string;
}

export interface ConversationTaskHandoffPage {
  items: ConversationTaskHandoff[];
  nextCursor: string | null;
}

export interface ProjectChatTask {
  id: string;
  issueId: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  assigneeAgentId?: string | null;
  /** Set when a chat of this project works on a task that belongs to another project. */
  otherProjectName?: string | null;
  group?: TaskGroup;
  groupReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectChatTaskPage {
  items: ProjectChatTask[];
  nextCursor: string | null;
}

export interface ProjectChatLane {
  issueId: string;
  agentId: string;
  agentName: string;
  userId: string;
  userName: string | null;
  mine: boolean;
  working: boolean;
  needsRetry: boolean;
  pendingQuestions: number;
}

export interface ProjectChatTimelineEntry {
  id: string;
  kind: "message" | "question";
  laneId: string | null;
  author: { type: "user" | "agent"; id: string; name: string | null };
  recipient: { type: "user" | "agent" | "people"; id: string | null; name: string | null };
  body: string;
  replyTo: { id: string; authorName: string | null; excerpt: string } | null;
  attachments: Array<{ id: string; filename: string | null; contentType: string; contentPath: string }>;
  questionStatus?: string;
  createdAt: string;
}

export interface ProjectChatTimelinePage {
  lanes: ProjectChatLane[];
  entries: ProjectChatTimelineEntry[];
  nextCursor: string | null;
}

export interface AskUserQuestionsQuestionOption {
  id: string;
  label: string;
  description?: string | null;
  /**
   * When true, selecting this option reveals an inline free-text field instead
   * of acting as an inert choice. The typed answer is submitted as the
   * question's `otherText`. Author at most one free-text option per question and
   * do not add dead "I'll describe it" options that only duplicate the built-in
   * free-text affordance.
   */
  freeText?: boolean;
}

export interface AskUserQuestionsQuestion {
  id: string;
  prompt: string;
  helpText?: string | null;
  selectionMode: "single" | "multi";
  required?: boolean;
  /** False suppresses the legacy free-form fallback for closed select sets. */
  allowOther?: boolean;
  options: AskUserQuestionsQuestionOption[];
}

/**
 * Provider-neutral presentation retained when a live harness question has to
 * fall back to the durable issue interaction lifecycle. This intentionally
 * mirrors `paperclip.question_set.v1` without making the shared package depend
 * on a particular runner implementation.
 */
export interface PaperclipQuestionSetOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface PaperclipQuestionSetQuestion {
  id: string;
  header?: string;
  prompt: string;
  helpText?: string;
  required: boolean;
  answerMode: "single_select" | "multi_select" | "text";
  /** Editable starting text, never an implicit or submitted answer. Text mode only. */
  initialText?: string;
  options?: PaperclipQuestionSetOption[];
  customAnswer?: {
    enabled: boolean;
    label?: string;
    placeholder?: string;
  };
  textValidation?: {
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    inputType?: "text" | "number" | "integer";
    minimum?: number;
    maximum?: number;
  };
}

export interface PaperclipQuestionSetPayload {
  schema: "paperclip.question_set.v1";
  title?: string;
  description?: string;
  submitLabel?: string;
  questions: PaperclipQuestionSetQuestion[];
}

export interface AskUserQuestionsPayload {
  version: 1;
  title?: string | null;
  submitLabel?: string | null;
  supersedeOnUserComment?: boolean;
  questions: AskUserQuestionsQuestion[];
  /** Exact presentation for a recovered harness request. */
  questionSet?: PaperclipQuestionSetPayload;
  /** Correlates a recovered interaction with the live runtime request it replaces. */
  runtimeRequestId?: string | null;
}

export interface AskUserQuestionsAnswer {
  questionId: string;
  optionIds: string[];
  otherText?: string | null;
}

export interface AskUserQuestionsResult {
  /** Public search evidence for the owner of an onboarding chat. */
  workLookup?: { sources: string | null; name: string; domain: string };
  version: 1;
  outcome?: "skipped" | "withdrawn" | "issue_closed" | "addressee_deleted";
  reason?: string | null;
  answers: AskUserQuestionsAnswer[];
  cancelled?: true;
  cancellationReason?: string | null;
  expirationReason?: "superseded_by_comment" | "superseded_by_newer_interaction";
  commentId?: string | null;
  // Set with expirationReason "superseded_by_newer_interaction": the newer
  // sibling ask_user_questions that replaced this one (PAP-437).
  supersededByInteractionId?: string | null;
  summaryMarkdown?: string | null;
}

export interface RequestConfirmationIssueDocumentTarget {
  type: "issue_document";
  issueId?: string | null;
  documentId?: string | null;
  key: string;
  revisionId: string;
  revisionNumber?: number | null;
  label?: string | null;
  href?: string | null;
}

export interface RequestConfirmationCustomTarget {
  type: "custom";
  key: string;
  revisionId?: string | null;
  revisionNumber?: number | null;
  label?: string | null;
  href?: string | null;
}

/** An uploaded artifact's immutable bytes, independent of its display name. */
export interface RequestConfirmationIssueAttachmentTarget {
  type: "issue_attachment";
  issueId?: string | null;
  attachmentId: string;
  assetId: string;
  sha256: string;
  label?: string | null;
  href?: string | null;
}

export type RequestConfirmationTarget =
  | RequestConfirmationIssueDocumentTarget
  | RequestConfirmationIssueAttachmentTarget
  | RequestConfirmationCustomTarget;

/**
 * Enrichment block carried on a `request_confirmation` interaction when it gates
 * a write/destructive MCP tool call (PAP-13726 §D1). Its presence flips the feed
 * card into the dedicated tool-approval rendering (PAP-13745). Arguments are
 * redacted server-side before this reaches the client.
 */
export interface RequestConfirmationToolActionPayload {
  version: 1;
  actionRequestId: string;
  invocationId: string;
  toolName: string;
  toolDisplayName: string;
  connectionId: string | null;
  applicationId: string | null;
  appDisplayName: string | null;
  risk: "read" | "write" | "destructive";
  rememberActionScope?: string;
  previewMarkdown: string;
  argumentsSummaryJson: string;
  argumentsHash: string;
  /** Null for ordinary human reviews; explicit action deadlines still apply. */
  expiresAt: string | null;
}

export interface RequestConfirmationSecretProposalPayload {
  version: 1;
  proposalId: string;
  /** "secret" for a newly suggested company secret, "binding" (default for legacy rows) for binding an existing secret. */
  proposalKind?: "secret" | "binding";
  sourceSecretLabel: string;
  proposedKey?: string | null;
  proposedDescription?: string | null;
  configPath?: string | null;
  targetAgentId?: string | null;
  targetAgentName?: string | null;
  proposedByAgentId?: string | null;
  proposedByAgentName?: string | null;
  justification: string;
  expiresAt: string;
}

/**
 * Lifecycle status written back onto the resolved interaction once the operator
 * approves. `approve = run`, so the terminal states are executed/failed/expired —
 * never a bare "accepted".
 */
export interface RequestConfirmationToolActionResult {
  version: 1;
  rememberedAction?: boolean;
  status: "approved" | "executing" | "executed" | "failed" | "expired";
  errorCode?: string | null;
  errorMessage?: string | null;
  resultSummary?: string | null;
  resultHref?: string | null;
  updatedAt: string;
}

export interface RequestConfirmationSecretProposalResult {
  version: 1;
  status: "executed" | "failed" | "rejected" | "withdrawn" | "expired";
  errorCode?: string | null;
  updatedAt: string;
}

/**
 * Presentation metadata for a connection-authorization confirmation
 * (PAP-17835). The interaction kind and the server-addressed audience are
 * unchanged; this block only lets the card render "Connect your Gmail to
 * continue" and name the agent that is waiting, instead of parsing a magic
 * title string to work out what the card is about.
 */
export interface RequestConfirmationConnectionAuthorizationPayload {
  version: 1;
  /** Provider label for the copy, e.g. "Gmail". Never a secret name or ref. */
  providerName: string;
  /** The connection's display name, when it differs from the provider. */
  connectionName?: string | null;
  /** The agent whose work is blocked, for "<Agent> needs your <Provider> identity". */
  requestingAgentName?: string | null;
}

export type ConnectionIntentPhase = "requested" | "authorizing" | "needs_retry";

/**
 * Server-authored request for a responsible user to connect a first-party app.
 * It intentionally contains presentation-safe identifiers only; credentials and
 * authorization URLs are returned solely from addressed board endpoints.
 */
export interface ConnectionIntentPayload {
  /** Controller-created repair for a queued turn awaiting agent verification. */
  agentSetup?: true;
  /** Server-owned lifecycle operation whose selected account this card repairs. */
  agentSetupOperationId?: string;
  /** Human-selected audience for this OAuth draft; applied only at completion. */
  setupAccess?: { connectionId: string; access: "all_agents" | { agentIds: string[] } };
  /** Existing chat setup; the server derives the destination from these IDs. */
  savedSetup?: { endpointId: string; connectionId: string; action?: "enter_credentials" | "rotate_credentials" | "confirm_identity"; credentialRotation?: { previousId: string | null }; credentialEntry?: { previousGenerations: Record<string, string | null>; requireAll: boolean } };
  version: 1;
  /** Server-authored consent to a fixed set of tools on an existing connection. */
  accessRequest?: {
    connectionId: string;
    connectionName: string;
    tools: Array<{
      catalogEntryId: string;
      toolName: string;
      versionHash: string;
      permission: "allowed" | "ask_first";
    }>;
  };
  upstreamService?: { slug: string; name: string; selectionInteractionId?: string };
  /** AI authentication and inbox setup cannot be satisfied by tool credentials. */
  purpose?: "ai" | "channel";
  serviceSlug: string;
  serviceName: string;
  serviceLogoUrl?: string | null;
  serviceDarkLogoUrl?: string | null;
  requestingAgentId: string;
  requestingAgentName: string;
  phase: ConnectionIntentPhase;
}

export interface ConnectionIntentResult {
  version: 1;
  /** Server-authored next steps for the resumed agent. */
  instruction?: string;
  outcome: "connected" | "declined" | "superseded" | "expired";
  connectionId?: string | null;
  reason?: string | null;
  supersededByInteractionId?: string | null;
}

export interface RequestConfirmationPayload {
  projectGitAuthorization?: { version: 1; projectId: string };
  qualityReview?: QualityReviewBinding;
  version: 1;
  prompt: string;
  acceptLabel?: string | null;
  rejectLabel?: string | null;
  rejectRequiresReason?: boolean;
  rejectReasonLabel?: string | null;
  allowDeclineReason?: boolean;
  declineReasonPlaceholder?: string | null;
  detailsMarkdown?: string | null;
  supersedeOnUserComment?: boolean;
  target?: RequestConfirmationTarget | null;
  toolAction?: RequestConfirmationToolActionPayload;
  secretProposal?: RequestConfirmationSecretProposalPayload;
  connectionAuthorization?: RequestConfirmationConnectionAuthorizationPayload;
}

export interface RequestCheckboxConfirmationOption {
  id: string;
  label: string;
  description?: string | null;
}

export interface RequestCheckboxConfirmationPayload {
  version: 1;
  prompt: string;
  detailsMarkdown?: string | null;
  options: RequestCheckboxConfirmationOption[];
  defaultSelectedOptionIds?: string[];
  minSelected?: number;
  maxSelected?: number | null;
  acceptLabel?: string | null;
  rejectLabel?: string | null;
  rejectRequiresReason?: boolean;
  rejectReasonLabel?: string | null;
  allowDeclineReason?: boolean;
  declineReasonPlaceholder?: string | null;
  supersedeOnUserComment?: boolean;
  target?: RequestConfirmationTarget | null;
}

export type RequestItemVerdictValue = "approve" | "reject" | "defer";

export interface RequestItemVerdictsItem {
  qualityReview?: QualityReviewBinding;
  target?: RequestConfirmationTarget | null;
  id: string;
  label: string;
  description?: string | null;
  previewMarkdown?: string | null;
  href?: string | null;
  attachmentId?: string | null;
}

export interface RequestItemVerdictsPayload {
  version: 1;
  prompt: string;
  detailsMarkdown?: string | null;
  items: RequestItemVerdictsItem[];
  verdicts?: RequestItemVerdictValue[];
  requireReasonOn?: RequestItemVerdictValue[];
  reasonLabel?: string | null;
  allowBulkApprove?: boolean;
  supersedeOnUserComment?: boolean;
  target?: RequestConfirmationTarget | null;
}

export interface RequestDecisionViewPayload {
  version: 1;
  prompt: string;
  html: string;
  data?: Record<string, unknown> | null;
  media?: Record<string, string> | null;
  submitLabel?: string | null;
  cancelLabel?: string | null;
  requireDraft?: boolean;
  defaultHeight?: number | null;
  supersedeOnUserComment?: boolean;
  target?: RequestConfirmationTarget | null;
}

export interface RequestConfirmationResult {
  version: 1;
  outcome:
    | "accepted"
    | "rejected"
    | "superseded_by_comment"
    | "superseded_by_newer_request"
    | "stale_target"
    | "skipped"
    | "withdrawn"
    | "issue_closed"
    | "addressee_deleted";
  reason?: string | null;
  commentId?: string | null;
  supersededByInteractionId?: string | null;
  staleTarget?: RequestConfirmationTarget | null;
  resumeFailure?: {
    status: "retrying" | "needs_attention";
    errorCode: string | null;
    attempt: number;
    maxAttempts: number;
    runId?: string | null;
    retryRunId?: string | null;
    recoveryActionId?: string | null;
    updatedAt?: string | null;
  } | null;
  toolAction?: RequestConfirmationToolActionResult;
  secretProposal?: RequestConfirmationSecretProposalResult;
}

export interface RequestCheckboxConfirmationResult extends RequestConfirmationResult {
  selectedOptionIds?: string[];
}

export interface RequestItemVerdictsResultItem {
  id: string;
  verdict: RequestItemVerdictValue;
  reason?: string | null;
  resolvedByUserId?: string | null;
  resolvedByAgentId?: string | null;
  resolvedByRunId?: string | null;
  resolvedAt: Date | string;
  commentId?: string | null;
}

export interface RequestItemVerdictsResult {
  version: 1;
  outcome: "resolved" | "superseded_by_comment" | "stale_target" | "cancelled" | "skipped" | "withdrawn" | "issue_closed" | "addressee_deleted";
  reason?: string | null;
  complete: boolean;
  items: RequestItemVerdictsResultItem[];
  commentId?: string | null;
  staleTarget?: RequestConfirmationTarget | null;
}

export interface RequestDecisionViewResult {
  version: 1;
  outcome:
    | "submitted"
    | "cancelled"
    | "superseded_by_comment"
    | "superseded_by_newer_request"
    | "stale_target"
    | "skipped"
    | "withdrawn"
    | "issue_closed"
    | "addressee_deleted";
  value?: unknown;
  summary?: string | null;
  reason?: string | null;
  commentId?: string | null;
  supersededByInteractionId?: string | null;
  staleTarget?: RequestConfirmationTarget | null;
}

export interface IssueThreadInteractionBase extends IssueThreadInteractionActorFields {
  id: string;
  companyId: string;
  issueId: string;
  kind: IssueThreadInteractionKind;
  idempotencyKey?: string | null;
  originCommentIds?: string[];
  sourceCommentId?: string | null;
  sourceRunId?: string | null;
  sourceIdentityContextId?: string | null;
  addresseeAgentId?: string | null;
  addresseeUserId?: string | null;
  title?: string | null;
  summary?: string | null;
  status: IssueThreadInteractionStatus;
  continuationPolicy: IssueThreadInteractionContinuationPolicy;
  /** Read-time acceptance gate; omitted when no workspace preparation is pending. */
  acceptanceBlocker?: "workspace_sync_pending";
  /** Deferred to conversation history by a human; never an approval or answer. */
  dismissedAt?: Date | string | null;
  dismissedByUserId?: string | null;
  /** @deprecated Read requestedResolverPolicy. Kept for API compatibility. */
  resolverPolicy: IssueThreadInteractionCanonicalResolverPolicy;
  requestedResolverPolicy: IssueThreadInteractionCanonicalResolverPolicy;
  effectiveResolverPolicy: IssueThreadInteractionCanonicalResolverPolicy;
  resolverPolicyProvenance: IssueThreadInteractionResolverPolicyProvenance;
  effectiveResolverPolicySource: IssueThreadInteractionEffectiveResolverPolicySource;
  legacyResolverPolicyAliases: {
    requested: IssueThreadInteractionLegacyResolverPolicyAlias | null;
    effective: IssueThreadInteractionLegacyResolverPolicyAlias | null;
  };
  createdAt: Date | string;
  updatedAt: Date | string;
  resolvedAt?: Date | string | null;
}

export interface SuggestTasksInteraction extends IssueThreadInteractionBase {
  kind: "suggest_tasks";
  payload: SuggestTasksPayload;
  result?: SuggestTasksResult | null;
}

export interface AskUserQuestionsInteraction extends IssueThreadInteractionBase {
  kind: "ask_user_questions";
  payload: AskUserQuestionsPayload;
  result?: AskUserQuestionsResult | null;
}

export interface RequestConfirmationInteraction extends IssueThreadInteractionBase {
  kind: "request_confirmation";
  payload: RequestConfirmationPayload;
  result?: RequestConfirmationResult | null;
}

export interface RequestCheckboxConfirmationInteraction extends IssueThreadInteractionBase {
  kind: "request_checkbox_confirmation";
  payload: RequestCheckboxConfirmationPayload;
  result?: RequestCheckboxConfirmationResult | null;
}

export interface RequestItemVerdictsInteraction extends IssueThreadInteractionBase {
  kind: "request_item_verdicts";
  payload: RequestItemVerdictsPayload;
  result?: RequestItemVerdictsResult | null;
}

export interface RequestDecisionViewInteraction extends IssueThreadInteractionBase {
  kind: "request_decision_view";
  payload: RequestDecisionViewPayload;
  result?: RequestDecisionViewResult | null;
}

export interface ConnectionIntentInteraction extends IssueThreadInteractionBase {
  kind: "connection_intent";
  payload: ConnectionIntentPayload;
  result?: ConnectionIntentResult | null;
}

/** Offer to repeat a finished task as a routine; see `routine-suggestions.ts`. */
export interface SuggestRoutineInteraction extends IssueThreadInteractionBase {
  kind: "suggest_routine";
  payload: SuggestRoutinePayload;
  result?: SuggestRoutineResult | null;
}

/** Offer recommending a ready-made routine template from the catalog; see `types/routine-templates.ts`. */
export interface RecommendRoutineTemplateInteraction extends IssueThreadInteractionBase {
  kind: "recommend_routine_template";
  payload: RecommendRoutineTemplatePayload;
  result?: RecommendRoutineTemplateResult | null;
}

/** A bar an agent proposes in a responsibility's bar conversation; see `responsibility-bars.ts`. */
export interface ProposeResponsibilityBarInteraction extends IssueThreadInteractionBase {
  kind: "propose_responsibility_bar";
  payload: ProposeResponsibilityBarPayload;
  result?: ProposeResponsibilityBarResult | null;
}

/** An automation an agent proposes in a task's automation conversation; see `responsibility-automation.ts`. */
export interface ProposeAutomationInteraction extends IssueThreadInteractionBase {
  kind: "propose_automation";
  payload: ProposeAutomationPayload;
  result?: ProposeAutomationResult | null;
}

/** Changes an agent proposes to a person's Dashboard in their dashboard conversation; see `responsibility-dashboard.ts`. */
export interface ProposeDashboardChangesInteraction extends IssueThreadInteractionBase {
  kind: "propose_dashboard_changes";
  payload: ProposeDashboardChangesPayload;
  result?: ProposeDashboardChangesResult | null;
}

export type IssueThreadInteraction =
  | SuggestTasksInteraction
  | AskUserQuestionsInteraction
  | RequestConfirmationInteraction
  | RequestCheckboxConfirmationInteraction
  | RequestItemVerdictsInteraction
  | RequestDecisionViewInteraction
  | ConnectionIntentInteraction
  | SuggestRoutineInteraction
  | RecommendRoutineTemplateInteraction
  | ProposeResponsibilityBarInteraction
  | ProposeAutomationInteraction
  | ProposeDashboardChangesInteraction;

export type IssueThreadInteractionPayload =
  | SuggestTasksPayload
  | AskUserQuestionsPayload
  | RequestConfirmationPayload
  | RequestCheckboxConfirmationPayload
  | RequestItemVerdictsPayload
  | RequestDecisionViewPayload
  | ConnectionIntentPayload
  | SuggestRoutinePayload
  | RecommendRoutineTemplatePayload
  | ProposeResponsibilityBarPayload
  | ProposeAutomationPayload
  | ProposeDashboardChangesPayload;

export type IssueThreadInteractionResult =
  | SuggestTasksResult
  | AskUserQuestionsResult
  | RequestConfirmationResult
  | RequestCheckboxConfirmationResult
  | RequestItemVerdictsResult
  | RequestDecisionViewResult
  | ConnectionIntentResult
  | SuggestRoutineResult
  | RecommendRoutineTemplateResult
  | ProposeResponsibilityBarResult
  | ProposeAutomationResult
  | ProposeDashboardChangesResult;

export interface IssueAttachment {
  id: string;
  companyId: string;
  issueId: string;
  issueCommentId: string | null;
  /** Immutable run attribution recorded when an agent uploads the attachment. */
  originatingRunId?: string | null;
  assetId: string;
  provider: string;
  objectKey: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  originalFilename: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
  contentPath: string;
  openPath?: string;
  downloadPath?: string;
}

export interface UndoIssueMessageResult {
  commentId: string;
  undoneAt: Date;
  body: string | null;
  attachments: IssueAttachment[];
  nativeCommand?: "swarm";
  undoneReplyIds: string[];
}

/** Bounded cold-open window; the complete chronological feed stays paginated. */
export interface IssueRecentComments {
  latestCommentId: string | null;
  conversationBoundaryCommentId?: string | null;
  oldestCommentId?: string | null;
  comments: IssueComment[];
  hasMore: boolean;
}

/**
 * Everything the compact task chat reads before its first frame, for one task,
 * in the same shapes as the individual endpoints:
 * `GET /issues/:id?view=core`, `/recent-comments`, `/activity?view=recent`,
 * `/activity?view=comment-inputs` (for the recent comments), `/runs?view=recent`,
 * `/interactions`, `/attachments`, `/live-runs` and `/active-run`.
 * Run payloads are typed by their consumers.
 */
export interface IssueChatBootstrapItem<TRun = unknown, TLiveRun = unknown, TActiveRun = unknown> {
  /** The reference the caller asked for, normalized (UUID lowercase, identifier uppercase). */
  ref: string;
  issue: Issue;
  recentComments: IssueRecentComments;
  commentInputFacts: ActivityEvent[];
  recentActivity: ActivityEvent[];
  recentRuns: TRun[];
  interactions: IssueThreadInteraction[];
  attachments: IssueAttachment[];
  liveRuns: TLiveRun[];
  activeRun: TActiveRun | null;
}

/** `GET /companies/:companyId/issues/chat-bootstrap?ids=`; unreadable or missing tasks are omitted. */
export interface IssueChatBootstrap<TRun = unknown, TLiveRun = unknown, TActiveRun = unknown> {
  items: IssueChatBootstrapItem<TRun, TLiveRun, TActiveRun>[];
}

import type { IssueStatus } from "../constants.js";
import type { RecordFilterClause, RecordStatusGroup, RecordView } from "./records.js";
import type { ResponsibilityMetricSummary } from "./responsibility.js";

export const REQUIREMENT_KINDS = ["existence", "state", "quantity", "quality", "temporal"] as const;
export type RequirementKind = (typeof REQUIREMENT_KINDS)[number];

export const REQUIREMENT_STRENGTHS = ["required", "expected", "optional"] as const;
export type RequirementStrength = (typeof REQUIREMENT_STRENGTHS)[number];

export const REQUIREMENT_SCOPES = ["reusable", "record_local"] as const;
export type RequirementScope = (typeof REQUIREMENT_SCOPES)[number];

export const REQUIREMENT_OUTCOMES = ["unmet", "met", "waived", "not_applicable"] as const;
export type RequirementOutcome = (typeof REQUIREMENT_OUTCOMES)[number];

export const RECORD_REVIEW_PHASES = [
  "not_requested",
  "pending_review",
  "changes_requested",
  "approved",
  "stale",
] as const;
export type RecordReviewPhase = (typeof RECORD_REVIEW_PHASES)[number];

export const ISSUE_REQUIREMENT_LINK_ROLES = ["blocked_by", "fulfills"] as const;
export type IssueRequirementLinkRole = (typeof ISSUE_REQUIREMENT_LINK_ROLES)[number];

export const COORDINATION_WATCH_KINDS = [
  "record",
  "relation",
  "database",
  "issue",
  "record_requirement",
] as const;
export type CoordinationWatchKind = (typeof COORDINATION_WATCH_KINDS)[number];

export const ROUTINE_EVENT_TRIGGER_KINDS = ["record_event", "review_event"] as const;
export type RoutineEventTriggerKind = (typeof ROUTINE_EVENT_TRIGGER_KINDS)[number];

export const RECORD_EVENT_TYPES = ["created", "updated", "archived"] as const;
export type RecordEventType = (typeof RECORD_EVENT_TYPES)[number];

export const REVIEW_EVENT_TYPES = [
  "pending_review",
  "approved",
  "changes_requested",
  "waived",
  "stale",
] as const;
export type ReviewEventType = (typeof REVIEW_EVENT_TYPES)[number];

export const RESPONSIBILITY_ACCESS_MODES = ["company_open", "restricted"] as const;
export type ResponsibilityAccessMode = (typeof RESPONSIBILITY_ACCESS_MODES)[number];

export const RESPONSIBILITY_PERMISSION_PRINCIPAL_TYPES = ["user", "agent", "member_role", "team"] as const;
export type ResponsibilityPermissionPrincipalType =
  (typeof RESPONSIBILITY_PERMISSION_PRINCIPAL_TYPES)[number];

/**
 * Canonical normalized record view exposed to CEL expressions as `r`, `self`,
 * elements of `rows`, and 1-hop `rel.<columnKey>`.
 */
export interface CanonicalRecordView {
  id: string;
  databaseId: string;
  databasePath: string;
  recordKey: string | null;
  title: string;
  hasBody: boolean;
  bodyRevision: number;
  bodyLength: number;
  generation: number;
  createdAt: string;
  updatedAt: string;
  props: Record<string, unknown>;
}

export interface CanonicalIssueView {
  id: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  assigneeAgentId: string | null;
}

export type CoordinationCollectionSource =
  | {
      kind: "relation";
      fromRecordId: string | "self";
      columnKey: string;
    }
  | {
      kind: "database";
      databaseId: string;
      filters?: RecordFilterClause[];
    };

export type CoordinationPredicate =
  | {
      kind: "record";
      recordId: string | "self";
      cel: string;
    }
  | {
      kind: "collection";
      source: CoordinationCollectionSource;
      requireScopeFinalized?: boolean;
      cel: string;
    }
  | {
      kind: "task";
      issueId: string;
      cel?: string;
    }
  | {
      kind: "requirement";
      recordRequirementId: string;
    }
  | {
      kind: "time";
      notBefore?: string;
      afterRequirement?: {
        recordRequirementId: string;
        delaySeconds: number;
      };
    }
  | {
      kind: "all";
      predicates: CoordinationPredicate[];
    }
  | {
      kind: "any";
      predicates: CoordinationPredicate[];
    }
  | {
      kind: "not";
      predicate: CoordinationPredicate;
    };

export interface RequirementInvalidateOnChange {
  body?: boolean;
  columns?: string[];
}

export interface RequirementReviewConfig {
  reviewerKind: "human" | "agent";
  reviewerUserId?: string | null;
  reviewerAgentId?: string | null;
  disallowSelfReview?: boolean;
  invalidateOnChange: RequirementInvalidateOnChange;
}

export interface ApprovedRequirementSnapshot {
  bodyRevision?: number | null;
  columnHashes?: Record<string, string>;
  approvedAt: string;
}

/**
 * Structured human-readable representation of an enforced CEL rule or trigger
 * so UI surfaces render Record, Stage, Relation, and Field pills with zero raw CEL.
 */
export type CoordinationRuleSegment =
  | { kind: "text"; text: string }
  | { kind: "record"; label: string; path?: string }
  | { kind: "stage"; label: string; tone?: "done" | "active" | "review" | "blocked" | "neutral" }
  | { kind: "field"; label: string }
  | { kind: "relation"; label: string }
  | { kind: "emphasis"; text: string };

export interface StructuredHumanRule {
  gateLine: CoordinationRuleSegment[];
  conditionLines: CoordinationRuleSegment[][];
  recheckLine?: CoordinationRuleSegment[];
}

export interface RequirementDto {
  id: string;
  companyId: string;
  scope: RequirementScope;
  ownerResponsibilityId: string | null;
  ownerResponsibilityTitle: string | null;
  ownerDatabaseId: string | null;
  ownerDatabaseName: string | null;
  ownerDatabasePath: string | null;
  localRecordId: string | null;
  key: string;
  title: string;
  description: string | null;
  kind: RequirementKind;
  strength: RequirementStrength;
  blocksWhenCel: string | null;
  predicate: CoordinationPredicate | null;
  reviewConfig: RequirementReviewConfig | null;
  reviewerLabel: string | null;
  humanRuleSummary: string;
  structuredRule: StructuredHumanRule;
  activeRecordCount: number;
  metRecordCount: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DatabaseRequirementRuleDto {
  id: string;
  companyId: string;
  databaseId: string;
  responsibilityId: string | null;
  responsibilityTitle: string | null;
  requirementId: string;
  appliesWhenCel: string;
  humanAppliesWhen: string;
  position: number;
  enabled: boolean;
  requirement: RequirementDto;
  createdAt: string;
  updatedAt: string;
}

export interface RecordRequirementLinkedTaskSummary {
  id: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  assigneeAgentId: string | null;
  role: IssueRequirementLinkRole;
}

export interface RecordRequirementDto {
  id: string;
  companyId: string;
  recordId: string;
  requirementId: string;
  sourceRuleId: string | null;
  position: number;
  scopeFinalized: boolean;
  overrideOutcome: "waived" | "not_applicable" | null;
  resolutionReason: string | null;
  resolvedByUserId: string | null;
  resolvedByAgentId: string | null;
  resolvedAt: string | null;
  /** Effective review phase (`stale` when watched body/columns drifted from `approvedSnapshot`). */
  reviewPhase: RecordReviewPhase | null;
  storedReviewPhase: Exclude<RecordReviewPhase, "stale"> | null;
  approvedSnapshot: ApprovedRequirementSnapshot | null;
  approvalId: string | null;
  lastReviewNote: string | null;
  lastReviewedByUserId: string | null;
  lastReviewedByAgentId: string | null;
  lastReviewedAt: string | null;
  /** Live-evaluated effective outcome (`unmet | met | waived | not_applicable`). */
  outcome: RequirementOutcome;
  isStaleReview: boolean;
  reason: string;
  progressLabel: string | null;
  nextEvalAt: string | null;
  lastEvaluatedAt: string;
  requirement: RequirementDto;
  linkedTasks: RecordRequirementLinkedTaskSummary[];
}

export interface RoutineEventTriggerDto {
  id: string;
  companyId: string;
  routineId: string;
  kind: RoutineEventTriggerKind;
  label: string | null;
  enabled: boolean;
  watchDatabaseId: string;
  watchDatabaseName: string;
  watchDatabasePath: string;
  watchRequirementId: string | null;
  eventTypes: string[];
  enteredCel: string | null;
  filterCel: string | null;
  batchWindowSeconds: number;
  maxBatchSize: number;
  nextFlushAt: string | null;
  lastFiredAt: string | null;
  humanSummary: string;
  whenThisRunsSegments: CoordinationRuleSegment[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkFrontierItem {
  recordRequirementId: string;
  requirementId: string;
  requirementKey: string;
  requirementTitle: string;
  kind: RequirementKind;
  strength: RequirementStrength;
  recordId: string;
  recordKey: string | null;
  recordTitle: string;
  databaseId: string;
  databasePath: string;
  outcome: RequirementOutcome;
  reviewPhase: RecordReviewPhase | null;
  isStaleReview: boolean;
  reason: string;
  lastReviewNote: string | null;
  horizonDepth: number;
  upstreamRecordRequirementIds: string[];
  openFulfillingTaskIds: string[];
}

export interface FrontierPendingReviewSummary {
  recordRequirementId: string;
  requirementId: string;
  requirementTitle: string;
  recordId: string;
  recordTitle: string;
  databaseId: string;
  databasePath: string;
  reviewerKind: "human" | "agent";
  reviewerUserId: string | null;
  reviewerAgentId: string | null;
  approvalId: string | null;
  bodyRevision: number | null;
  requestedAt: string;
  requestedByAgentId: string | null;
  requestedByUserId: string | null;
  note: string | null;
  unblocksTaskIds: string[];
  unblocksRequirementCount: number;
}

export interface FrontierTaskSummary {
  id: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  assigneeAgentId: string | null;
  updatedAt: string;
  linkedRecordIds: string[];
  linkedRecordTitles: string[];
  waitingReasons: string[];
  isBlocked: boolean;
}

export interface InspectWorkFrontierResponse {
  scope: {
    responsibilityId: string | null;
    databaseId: string | null;
    databasePath: string | null;
    recordId: string | null;
    depth: number | "all";
  };
  unaddressedFrontier: WorkFrontierItem[];
  pendingReviews: FrontierPendingReviewSummary[];
  activeWork: FrontierTaskSummary[];
  blockedWork: FrontierTaskSummary[];
  planChecklistSummary: {
    totalRequirements: number;
    resolvedRequirements: number;
    unmetRequirements: number;
  };
  deeperHorizons: {
    count: number;
    titles: string[];
  };
  isTruncated?: boolean;
  /**
   * Terminal workflow completion indicator: true when all scoped requirements
   * are resolved and no pending reviews or open/blocked tasks remain in scope.
   */
  isConverged: boolean;
}

export interface CreatedCoordinatedTaskResult {
  key: string | null;
  issueId: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  assigneeAgentId: string | null;
  deduplicated: boolean;
  isWaitingOnPrerequisites: boolean;
}

export interface CreateCoordinatedTasksResponse {
  tasks: CreatedCoordinatedTaskResult[];
}

export interface ResponsibilityPermissionDto {
  id: string;
  companyId: string;
  responsibilityId: string;
  principalType: ResponsibilityPermissionPrincipalType;
  principalId: string;
  canRead: boolean;
  canEdit: boolean;
  canManage: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ResponsibilityCoordinationRoutineSummary {
  id: string;
  title: string;
  description: string | null;
  status: string;
  active: boolean;
  assigneeAgentId: string | null;
  projectId: string | null;
  projectName: string | null;
  projectColor: string | null;
  triggerKind: "schedule" | "webhook" | "record_event" | "review_event" | "manual";
  triggerSummary: string;
  whenThisRunsSegments: CoordinationRuleSegment[];
  nextOrLastRunSummary: string;
  skillSlugs: string[];
  eventTriggers: RoutineEventTriggerDto[];
  recentTasks: Array<{
    id: string;
    identifier: string | null;
    title: string;
    status: IssueStatus;
    updatedAt: string;
  }>;
}

export interface ResponsibilityCoordinationDatabaseRowPreview {
  id: string;
  recordKey: string | null;
  title: string;
  statusKey: string | null;
  statusLabel: string | null;
  statusGroup: RecordStatusGroup | null;
  secondaryLabel: string | null;
  updatedAt: string;
  requirementsMet: number;
  requirementsTotal: number;
}

export interface ResponsibilityCoordinationDatabaseSummary {
  id: string;
  name: string;
  singularName: string | null;
  path: string;
  description: string | null;
  recordCount: number;
  sharedResponsibilityTitles: string[];
  statusLanes: Array<{
    key: string;
    label: string;
    group: RecordStatusGroup;
  }>;
  savedViews: RecordView[];
  rows: ResponsibilityCoordinationDatabaseRowPreview[];
}

export interface ResponsibilityCoordinationSkillSummary {
  slug: string;
  name: string;
  description: string | null;
  usedInRoutineIds: string[];
  usedInRoutineTitles: string[];
  inStandards: boolean;
}

export interface ResponsibilityCoordinationOverview {
  responsibility: {
    id: string;
    companyId: string;
    areaId: string | null;
    areaTitle: string | null;
    ownerUserId: string;
    title: string;
    description: string | null;
    status: string;
    active: boolean;
    accessMode: ResponsibilityAccessMode;
    standardsMarkdown: string;
    standardsDocumentId: string | null;
    standardsRevisionNumber: number;
    evaluation: {
      name: string;
      valueLabel: string;
      targetLabel: string;
      health: "on_track" | "at_risk" | "behind" | "not_measured";
      updatedAt: string | null;
      metricSummary?: ResponsibilityMetricSummary | null;
      source?: "bar" | "metric";
    } | null;
    permissions?: ResponsibilityPermissionDto[];
    effectivePermissions: {
      read: boolean;
      edit: boolean;
      manage: boolean;
    };
    detailPermissions?: {
      edit: boolean;
      delete: boolean;
    };
  };
  routines: ResponsibilityCoordinationRoutineSummary[];
  databases: ResponsibilityCoordinationDatabaseSummary[];
  requirements: RequirementDto[];
  skills: ResponsibilityCoordinationSkillSummary[];
  pendingReviews: FrontierPendingReviewSummary[];
  tasks: FrontierTaskSummary[];
}

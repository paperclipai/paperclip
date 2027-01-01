import type {
  IssueOriginKind,
  IssuePriority,
  RoutineActivityGatePolicy,
  RoutineActivityGateScope,
  RoutineCatchUpPolicy,
  RoutineConcurrencyPolicy,
  RoutineStatus,
  RoutineTriggerKind,
  RoutineTriggerSigningMode,
  RoutineVariableType,
} from "../constants.js";
import type { IssueAssigneeAdapterOverrides } from "./issue.js";
import type { EnvBinding } from "./secrets.js";
import type { ExecutionWorkspaceMode, IssueExecutionWorkspaceSettings } from "./workspace-runtime.js";

export interface RoutineDescriptionDocument {
  id: string;
  companyId: string;
  routineId: string;
  key: "description";
  title: string | null;
  format: "markdown";
  body: string;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  updatedByAgentId: string | null;
  updatedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RoutineProjectSummary {
  id: string;
  name: string;
  description: string | null;
  status: string;
  goalId?: string | null;
}

export interface RoutineAgentSummary {
  id: string;
  name: string;
  role: string;
  title: string | null;
  urlKey?: string | null;
}

export interface RoutineIssueSummary {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  updatedAt: Date;
}

export type RoutineVariableDefaultValue = string | number | boolean | null;

export interface RoutineVariable {
  name: string;
  label: string | null;
  type: RoutineVariableType;
  defaultValue: RoutineVariableDefaultValue;
  required: boolean;
  options: string[];
}

export type RoutineEnvConfig = Record<string, EnvBinding>;

export interface Routine {
  id: string;
  companyId: string;
  projectId: string | null;
  ownerTeamId?: string | null;
  visibility?: "open" | "private";
  configurationWarnings?: import("../runner-configuration-warnings.js").AgentConfigurationWarning[];
  folderId?: string | null;
  goalId: string | null;
  parentIssueId: string | null;
  title: string;
  description: string | null;
  assigneeAgentId: string | null;
  assigneeAdapterOverrides?: IssueAssigneeAdapterOverrides | null;
  priority: string;
  status: string;
  concurrencyPolicy: string;
  catchUpPolicy: string;
  activityGatePolicy: string;
  activityGateScope: string;
  originKind?: string;
  originId?: string | null;
  variables: RoutineVariable[];
  env?: RoutineEnvConfig | null;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  responsibleUserId: string | null;
  updatedByAgentId: string | null;
  updatedByUserId: string | null;
  lastTriggeredAt: Date | null;
  lastEnqueuedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  managedByPlugin?: RoutineManagedByPlugin | null;
}

export interface RoutineManagedByPlugin {
  id: string;
  pluginId: string;
  pluginKey: string;
  pluginDisplayName: string;
  resourceKind: "routine";
  resourceKey: string;
  defaultsJson: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface RoutineRevisionSnapshotRoutineV1 {
  id: string;
  companyId: string;
  projectId: string | null;
  ownerTeamId?: string | null;
  visibility?: "open" | "private";
  goalId: string | null;
  parentIssueId: string | null;
  title: string;
  description: string | null;
  assigneeAgentId: string | null;
  assigneeAdapterOverrides?: IssueAssigneeAdapterOverrides | null;
  priority: IssuePriority;
  status: RoutineStatus;
  concurrencyPolicy: RoutineConcurrencyPolicy;
  catchUpPolicy: RoutineCatchUpPolicy;
  activityGatePolicy: RoutineActivityGatePolicy;
  activityGateScope: RoutineActivityGateScope;
  originKind?: string;
  originId?: string | null;
  variables: RoutineVariable[];
  env: RoutineEnvConfig | null;
  responsibleUserId: string | null;
}

export interface RoutineRevisionSnapshotTriggerV1 {
  setupPending?: boolean;
  id: string;
  kind: RoutineTriggerKind;
  label: string | null;
  enabled: boolean;
  cronExpression: string | null;
  timezone: string | null;
  publicId: string | null;
  signingMode: RoutineTriggerSigningMode | null;
  replayWindowSec: number | null;
}

export interface RoutineRevisionSnapshotV1 {
  version: 1;
  routine: RoutineRevisionSnapshotRoutineV1;
  triggers: RoutineRevisionSnapshotTriggerV1[];
}

export type RoutineRevisionSnapshot = RoutineRevisionSnapshotV1;

export interface RoutineRevision {
  id: string;
  companyId: string;
  routineId: string;
  revisionNumber: number;
  title: string;
  description: string | null;
  snapshot: RoutineRevisionSnapshot;
  changeSummary: string | null;
  restoredFromRevisionId: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  createdByRunId: string | null;
  createdAt: Date;
}

export interface RoutineWebhookDelivery {
  status: "received" | "rejected";
  receivedAt: string;
  test: boolean;
  /** While testing, the last real (non-test) delivery, restored when testing ends. */
  previous?: RoutineWebhookDelivery | null;
}

export interface RoutineTrigger {
  id: string;
  companyId: string;
  routineId: string;
  kind: string;
  label: string | null;
  enabled: boolean;
  cronExpression: string | null;
  timezone: string | null;
  nextRunAt: Date | null;
  lastFiredAt: Date | null;
  publicId: string | null;
  webhookUrl?: string | null;
  setupPending?: boolean;
  archived?: boolean;
  lastWebhookDelivery?: RoutineWebhookDelivery | null;
  secretId: string | null;
  signingMode: string | null;
  replayWindowSec: number | null;
  lastRotatedAt: Date | null;
  lastResult: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  updatedByAgentId: string | null;
  updatedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RoutineRun {
  id: string;
  companyId: string;
  routineId: string;
  triggerId: string | null;
  source: string;
  status: string;
  triggeredAt: Date;
  routineRevisionId?: string | null;
  idempotencyKey: string | null;
  triggerPayload: Record<string, unknown> | null;
  createdByRunId?: string | null;
  dispatchFingerprint: string | null;
  linkedIssueId: string | null;
  coalescedIntoRunId: string | null;
  failureReason: string | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RoutineTriggerSecretMaterial {
  webhookUrl: string;
  webhookSecret: string;
}

export type RoutineAccessMemberSubjectType = "user" | "agent" | "team";

export interface RoutineAccessMember {
  id: string;
  companyId: string;
  routineId: string;
  subjectType: RoutineAccessMemberSubjectType;
  subjectId: string;
  displayName: string;
  avatarUrl?: string | null;
  memberCount?: number | null;
  isLowTrustPod?: boolean;
  createdAt: Date;
}

export interface RoutineDetail extends Routine {
  /** Actor-specific affordance. The update route remains authoritative. */
  canChangeResponsibleUser?: boolean;
  project: RoutineProjectSummary | null;
  assignee: RoutineAgentSummary | null;
  parentIssue: RoutineIssueSummary | null;
  descriptionDocument?: RoutineDescriptionDocument | null;
  triggers: RoutineTrigger[];
  recentRuns: RoutineRunSummary[];
  activeIssue: RoutineIssueSummary | null;
}

export interface RoutineRunSummary extends RoutineRun {
  linkedIssue: RoutineIssueSummary | null;
  trigger: Pick<RoutineTrigger, "id" | "kind" | "label"> | null;
}

export interface RoutineExecutionIssueOrigin {
  kind: Extract<IssueOriginKind, "routine_execution">;
  routineId: string;
  runId: string | null;
}

export interface RoutineRunWorkspaceContext {
  projectId?: string | null;
  projectWorkspaceId?: string | null;
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: ExecutionWorkspaceMode | null;
  executionWorkspaceSettings?: IssueExecutionWorkspaceSettings | null;
}

export interface RoutineListItem extends Routine {
  triggers: Pick<RoutineTrigger, "id" | "kind" | "label" | "enabled" | "cronExpression" | "timezone" | "nextRunAt" | "lastFiredAt" | "lastResult">[];
  lastRun: RoutineRunSummary | null;
  activeIssue: RoutineIssueSummary | null;
}

export type RoutineAutocompleteItem = Pick<Routine, "id" | "title" | "status">;

export interface RoutineRevisionDiffResponse {
  routine: {
    id: string;
    companyId: string;
    title: string;
    status: RoutineStatus;
    latestRevisionId: string | null;
    latestRevisionNumber: number;
    canRestore: boolean;
  };
  baseRevision: RoutineRevision | null;
  targetRevision: RoutineRevision;
  /** Sanitized display names for entities referenced by either revision snapshot (never secret values). */
  lookups: {
    agents: Record<string, string>;
    projects: Record<string, string>;
    secrets: Record<string, string>;
  };
}

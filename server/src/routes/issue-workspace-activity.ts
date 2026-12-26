import { and, eq, inArray } from "drizzle-orm";
import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import { executionWorkspaces, projectWorkspaces } from "@paperclipai/db";
import type { IssueRelationIssueSummary, SuccessfulRunHandoffState } from "@paperclipai/shared";
import { redactSensitiveText } from "../redaction.js";
import { withoutRecoveryTextForSupportSession } from "../services/cloud-support-session.js";
import { parseIssueExecutionWorkspaceSettings } from "../services/execution-workspace-policy.js";
import {
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "../services/issue-execution-policy.js";
import type {
  IssueListHandoffSubphase,
  ObservedPhaseAttributes,
  ObservedSubphaseRunner,
} from "../services/issue-list-timing.js";
import {
  hydrateSuccessfulRunHandoffLiveness,
  selectLatestSuccessfulRunHandoffActivityRows,
} from "../services/successful-run-handoff-state.js";
import { readNonEmptyString } from "./issue-route-values.js";

export type SuccessfulRunHandoffActivityRow = {
  entityId: string;
  action: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
};

const ISSUE_WORKSPACE_AUDIT_FIELDS = new Set([
  "projectWorkspaceId",
  "executionWorkspaceId",
  "executionWorkspacePreference",
  "executionWorkspaceSettings",
]);

export function hasIssueWorkspaceAuditChange(previous: Record<string, unknown>) {
  return Object.keys(previous).some((key) =>
    ISSUE_WORKSPACE_AUDIT_FIELDS.has(key),
  );
}

function labelIssueWorkspaceMode(mode: string | null) {
  switch (mode) {
    case "shared_workspace":
      return "Project default";
    case "isolated_workspace":
      return "New isolated workspace";
    case "operator_branch":
      return "Operator branch";
    case "reuse_existing":
      return "Reuse existing workspace";
    case "agent_default":
      return "Agent default";
    case "inherit":
      return "Inherited workspace";
    default:
      return "No workspace";
  }
}

export type IssueWorkspaceAuditInput = {
  projectWorkspaceId?: string | null;
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: string | null;
  executionWorkspaceSettings?: unknown;
};

export type WorkspaceNameMaps = {
  projectWorkspaceNames: Map<string, string>;
  executionWorkspaceNames: Map<string, string>;
};

export function emptyWorkspaceNameMaps(): WorkspaceNameMaps {
  return {
    projectWorkspaceNames: new Map(),
    executionWorkspaceNames: new Map(),
  };
}

export function summarizeIssueWorkspaceForActivity(
  issue: IssueWorkspaceAuditInput,
  names: WorkspaceNameMaps,
) {
  const settings = parseIssueExecutionWorkspaceSettings(
    issue.executionWorkspaceSettings,
    { includeEnvironmentId: true },
  );
  const mode = settings?.mode ?? issue.executionWorkspacePreference ?? null;
  const executionWorkspaceId = issue.executionWorkspaceId ?? null;
  const projectWorkspaceId = issue.projectWorkspaceId ?? null;

  const label = (() => {
    if (executionWorkspaceId) {
      return (
        names.executionWorkspaceNames.get(executionWorkspaceId) ??
        `Workspace ${executionWorkspaceId.slice(0, 8)}`
      );
    }
    if (projectWorkspaceId) {
      return (
        names.projectWorkspaceNames.get(projectWorkspaceId) ??
        `Workspace ${projectWorkspaceId.slice(0, 8)}`
      );
    }
    return labelIssueWorkspaceMode(mode);
  })();

  return {
    label,
    projectWorkspaceId,
    executionWorkspaceId,
    mode,
  };
}

export async function buildIssueWorkspaceChangeActivityDetails(
  db: Db,
  companyId: string,
  previousIssue: IssueWorkspaceAuditInput,
  nextIssue: IssueWorkspaceAuditInput,
) {
  const projectWorkspaceIds = [
    previousIssue.projectWorkspaceId,
    nextIssue.projectWorkspaceId,
  ].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const executionWorkspaceIds = [
    previousIssue.executionWorkspaceId,
    nextIssue.executionWorkspaceId,
  ].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );

  const [projectRows, executionRows] = await Promise.all([
    projectWorkspaceIds.length > 0
      ? db
          .select({ id: projectWorkspaces.id, name: projectWorkspaces.name })
          .from(projectWorkspaces)
          .where(
            and(
              eq(projectWorkspaces.companyId, companyId),
              inArray(projectWorkspaces.id, projectWorkspaceIds),
            ),
          )
      : Promise.resolve([]),
    executionWorkspaceIds.length > 0
      ? db
          .select({
            id: executionWorkspaces.id,
            name: executionWorkspaces.name,
          })
          .from(executionWorkspaces)
          .where(
            and(
              eq(executionWorkspaces.companyId, companyId),
              inArray(executionWorkspaces.id, executionWorkspaceIds),
            ),
          )
      : Promise.resolve([]),
  ]);

  const names: WorkspaceNameMaps = {
    projectWorkspaceNames: new Map(
      projectRows.map((row) => [row.id, row.name]),
    ),
    executionWorkspaceNames: new Map(
      executionRows.map((row) => [row.id, row.name]),
    ),
  };

  return {
    from: summarizeIssueWorkspaceForActivity(previousIssue, names),
    to: summarizeIssueWorkspaceForActivity(nextIssue, names),
  };
}

export function hasExecutionParticipant(value: unknown) {
  const state = parseIssueExecutionState(value);
  if (!state || state.status !== "pending") return false;
  const participant = state.currentParticipant;
  if (!participant) return false;
  if (participant.type === "agent") return Boolean(participant.agentId);
  if (participant.type === "user") return Boolean(participant.userId);
  return false;
}

export function hasScheduledMonitor(input: {
  existingMonitorNextCheckAt?: Date | null;
  patchMonitorNextCheckAt?: unknown;
  executionPolicy?: unknown;
}) {
  if (
    input.patchMonitorNextCheckAt instanceof Date &&
    !Number.isNaN(input.patchMonitorNextCheckAt.getTime())
  )
    return true;
  if (
    input.patchMonitorNextCheckAt === undefined &&
    input.existingMonitorNextCheckAt
  )
    return true;
  const policy = normalizeIssueExecutionPolicy(input.executionPolicy ?? null);
  return Boolean(policy?.monitor?.nextCheckAt);
}

function successfulRunHandoffStateFromActivity(row: {
  action: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
}): SuccessfulRunHandoffState | null {
  const details = row.details ?? {};
  const state =
    row.action === "issue.successful_run_handoff_required"
      ? "required"
      : row.action === "issue.successful_run_handoff_resolved"
        ? "resolved"
        : row.action === "issue.successful_run_handoff_escalated"
          ? "escalated"
          : null;
  if (!state) return null;

  const detectedProgressSummary =
    readNonEmptyString(details.detectedProgressSummary) ??
    readNonEmptyString(details.detected_progress_summary) ??
    null;

  return {
    state,
    required: state === "required",
    hasLiveContinuation: false,
    sourceRunId:
      readNonEmptyString(details.sourceRunId) ??
      readNonEmptyString(details.source_run_id) ??
      readNonEmptyString(details.resumeFromRunId) ??
      row.runId ??
      null,
    correctiveRunId:
      readNonEmptyString(details.correctiveRunId) ??
      readNonEmptyString(details.corrective_run_id) ??
      (state !== "required" ? row.runId : null),
    assigneeAgentId:
      readNonEmptyString(details.assigneeAgentId) ??
      readNonEmptyString(details.agentId) ??
      row.agentId ??
      null,
    detectedProgressSummary: detectedProgressSummary
      ? redactSensitiveText(detectedProgressSummary)
      : null,
    createdAt: row.createdAt,
  };
}

export async function listSuccessfulRunHandoffStates(
  db: Db,
  companyId: string,
  issueIds: string[],
  options?: {
    hydrateLiveness?: boolean;
    observePhase?: ObservedSubphaseRunner<IssueListHandoffSubphase>;
  },
): Promise<Map<string, SuccessfulRunHandoffState>> {
  const uniqueIssueIds = [...new Set(issueIds)];
  if (uniqueIssueIds.length === 0) return new Map();
  const observe = <T>(
    phase: IssueListHandoffSubphase,
    read: () => Promise<T>,
    attributes?: ObservedPhaseAttributes,
  ): Promise<T> => (options?.observePhase ? options.observePhase(phase, read, attributes) : read());
  const rows = (await observe(
    "activity",
    () => selectLatestSuccessfulRunHandoffActivityRows(db, companyId, uniqueIssueIds),
    { "paperclip.issue_list.issue_count": uniqueIssueIds.length },
  )) as SuccessfulRunHandoffActivityRow[];

  const states = new Map<string, SuccessfulRunHandoffState>();
  for (const row of rows) {
    if (states.has(row.entityId)) continue;
    const state = successfulRunHandoffStateFromActivity(row);
    if (state) states.set(row.entityId, state);
  }
  if (options?.hydrateLiveness === false) return states;
  const unresolvedCount = [...states.values()].filter(
    (state) => state.state === "required" || state.state === "escalated",
  ).length;
  if (unresolvedCount === 0) return states;
  return observe(
    "liveness",
    () => hydrateSuccessfulRunHandoffLiveness(db, companyId, states),
    { "paperclip.issue_list.issue_count": unresolvedCount },
  );
}

export type RecoveryActionsLister = {
  listActiveForIssues: (
    companyId: string,
    sourceIssueIds: string[],
  ) => Promise<
    Map<string, NonNullable<IssueRelationIssueSummary["activeRecoveryAction"]>>
  >;
};

export async function relationRecoveryActionMap(
  actor: Request["actor"],
  recoveryActionsSvc: RecoveryActionsLister,
  companyId: string,
  relations: {
    blockedBy: IssueRelationIssueSummary[];
    blocks: IssueRelationIssueSummary[];
  },
): Promise<
  Map<string, NonNullable<IssueRelationIssueSummary["activeRecoveryAction"]>>
> {
  const candidates: IssueRelationIssueSummary[] = [];
  const visit = (summary: IssueRelationIssueSummary) => {
    candidates.push(summary);
    for (const terminal of summary.terminalBlockers ?? []) {
      visit(terminal);
    }
  };
  for (const blocker of relations.blockedBy) visit(blocker);
  for (const blocking of relations.blocks) visit(blocking);
  if (candidates.length === 0) return new Map();
  const ids = [...new Set(candidates.map((summary) => summary.id))];
  const actions = await recoveryActionsSvc.listActiveForIssues(companyId, ids);
  return new Map([...actions].map(([id, action]) => [id, withoutRecoveryTextForSupportSession(actor, action)]));
}

export function withRecoveryActionsOnRelationSummaries(
  relations: {
    blockedBy: IssueRelationIssueSummary[];
    blocks: IssueRelationIssueSummary[];
  },
  recoveryActionByIssueId: Map<
    string,
    NonNullable<IssueRelationIssueSummary["activeRecoveryAction"]>
  >,
) {
  const augment = (
    summary: IssueRelationIssueSummary,
  ): IssueRelationIssueSummary => ({
    ...summary,
    activeRecoveryAction:
      recoveryActionByIssueId.get(summary.id) ??
      summary.activeRecoveryAction ??
      null,
    terminalBlockers: summary.terminalBlockers?.map(augment),
  });
  return {
    blockedBy: relations.blockedBy.map(augment),
    blocks: relations.blocks.map(augment),
  };
}

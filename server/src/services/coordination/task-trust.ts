import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { agents, heartbeatRuns, issues, projects, type Db } from "@paperclipai/db";
import { isUuidLike, type CreateCoordinatedTasksInput } from "@paperclipai/shared";
import { forbidden } from "../../errors.js";
import { readObject } from "../../lib/objects.js";
import { loadRunBoundIssue } from "../issue-creation-source.js";
import { normalizeIssueExecutionPolicy } from "../issue-execution-policy.js";
import type { RecordServiceActor } from "../records/common.js";
import {
  isAgentLowTrustPreset,
  loadTeamDerivedLowTrustBoundary,
  resolveCoreTrustPreset,
} from "../trust-preset-resolver.js";

type ProjectPolicyRow = {
  id: string;
  companyId: string;
  executionWorkspacePolicy: unknown;
};

type TeamDerivedLowTrustBoundary = Awaited<ReturnType<typeof loadTeamDerivedLowTrustBoundary>>;

export interface CoordinatedTaskTrustContext {
  companyId: string;
  agentId: string;
  runId: string | null;
  actorTrustPreset: RecordServiceActor["trustPreset"];
  agent: { companyId: string; permissions: unknown } | null;
  teamBoundary?: TeamDerivedLowTrustBoundary;
  run: { companyId: string; executionPolicy: unknown } | null;
  runBoundIssue: { companyId: string; projectId: string | null; executionPolicy: unknown } | null;
  projectPolicyById: Map<string, ProjectPolicyRow>;
  parentProjectIdByParentId?: Map<string, string | null>;
}

export interface CoordinatedTaskCreateTrustFields {
  id: string;
  visibility: "private";
  executionPolicy?: Record<string, unknown>;
}

const UNVERIFIED_RUN_ERROR = "Unable to verify agent run for coordinated task creation";

/**
 * Loads all trust inputs for a coordinated-task batch up front in bounded,
 * batched queries (no per-item project lookups inside the task loop) and fails
 * closed if the agent's run cannot be verified or its trust is already denied.
 */
export async function loadCoordinatedTaskTrustContextInTx(
  tx: Db,
  companyId: string,
  actor: RecordServiceActor | undefined,
  tasks: CreateCoordinatedTasksInput["tasks"],
): Promise<CoordinatedTaskTrustContext | null> {
  if (actor?.actorType !== "agent" || !actor.agentId) {
    return null;
  }
  if (actor.trustDeniedDetail) {
    throw forbidden(actor.trustDeniedDetail);
  }
  if (actor.unverifiedRun) {
    throw forbidden(UNVERIFIED_RUN_ERROR);
  }

  const rawRunId = actor.runId ?? null;
  if (rawRunId && !isUuidLike(rawRunId)) {
    throw forbidden(UNVERIFIED_RUN_ERROR);
  }

  const parentIdsNeedingProject = [
    ...new Set(
      tasks
        .filter((item) => !item.projectId && item.parentId)
        .map((item) => item.parentId as string),
    ),
  ];

  const [agentRow, runRow, parentProjectRows] = await Promise.all([
    tx
      .select({ companyId: agents.companyId, permissions: agents.permissions })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, actor.agentId)))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    rawRunId
      ? tx
          .select({
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            issueId: heartbeatRuns.issueId,
            nativeIssueId: heartbeatRuns.nativeIssueId,
            contextSnapshot: heartbeatRuns.contextSnapshot,
          })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, companyId),
              eq(heartbeatRuns.id, rawRunId),
              eq(heartbeatRuns.agentId, actor.agentId),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    parentIdsNeedingProject.length > 0
      ? tx
          .select({ id: issues.id, projectId: issues.projectId })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), inArray(issues.id, parentIdsNeedingProject)))
      : Promise.resolve([]),
  ]);

  if (rawRunId && !runRow) {
    throw forbidden(UNVERIFIED_RUN_ERROR);
  }

  const [runBoundIssue, teamBoundary] = await Promise.all([
    runRow ? loadRunBoundIssue(tx, runRow) : Promise.resolve(null),
    agentRow && isAgentLowTrustPreset(companyId, agentRow.permissions)
      ? loadTeamDerivedLowTrustBoundary(tx, { companyId, agentId: actor.agentId })
      : Promise.resolve(null),
  ]);

  const projectIds = new Set<string>();
  if (runBoundIssue?.projectId) {
    projectIds.add(runBoundIssue.projectId);
  }
  for (const item of tasks) {
    if (item.projectId) projectIds.add(item.projectId);
  }
  const parentProjectIdByParentId = new Map<string, string | null>();
  for (const parentRow of parentProjectRows) {
    parentProjectIdByParentId.set(parentRow.id, parentRow.projectId ?? null);
    if (parentRow.projectId) projectIds.add(parentRow.projectId);
  }

  const projectPolicyById = new Map<string, ProjectPolicyRow>();
  if (projectIds.size > 0) {
    const projectRows = await tx
      .select({
        id: projects.id,
        companyId: projects.companyId,
        executionWorkspacePolicy: projects.executionWorkspacePolicy,
      })
      .from(projects)
      .where(and(eq(projects.companyId, companyId), inArray(projects.id, [...projectIds])));
    for (const row of projectRows) {
      projectPolicyById.set(row.id, row);
    }
  }

  const runExecutionPolicy = readObject(runRow?.contextSnapshot)?.executionPolicy;
  return {
    companyId,
    agentId: actor.agentId,
    runId: rawRunId,
    actorTrustPreset: actor.trustPreset,
    agent: agentRow,
    teamBoundary,
    run: runRow
      ? { companyId: runRow.companyId, executionPolicy: runExecutionPolicy }
      : null,
    runBoundIssue: runBoundIssue
      ? {
          companyId: runBoundIssue.companyId,
          projectId: runBoundIssue.projectId,
          executionPolicy: runBoundIssue.executionPolicy,
        }
      : null,
    projectPolicyById,
    parentProjectIdByParentId,
  };
}

/**
 * Resolves the trust policy and private visibility to stamp on a newly created
 * coordinated task, combining the creator's run-bound issue/project context
 * with the target task's effective project policy.
 */
export function resolveCoordinatedTaskCreateTrustFields(
  context: CoordinatedTaskTrustContext | null,
  effectiveProjectId: string | null,
): CoordinatedTaskCreateTrustFields | undefined {
  if (!context) return undefined;

  const issueInput = context.runBoundIssue
    ? {
        companyId: context.runBoundIssue.companyId,
        executionPolicy: context.runBoundIssue.executionPolicy,
      }
    : null;

  const runBoundProject = context.runBoundIssue?.projectId
    ? (context.projectPolicyById.get(context.runBoundIssue.projectId) ?? null)
    : null;

  const targetProject = effectiveProjectId
    ? (context.projectPolicyById.get(effectiveProjectId) ?? null)
    : null;

  // Compose the creator's run-bound project and the target task's project
  // together so neither can widen the other's trust preset or boundary.
  const effectiveTrust = resolveCoreTrustPreset({
    companyId: context.companyId,
    agent: context.agent,
    teamBoundary: context.teamBoundary ?? null,
    project: targetProject ?? runBoundProject,
    workspaceSourceProject:
      targetProject && runBoundProject && effectiveProjectId !== context.runBoundIssue?.projectId
        ? runBoundProject
        : null,
    issue: issueInput,
    run: context.run,
  });
  if (effectiveTrust.kind === "denied") {
    throw forbidden(effectiveTrust.detail);
  }

  const effectiveLowTrust =
    effectiveTrust.kind === "low_trust_review" ? effectiveTrust : null;

  if (!effectiveLowTrust) {
    if (context.actorTrustPreset === "low_trust_review") {
      throw forbidden("Low-trust agent actor is missing a verified trust boundary");
    }
    return undefined;
  }

  const issueId = randomUUID();
  const normalizedPolicy = normalizeIssueExecutionPolicy({
    authorizationPolicy: {
      trustPreset: effectiveLowTrust.preset,
      trustBoundary: effectiveLowTrust.boundary,
    },
  });

  return {
    id: issueId,
    visibility: "private",
    executionPolicy: normalizedPolicy
      ? ({ ...normalizedPolicy } as Record<string, unknown>)
      : undefined,
  };
}

import { and, eq } from "drizzle-orm";
import { agents, heartbeatRuns, issues, projects } from "@paperclipai/db";
import type { RecordPermissionAction } from "@paperclipai/shared";
import { readObject } from "../../lib/objects.js";
import type { AuthorizationActor } from "../authorization.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import type {
  DbOrTx,
  EvaluableRecordDatabasePermission,
  RecordServiceActor,
} from "./common.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ResolvedRecordAgentTrust {
  agentRole: string | null;
  trustPreset: "standard" | "low_trust_review";
  isPositivelyLowTrust: boolean;
  unverifiedRun: boolean;
  sourceIssueId: string | null;
  trustDeniedDetail: string | null;
}

export async function resolveAgentTrustForRecords(
  db: DbOrTx,
  authActor: AuthorizationActor,
  companyId: string,
): Promise<ResolvedRecordAgentTrust> {
  const agentId = authActor.type === "agent" ? (authActor.agentId ?? null) : null;
  const rawRunId = authActor.type === "agent" ? (authActor.runId ?? null) : null;
  const runId = rawRunId && UUID_RE.test(rawRunId) ? rawRunId : null;

  const [agent, run] = await Promise.all([
    agentId
      ? db
          .select({
            role: agents.role,
            companyId: agents.companyId,
            permissions: agents.permissions,
          })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    runId
      ? db
          .select({
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            issueId: heartbeatRuns.issueId,
            contextSnapshot: heartbeatRuns.contextSnapshot,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  const agentRole = agent?.role ?? null;
  const unverifiedRun = Boolean(
    runId && (!run || run.companyId !== companyId || !agentId || run.agentId !== agentId),
  );
  const verifiedRun = unverifiedRun ? null : run;

  const runContext = readObject(verifiedRun?.contextSnapshot);
  const runExecutionPolicy = readObject(runContext?.executionPolicy);
  const candidateIssueId =
    verifiedRun?.issueId ??
    (typeof runContext?.issueId === "string" && UUID_RE.test(runContext.issueId)
      ? runContext.issueId
      : typeof runContext?.taskId === "string" && UUID_RE.test(runContext.taskId)
        ? runContext.taskId
        : null);

  const issue = candidateIssueId
    ? await db
        .select({
          companyId: issues.companyId,
          projectId: issues.projectId,
          executionPolicy: issues.executionPolicy,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, candidateIssueId)))
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  const project = issue?.projectId
    ? await db
        .select({
          companyId: projects.companyId,
          executionWorkspacePolicy: projects.executionWorkspacePolicy,
        })
        .from(projects)
        .where(and(eq(projects.companyId, companyId), eq(projects.id, issue.projectId)))
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  const resolution = resolveCoreTrustPreset({
    companyId,
    agent,
    project,
    issue,
    run: verifiedRun
      ? {
          companyId: verifiedRun.companyId,
          executionPolicy: runExecutionPolicy,
        }
      : null,
  });

  if (resolution.kind === "denied") {
    return {
      agentRole,
      trustPreset: "low_trust_review",
      isPositivelyLowTrust: false,
      unverifiedRun,
      sourceIssueId: candidateIssueId,
      trustDeniedDetail: resolution.detail,
    };
  }

  if (resolution.kind === "low_trust_review") {
    return {
      agentRole,
      trustPreset: "low_trust_review",
      isPositivelyLowTrust: !unverifiedRun,
      unverifiedRun,
      sourceIssueId: candidateIssueId ?? resolution.boundary.rootIssueId ?? null,
      trustDeniedDetail: null,
    };
  }

  return {
    agentRole,
    trustPreset: "standard",
    isPositivelyLowTrust: false,
    unverifiedRun,
    sourceIssueId: candidateIssueId,
    trustDeniedDetail: null,
  };
}

export function isLowTrustRecordActor(actor: RecordServiceActor | undefined): boolean {
  return actor?.actorType === "agent" && actor.trustPreset === "low_trust_review";
}

export function isPositivelyLowTrustRecordActor(actor: RecordServiceActor | undefined): boolean {
  return (
    actor?.actorType === "agent" &&
    actor.trustPreset === "low_trust_review" &&
    Boolean(actor.isPositivelyLowTrust) &&
    !actor.unverifiedRun &&
    !actor.trustDeniedDetail
  );
}

export function isLowTrustRecordScopeAllowed(
  actor: RecordServiceActor,
  scopeDecision: { allowed: boolean; reason?: string },
): boolean {
  if (scopeDecision.allowed) return true;
  return (
    scopeDecision.reason === "deny_low_trust_boundary" &&
    isLowTrustRecordActor(actor) &&
    !actor.trustDeniedDetail
  );
}

export function evaluateLowTrustRecordDatabasePermissions(
  actor: RecordServiceActor,
  permissionRows: readonly EvaluableRecordDatabasePermission[],
  options?: {
    accessMode?: "company_open" | "restricted";
    hasStandardTrustReaders?: boolean;
  },
): Record<RecordPermissionAction, boolean> {
  if (actor.trustDeniedDetail || !actor.agentId) {
    return { read: false, create: false, update: false, delete: false, manage_schema: false };
  }
  const directAgentRow = permissionRows.find(
    (row) => row.principalType === "agent" && row.principalId === actor.agentId,
  );
  if (!directAgentRow) {
    return { read: false, create: false, update: false, delete: false, manage_schema: false };
  }
  const writesBlocked =
    options?.accessMode !== "restricted" ||
    options?.hasStandardTrustReaders !== false;
  return {
    read: directAgentRow.canRead,
    create: writesBlocked ? false : directAgentRow.canCreate,
    update: writesBlocked ? false : directAgentRow.canUpdate,
    delete: writesBlocked ? false : directAgentRow.canDelete,
    manage_schema: false,
  };
}

export async function buildAgentRecordServiceActor(
  db: DbOrTx,
  authActor: AuthorizationActor,
  companyId: string,
): Promise<RecordServiceActor> {
  const agentId = authActor.type === "agent" ? (authActor.agentId ?? null) : null;
  const trust = await resolveAgentTrustForRecords(db, authActor, companyId);
  return {
    actorType: "agent",
    actorId: agentId ?? "unknown-agent",
    userId: null,
    agentId,
    runId: authActor.type === "agent" ? (authActor.runId ?? null) : null,
    agentRole: trust.agentRole,
    authActor,
    trustPreset: trust.trustPreset,
    isPositivelyLowTrust: trust.isPositivelyLowTrust,
    unverifiedRun: trust.unverifiedRun,
    sourceIssueId: trust.sourceIssueId,
    trustDeniedDetail: trust.trustDeniedDetail,
  };
}

import { and, eq } from "drizzle-orm";
import { agents, heartbeatRuns, issues, projects } from "@paperclipai/db";
import type { RecordPermissionAction } from "@paperclipai/shared";
import { readObject } from "../../lib/objects.js";
import { normalizeAgentPermissions } from "../../lib/agent-permissions.js";
import type { AuthorizationActor } from "../authorization.js";
import { getActorTeamIds } from "../authorization-read-scope.js";
import {
  isAgentLowTrustPreset,
  loadTeamDerivedLowTrustBoundary,
  resolveCoreTrustPreset,
} from "../trust-preset-resolver.js";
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
  canManageRecordDatabases: boolean;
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

  const teamBoundary =
    agentId && agent && isAgentLowTrustPreset(companyId, agent.permissions)
      ? await loadTeamDerivedLowTrustBoundary(db, { companyId, agentId })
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
    teamBoundary,
  });

  const canManageRecordDatabases = Boolean(
    agent &&
      normalizeAgentPermissions(agent.permissions, { role: agent.role }).canManageRecordDatabases,
  );

  if (resolution.kind === "denied") {
    return {
      agentRole,
      trustPreset: "low_trust_review",
      isPositivelyLowTrust: false,
      canManageRecordDatabases: false,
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
      canManageRecordDatabases: !unverifiedRun && canManageRecordDatabases,
      unverifiedRun,
      sourceIssueId: candidateIssueId ?? resolution.boundary.rootIssueId ?? null,
      trustDeniedDetail: null,
    };
  }

  return {
    agentRole,
    trustPreset: "standard",
    isPositivelyLowTrust: false,
    canManageRecordDatabases,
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

export function evaluateResponsibleUserDatabasePermissions(
  responsibleUserId: string,
  responsibleUserTeamIds: readonly string[],
  database: { accessMode?: string; createdByUserId?: string | null; ownerTeamId?: string | null } | undefined,
  permissionRows: readonly EvaluableRecordDatabasePermission[],
): Record<RecordPermissionAction, boolean> {
  if (database?.ownerTeamId && responsibleUserTeamIds.includes(database.ownerTeamId)) {
    return { read: true, create: true, update: true, delete: true, manage_schema: true };
  }
  const isTeamOwnedRestricted = Boolean(database?.ownerTeamId) && database?.accessMode === "restricted";
  if (!isTeamOwnedRestricted && database?.createdByUserId === responsibleUserId) {
    return { read: true, create: true, update: true, delete: true, manage_schema: true };
  }
  const directUserRow = permissionRows.find(
    (row) => row.principalType === "user" && row.principalId === responsibleUserId,
  );
  const respTeamRows =
    responsibleUserTeamIds.length > 0
      ? permissionRows.filter(
          (row) => row.principalType === "team" && responsibleUserTeamIds.includes(row.principalId),
        )
      : [];
  const roleRows = permissionRows.filter(
    (row) =>
      row.principalType === "role" &&
      (row.principalId === "*" || row.principalId.toLowerCase() === "user"),
  );
  const combined = [...(directUserRow ? [directUserRow] : []), ...respTeamRows, ...roleRows];
  if (combined.length > 0) {
    return {
      read: combined.some((r) => r.canRead),
      create: combined.some((r) => r.canCreate),
      update: combined.some((r) => r.canUpdate),
      delete: combined.some((r) => r.canDelete),
      manage_schema: combined.some((r) => r.canManageSchema),
    };
  }
  return { read: false, create: false, update: false, delete: false, manage_schema: false };
}

export function intersectDatabasePermissions(
  a: Record<RecordPermissionAction, boolean>,
  b: Record<RecordPermissionAction, boolean>,
): Record<RecordPermissionAction, boolean> {
  return {
    read: a.read && b.read,
    create: a.create && b.create,
    update: a.update && b.update,
    delete: a.delete && b.delete,
    manage_schema: a.manage_schema && b.manage_schema,
  };
}

export function evaluateLowTrustRecordDatabasePermissions(
  actor: RecordServiceActor,
  permissionRows: readonly EvaluableRecordDatabasePermission[],
  options?: {
    accessMode?: "company_open" | "restricted" | string;
    createdByUserId?: string | null;
    ownerTeamId?: string | null;
    hasStandardTrustReaders?: boolean;
  },
): Record<RecordPermissionAction, boolean> {
  if (actor.trustDeniedDetail || !actor.agentId) {
    return { read: false, create: false, update: false, delete: false, manage_schema: false };
  }
  const database = options;
  const actorTeamIds = actor.actorTeamIds ?? [];
  const responsibleUserIds =
    actor.authActor?.type === "agent"
      ? [
          ...new Set(
            [actor.authActor.onBehalfOfUserId, actor.authActor.authorizingUserId].filter(
              (id): id is string => Boolean(id),
            ),
          ),
        ]
      : [];
  const responsibleUserTeamIds = actor.responsibleUserTeamIds ?? [];

  const ownedByActorTeam = Boolean(
    database?.ownerTeamId && actorTeamIds.includes(database.ownerTeamId),
  );
  const isTeamScoped =
    Boolean(database?.ownerTeamId) || permissionRows.some((row) => row.principalType === "team");
  const directAgentRow = permissionRows.find(
    (row) => row.principalType === "agent" && row.principalId === actor.agentId,
  );
  const teamRows =
    actorTeamIds.length > 0
      ? permissionRows.filter(
          (row) => row.principalType === "team" && actorTeamIds.includes(row.principalId),
        )
      : [];

  if (!directAgentRow && !ownedByActorTeam && teamRows.length === 0) {
    return { read: false, create: false, update: false, delete: false, manage_schema: false };
  }

  const writesBlocked =
    options?.accessMode !== "restricted" ||
    options?.hasStandardTrustReaders !== false;
  const rawCreate =
    Boolean(directAgentRow?.canCreate) ||
    ownedByActorTeam ||
    teamRows.some((r) => r.canCreate);
  const rawUpdate =
    Boolean(directAgentRow?.canUpdate) ||
    ownedByActorTeam ||
    teamRows.some((r) => r.canUpdate);
  const rawDelete =
    Boolean(directAgentRow?.canDelete) ||
    ownedByActorTeam ||
    teamRows.some((r) => r.canDelete);
  const rawManageSchema =
    Boolean(actor.canManageRecordDatabases) &&
    !actor.unverifiedRun &&
    (Boolean(directAgentRow?.canManageSchema) ||
      ownedByActorTeam ||
      teamRows.some((r) => r.canManageSchema));

  let effectivePerms: Record<RecordPermissionAction, boolean> = {
    read:
      Boolean(directAgentRow?.canRead) ||
      ownedByActorTeam ||
      teamRows.some((r) => r.canRead),
    create: writesBlocked ? false : rawCreate,
    update: writesBlocked ? false : rawUpdate,
    delete: writesBlocked ? false : rawDelete,
    manage_schema: writesBlocked ? false : rawManageSchema,
  };

  // Enforce per-action agent ∩ every responsibleUser intersection for any team-scoped DB.
  if (responsibleUserIds.length > 0 && isTeamScoped) {
    for (const uid of responsibleUserIds) {
      const uidTeams = actor.responsibleUserTeamsByUserId?.[uid] ?? responsibleUserTeamIds;
      const respPerms = evaluateResponsibleUserDatabasePermissions(
        uid,
        uidTeams,
        database,
        permissionRows,
      );
      effectivePerms = intersectDatabasePermissions(effectivePerms, respPerms);
    }
  }

  return effectivePerms;
}

export async function buildAgentRecordServiceActor(
  db: DbOrTx,
  authActor: AuthorizationActor,
  companyId: string,
): Promise<RecordServiceActor> {
  const agentId = authActor.type === "agent" ? (authActor.agentId ?? null) : null;
  const responsibleUserIds =
    authActor.type === "agent"
      ? [
          ...new Set(
            [authActor.onBehalfOfUserId, authActor.authorizingUserId].filter(
              (id): id is string => Boolean(id),
            ),
          ),
        ]
      : [];
  const [trust, actorTeamIds, ...responsibleTeamLists] = await Promise.all([
    resolveAgentTrustForRecords(db, authActor, companyId),
    agentId ? getActorTeamIds(db, companyId, "agent", agentId) : Promise.resolve([]),
    ...responsibleUserIds.map((uid) => getActorTeamIds(db, companyId, "user", uid)),
  ]);
  const responsibleUserTeamsByUserId: Record<string, string[]> = {};
  for (let i = 0; i < responsibleUserIds.length; i += 1) {
    responsibleUserTeamsByUserId[responsibleUserIds[i]!] = responsibleTeamLists[i] ?? [];
  }
  const responsibleUserTeamIds =
    responsibleTeamLists.length === 0
      ? []
      : responsibleTeamLists.reduce((acc, list) => acc.filter((id) => list.includes(id)));
  return {
    actorType: "agent",
    actorId: agentId ?? "unknown-agent",
    userId: null,
    agentId,
    runId: authActor.type === "agent" ? (authActor.runId ?? null) : null,
    agentRole: trust.agentRole,
    actorTeamIds,
    responsibleUserTeamIds,
    responsibleUserTeamsByUserId,
    authActor,
    trustPreset: trust.trustPreset,
    isPositivelyLowTrust: trust.isPositivelyLowTrust,
    canManageRecordDatabases: trust.canManageRecordDatabases,
    unverifiedRun: trust.unverifiedRun,
    sourceIssueId: trust.sourceIssueId,
    trustDeniedDetail: trust.trustDeniedDetail,
  };
}

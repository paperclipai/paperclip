import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  channelAccessMembers,
  channels,
  heartbeatRuns,
  issueAccessGrants,
  issues,
  projectAccessMembers,
  projects,
  teamMembers,
  teams,
} from "@paperclipai/db";
import { inUuidArray, isCanonicalUuid } from "../database-id-filter.js";
import { forbidden } from "../errors.js";
import { logActivitiesBatch } from "./activity-log.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";

/** Query/transaction surface needed by low-trust privacy checks. */
export type LowTrustPrivacyDb = Pick<Db, "select" | "insert" | "update" | "execute" | "transaction">;

export const LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE = "low_trust_mixed_trust_write_blocked";
export const OPEN_TASK_STANDARD_TRUST_READER = "company_open";

export const HUMAN_ONLY_RECORD_ROLES: ReadonlySet<string> = new Set([
  "user",
  "owner",
  "admin",
  "operator",
  "member",
  "viewer",
]);

export interface LowTrustPrivacyActor {
  type?: "board" | "agent" | "none" | "user" | "system" | "plugin";
  agentId?: string | null;
  runId?: string | null;
}

export interface LowTrustAutoUnassignActor {
  actorType: "agent" | "user" | "system" | "plugin";
  actorId: string;
  agentId?: string | null;
  runId?: string | null;
  agentApiKeyId?: string | null;
  reason?: string;
}

export interface LowTrustIssueTarget {
  id: string;
  companyId?: string;
  visibility?: string | null;
  scope?: string | null;
  conversationAgentId?: string | null;
  privacyRootIssueId?: string | null;
  privacyParentIssueId?: string | null;
  projectId?: string | null;
  channelId?: string | null;
  assigneeAgentId?: string | null;
  executionPolicy?: unknown;
}

export interface LowTrustTaskCreationInput {
  /** Raw visibility from the incoming request body before zod defaults are applied. */
  rawVisibility?: unknown;
  assigneeAgentId?: string | null;
  parentId?: string | null;
  projectId?: string | null;
  channelId?: string | null;
  executionPolicy?: unknown;
}

export interface LowTrustTaskUpdateInput {
  visibility?: unknown;
  assigneeAgentId?: string | null;
  parentId?: string | null;
  projectId?: string | null;
  channelId?: string | null;
}

export interface LowTrustSubtreeAssignee {
  issueId: string;
  identifier: string | null;
  agentId: string;
  agentName: string;
  isRoot: boolean;
}

export interface AutoUnassignedLowTrustAssignee {
  issueId: string;
  previousAssigneeAgentId: string;
}

function isAgentPolicyPositivelyLowTrust(
  companyId: string,
  agent: { companyId?: string | null; permissions?: unknown } | null | undefined,
): boolean {
  if (!agent) return false;
  const resolution = resolveCoreTrustPreset({ companyId, agent });
  return (
    resolution.kind === "low_trust_review" ||
    (resolution.kind === "denied" && resolution.reason === "missing_low_trust_boundary_scope")
  );
}

export async function areAgentsPositivelyLowTrust(
  db: LowTrustPrivacyDb,
  companyId: string,
  agentIds: readonly string[],
): Promise<Map<string, boolean>> {
  const uniqueIds = [...new Set(agentIds.filter((id): id is string => Boolean(id)))];
  const result = new Map<string, boolean>();
  if (uniqueIds.length === 0 || typeof db?.select !== "function") return result;

  const rows = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, uniqueIds)));

  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const agentId of uniqueIds) {
    result.set(agentId, isAgentPolicyPositivelyLowTrust(companyId, byId.get(agentId)));
  }
  return result;
}

/**
 * Returns true only when the agent exists in the company and resolves positively
 * to `low_trust_review`. Fails closed (`false`) if the agent is missing, belongs
 * to another company, or has an ambiguous/invalid trust policy.
 */
export async function isAgentPositivelyLowTrust(
  db: LowTrustPrivacyDb,
  companyId: string,
  agentId: string,
): Promise<boolean> {
  if (!agentId) return false;
  const map = await areAgentsPositivelyLowTrust(db, companyId, [agentId]);
  return map.get(agentId) === true;
}

/**
 * Returns true if any non-archived team in `teamIds` has at least one active
 * agent member that is not positively `low_trust_review`.
 */
export async function teamContainsStandardTrustAgents(
  db: LowTrustPrivacyDb,
  companyId: string,
  teamIds: readonly string[],
): Promise<boolean> {
  const uniqueTeamIds = [...new Set(teamIds.filter(isCanonicalUuid))];
  if (uniqueTeamIds.length === 0 || typeof db?.select !== "function") return false;

  const teamAgentRows = await db
    .select({ subjectId: teamMembers.subjectId })
    .from(teamMembers)
    .innerJoin(
      teams,
      and(
        eq(teams.id, teamMembers.teamId),
        eq(teams.companyId, teamMembers.companyId),
        isNull(teams.archivedAt),
      ),
    )
    .where(
      and(
        eq(teamMembers.companyId, companyId),
        inUuidArray(teamMembers.teamId, uniqueTeamIds),
        eq(teamMembers.subjectType, "agent"),
      ),
    );
  const agentIds = [...new Set(teamAgentRows.map((row) => row.subjectId))];
  if (agentIds.length === 0) return false;

  const lowTrustMap = await areAgentsPositivelyLowTrust(db, companyId, agentIds);
  return agentIds.some((agentId) => !lowTrustMap.get(agentId));
}

/**
 * Resolves whether the acting principal is running under `low_trust_review` across
 * all policy sources (agent, project, issue, and run). Non-agent actors return `false`.
 * Invalid/denied trust policies fail closed with 403.
 */
export async function isActorLowTrustReview(
  db: LowTrustPrivacyDb,
  companyId: string,
  actor: LowTrustPrivacyActor | null | undefined,
  context?: {
    issue?: { companyId?: string | null; projectId?: string | null; executionPolicy?: unknown } | null;
    projectId?: string | null;
  },
): Promise<boolean> {
  if (!actor || actor.type !== "agent" || !actor.agentId || typeof db?.select !== "function") {
    return false;
  }

  const projectId = context?.projectId ?? context?.issue?.projectId ?? null;
  const [agent, run, project] = await Promise.all([
    db
      .select({
        id: agents.id,
        companyId: agents.companyId,
        permissions: agents.permissions,
      })
      .from(agents)
      .where(and(eq(agents.id, actor.agentId), eq(agents.companyId, companyId)))
      .then((rows) => rows[0] ?? null),
    actor.runId
      ? db
          .select({
            id: heartbeatRuns.id,
            agentId: heartbeatRuns.agentId,
            companyId: heartbeatRuns.companyId,
            contextSnapshot: heartbeatRuns.contextSnapshot,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, actor.runId), eq(heartbeatRuns.companyId, companyId)))
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    projectId
      ? db
          .select({
            id: projects.id,
            companyId: projects.companyId,
            executionWorkspacePolicy: projects.executionWorkspacePolicy,
          })
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  if (!agent) return false;

  const runContext =
    run?.agentId === agent.id &&
    run.contextSnapshot &&
    typeof run.contextSnapshot === "object" &&
    !Array.isArray(run.contextSnapshot)
      ? (run.contextSnapshot as Record<string, unknown>)
      : null;
  const runExecutionPolicy =
    runContext?.executionPolicy &&
    typeof runContext.executionPolicy === "object" &&
    !Array.isArray(runContext.executionPolicy)
      ? (runContext.executionPolicy as Record<string, unknown>)
      : null;

  const resolution = resolveCoreTrustPreset({
    companyId,
    agent,
    project,
    issue: context?.issue
      ? {
          companyId: context.issue.companyId ?? companyId,
          executionPolicy: context.issue.executionPolicy,
        }
      : null,
    run: runExecutionPolicy ? { companyId, executionPolicy: runExecutionPolicy } : null,
  });

  if (resolution.kind === "low_trust_review") return true;
  if (resolution.kind === "denied") {
    if (resolution.reason === "missing_low_trust_boundary_scope") return true;
    throw forbidden(resolution.detail);
  }
  return false;
}

/**
 * Checks all 4 read-access sources for standard-trust agent readers on an issue:
 * 1) Open task (`visibility !== "private" && privacyRootIssueId === null`)
 * 2) Current `assigneeAgentId` is not positively low-trust
 * 3) Active (`revokedAt IS NULL`) `issue_access_grants` on the issue or any private ancestor
 *    along `privacyParentIssueId` with `subjectType === "agent"` not positively low-trust
 * 4) `project_access_members` on the issue's private project or any private ancestor's
 *    private project with `subjectType === "agent"` not positively low-trust
 */
export async function findStandardTrustAgentReadersForIssue(
  db: LowTrustPrivacyDb,
  companyId: string,
  issue: LowTrustIssueTarget,
  options?: { excludeAgentId?: string | null },
): Promise<string[]> {
  // A 1:1 agent direct chat (`conversationAgentId != null`) is strictly scoped to
  // that agent and its responsible human — never company-open to other agents,
  // even when `visibility` is `"open"`.
  const isDirectAgentChat = Boolean(issue.conversationAgentId);
  if (!isDirectAgentChat && issue.visibility !== "private" && (issue.privacyRootIssueId ?? null) === null) {
    return [OPEN_TASK_STANDARD_TRUST_READER];
  }

  const ancestry = await db
    .select({
      id: issues.id,
      projectId: issues.projectId,
      channelId: issues.channelId,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issues)
    .where(
      inArray(
        issues.id,
        sql`(
          with recursive ancestry as (
            select id, company_id, privacy_parent_issue_id
            from issues
            where id = ${issue.id} and company_id = ${companyId}
            union
            select p.id, p.company_id, p.privacy_parent_issue_id
            from issues p
            join ancestry c
              on p.id = c.privacy_parent_issue_id and p.company_id = c.company_id
            where p.visibility = 'private'
               or p.privacy_root_issue_id is not null
               or exists (select 1 from projects pp where pp.id = p.project_id and pp.visibility = 'private')
               or exists (select 1 from channels ch where ch.id = p.channel_id and ch.company_id = p.company_id and ch.visibility = 'private')
          )
          select id from ancestry
        )`,
      ),
    );

  const ancestryIssueIds = ancestry.length > 0 ? ancestry.map((row) => row.id) : [issue.id];
  const candidateAgentIds = new Set<string>();

  if (isDirectAgentChat && issue.conversationAgentId) {
    candidateAgentIds.add(issue.conversationAgentId);
  }
  if (issue.assigneeAgentId) {
    candidateAgentIds.add(issue.assigneeAgentId);
  }
  for (const row of ancestry) {
    if (row.assigneeAgentId) {
      candidateAgentIds.add(row.assigneeAgentId);
    }
  }

  const privateProjectIds = [
    ...new Set([
      ...(issue.projectId ? [issue.projectId] : []),
      ...ancestry.flatMap((row) => (row.projectId ? [row.projectId] : [])),
    ]),
  ];
  const privateChannelIds = [
    ...new Set([
      ...(issue.channelId ? [issue.channelId] : []),
      ...ancestry.flatMap((row) => (row.channelId ? [row.channelId] : [])),
    ]),
  ];

  const [grantRows, privateProjectRows, projectMemberRows, privateChannelRows, channelMemberRows] = await Promise.all([
    db
      .select({
        subjectType: issueAccessGrants.subjectType,
        subjectId: issueAccessGrants.subjectId,
      })
      .from(issueAccessGrants)
      .where(
        and(
          inUuidArray(issueAccessGrants.issueId, ancestryIssueIds),
          inArray(issueAccessGrants.subjectType, ["agent", "team"]),
          isNull(issueAccessGrants.revokedAt),
        ),
      ),
    privateProjectIds.length > 0
      ? db
          .select({ ownerTeamId: projects.ownerTeamId })
          .from(projects)
          .where(
            and(
              eq(projects.companyId, companyId),
              inUuidArray(projects.id, privateProjectIds),
              eq(projects.visibility, "private"),
            ),
          )
      : Promise.resolve([]),
    privateProjectIds.length > 0
      ? db
          .select({
            subjectType: projectAccessMembers.subjectType,
            subjectId: projectAccessMembers.subjectId,
          })
          .from(projectAccessMembers)
          .innerJoin(
            projects,
            and(
              eq(projects.id, projectAccessMembers.projectId),
              eq(projects.companyId, companyId),
              eq(projects.visibility, "private"),
            ),
          )
          .where(
            and(
              eq(projectAccessMembers.companyId, companyId),
              inUuidArray(projectAccessMembers.projectId, privateProjectIds),
              inArray(projectAccessMembers.subjectType, ["agent", "team"]),
            ),
          )
      : Promise.resolve([]),
    privateChannelIds.length > 0
      ? db
          .select({
            createdByAgentId: channels.createdByAgentId,
            ownerTeamId: channels.ownerTeamId,
          })
          .from(channels)
          .where(
            and(
              eq(channels.companyId, companyId),
              inUuidArray(channels.id, privateChannelIds),
              eq(channels.visibility, "private"),
            ),
          )
      : Promise.resolve([]),
    privateChannelIds.length > 0
      ? db
          .select({
            subjectType: channelAccessMembers.subjectType,
            subjectId: channelAccessMembers.subjectId,
          })
          .from(channelAccessMembers)
          .innerJoin(
            channels,
            and(
              eq(channels.id, channelAccessMembers.channelId),
              eq(channels.companyId, companyId),
              eq(channels.visibility, "private"),
            ),
          )
          .where(
            and(
              eq(channelAccessMembers.companyId, companyId),
              inUuidArray(channelAccessMembers.channelId, privateChannelIds),
              inArray(channelAccessMembers.subjectType, ["agent", "team"]),
            ),
          )
      : Promise.resolve([]),
  ]);

  const candidateTeamIds = new Set<string>();
  for (const row of grantRows) {
    if (row.subjectType === "team") candidateTeamIds.add(row.subjectId);
    else candidateAgentIds.add(row.subjectId);
  }
  for (const row of privateProjectRows) {
    if (row.ownerTeamId) candidateTeamIds.add(row.ownerTeamId);
  }
  for (const row of projectMemberRows) {
    if (row.subjectType === "team") candidateTeamIds.add(row.subjectId);
    else candidateAgentIds.add(row.subjectId);
  }
  for (const row of privateChannelRows) {
    if (row.createdByAgentId) candidateAgentIds.add(row.createdByAgentId);
    if (row.ownerTeamId) candidateTeamIds.add(row.ownerTeamId);
  }
  for (const row of channelMemberRows) {
    if (row.subjectType === "team") candidateTeamIds.add(row.subjectId);
    else candidateAgentIds.add(row.subjectId);
  }
  if (candidateTeamIds.size > 0) {
    const teamAgentRows = await db
      .select({ subjectId: teamMembers.subjectId })
      .from(teamMembers)
      .innerJoin(
        teams,
        and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
      )
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          inUuidArray(teamMembers.teamId, [...candidateTeamIds]),
          eq(teamMembers.subjectType, "agent"),
          isNull(teams.archivedAt),
        ),
      );
    for (const row of teamAgentRows) candidateAgentIds.add(row.subjectId);
  }
  if (options?.excludeAgentId) {
    candidateAgentIds.delete(options.excludeAgentId);
  }

  if (candidateAgentIds.size === 0) return [];

  const allCandidates = [...candidateAgentIds];
  const lowTrustMap = await areAgentsPositivelyLowTrust(db, companyId, allCandidates);
  return allCandidates.filter((agentId) => !lowTrustMap.get(agentId));
}

export async function findStandardTrustAgentMembersForPrivateProject(
  db: LowTrustPrivacyDb,
  companyId: string,
  projectId: string,
): Promise<string[]> {
  const [project] = await db
    .select({ id: projects.id, visibility: projects.visibility, ownerTeamId: projects.ownerTeamId })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
    .limit(1);

  if (!project || project.visibility !== "private") return [];

  const memberRows = await db
    .select({
      subjectType: projectAccessMembers.subjectType,
      subjectId: projectAccessMembers.subjectId,
    })
    .from(projectAccessMembers)
    .where(
      and(
        eq(projectAccessMembers.companyId, companyId),
        eq(projectAccessMembers.projectId, project.id),
        inArray(projectAccessMembers.subjectType, ["agent", "team"]),
      ),
    );

  const agentIdsSet = new Set<string>();
  const teamIdsSet = new Set<string>(project.ownerTeamId ? [project.ownerTeamId] : []);
  for (const row of memberRows) {
    if (row.subjectType === "team") teamIdsSet.add(row.subjectId);
    else agentIdsSet.add(row.subjectId);
  }
  if (teamIdsSet.size > 0) {
    const teamAgentRows = await db
      .select({ subjectId: teamMembers.subjectId })
      .from(teamMembers)
      .innerJoin(
        teams,
        and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
      )
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          inUuidArray(teamMembers.teamId, [...teamIdsSet]),
          eq(teamMembers.subjectType, "agent"),
          isNull(teams.archivedAt),
        ),
      );
    for (const row of teamAgentRows) agentIdsSet.add(row.subjectId);
  }

  if (agentIdsSet.size === 0) return [];

  const agentIds = [...agentIdsSet];
  const lowTrustMap = await areAgentsPositivelyLowTrust(db, companyId, agentIds);
  return agentIds.filter((agentId) => !lowTrustMap.get(agentId));
}

export async function findStandardTrustAgentMembersForPrivateChannel(
  db: LowTrustPrivacyDb,
  companyId: string,
  channelId: string,
): Promise<string[]> {
  const [channel] = await db
    .select({
      id: channels.id,
      visibility: channels.visibility,
      createdByAgentId: channels.createdByAgentId,
      ownerTeamId: channels.ownerTeamId,
    })
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.companyId, companyId)))
    .limit(1);

  if (!channel || channel.visibility !== "private") return [];

  const memberRows = await db
    .select({
      subjectType: channelAccessMembers.subjectType,
      subjectId: channelAccessMembers.subjectId,
    })
    .from(channelAccessMembers)
    .where(
      and(
        eq(channelAccessMembers.companyId, companyId),
        eq(channelAccessMembers.channelId, channel.id),
        inArray(channelAccessMembers.subjectType, ["agent", "team"]),
      ),
    );

  const agentIdsSet = new Set<string>(channel.createdByAgentId ? [channel.createdByAgentId] : []);
  const teamIdsSet = new Set<string>(channel.ownerTeamId ? [channel.ownerTeamId] : []);
  for (const row of memberRows) {
    if (row.subjectType === "team") teamIdsSet.add(row.subjectId);
    else agentIdsSet.add(row.subjectId);
  }
  if (teamIdsSet.size > 0) {
    const teamAgentRows = await db
      .select({ subjectId: teamMembers.subjectId })
      .from(teamMembers)
      .innerJoin(
        teams,
        and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
      )
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          inUuidArray(teamMembers.teamId, [...teamIdsSet]),
          eq(teamMembers.subjectType, "agent"),
          isNull(teams.archivedAt),
        ),
      );
    for (const row of teamAgentRows) agentIdsSet.add(row.subjectId);
  }
  if (agentIdsSet.size === 0) return [];

  const agentIds = [...agentIdsSet];
  const lowTrustMap = await areAgentsPositivelyLowTrust(db, companyId, agentIds);
  return agentIds.filter((agentId) => !lowTrustMap.get(agentId));
}

/**
 * When the actor is a `low_trust_review` agent, re-checks live DB state for the
 * target task and throws 403 (`low_trust_mixed_trust_write_blocked`) if the task
 * is open or readable by any standard-trust agent.
 */
export async function assertLowTrustTaskWriteAllowed(
  db: LowTrustPrivacyDb,
  companyId: string,
  issue: LowTrustIssueTarget,
  actor: LowTrustPrivacyActor | null | undefined,
  options?: { lockForUpdate?: boolean; forceLowTrustWriter?: boolean },
): Promise<void> {
  if (!options?.forceLowTrustWriter && (!actor || actor.type !== "agent" || !actor.agentId)) {
    return;
  }
  if (typeof db?.select !== "function") return;

  const liveQuery = db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      visibility: issues.visibility,
      scope: issues.scope,
      conversationAgentId: issues.conversationAgentId,
      privacyRootIssueId: issues.privacyRootIssueId,
      privacyParentIssueId: issues.privacyParentIssueId,
      projectId: issues.projectId,
      channelId: issues.channelId,
      assigneeAgentId: issues.assigneeAgentId,
      executionPolicy: issues.executionPolicy,
    })
    .from(issues)
    .where(and(eq(issues.id, issue.id), eq(issues.companyId, companyId)));
  const [liveIssue] = options?.lockForUpdate ? await liveQuery.for("no key update") : await liveQuery;

  if (!liveIssue) return;

  if (!options?.forceLowTrustWriter) {
    const isLowTrust = await isActorLowTrustReview(db, companyId, actor, { issue: liveIssue });
    if (!isLowTrust) return;
  }

  // If the acting agent is a standard-trust agent running under a contained
  // issue/project/run `low_trust_review` policy, exclude the acting agent itself
  // from reader checks so it can work on its own private task without deadlocking
  // against itself, while still blocking open tasks or any other standard-trust reader.
  const actorIsAgentLowTrust = actor?.agentId
    ? await isAgentPositivelyLowTrust(db, companyId, actor.agentId)
    : false;
  const standardReaders = await findStandardTrustAgentReadersForIssue(db, companyId, liveIssue, {
    excludeAgentId: !actorIsAgentLowTrust ? (actor?.agentId ?? null) : null,
  });
  if (standardReaders.length > 0) {
    throw forbidden(
      "Low-trust agents cannot write to tasks that are open or readable by standard-trust agents.",
      { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE, issueId: liveIssue.id },
    );
  }
}

/**
 * Validates task creation for a `low_trust_review` actor.
 * Returns `{ visibility: "private" }` when the actor is low-trust (forcing private
 * visibility when omitted), or `null` when the actor is not low-trust.
 */
export async function assertLowTrustTaskCreationAllowed(
  db: LowTrustPrivacyDb,
  companyId: string,
  input: LowTrustTaskCreationInput,
  actor: LowTrustPrivacyActor | null | undefined,
): Promise<{ visibility: "private" } | null> {
  const isLowTrust = await isActorLowTrustReview(db, companyId, actor, {
    projectId: input.projectId ?? null,
    issue: input.executionPolicy !== undefined ? { companyId, executionPolicy: input.executionPolicy } : null,
  });
  if (!isLowTrust) return null;

  if (input.rawVisibility === "open") {
    throw forbidden("Low-trust agents cannot create open tasks.", {
      code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE,
    });
  }

  if (input.assigneeAgentId) {
    const assigneeIsLowTrust = await isAgentPositivelyLowTrust(db, companyId, input.assigneeAgentId);
    if (!assigneeIsLowTrust) {
      throw forbidden("Low-trust agents cannot assign tasks to standard-trust agents.", {
        code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE,
      });
    }
  }

  if (input.parentId) {
    const [parent] = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
        privacyParentIssueId: issues.privacyParentIssueId,
        projectId: issues.projectId,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(and(eq(issues.id, input.parentId), eq(issues.companyId, companyId)))
      .limit(1);

    // Creating a private child under an open parent is allowed; only block when
    // the parent is private and readable by a standard-trust agent.
    if (parent && (parent.visibility === "private" || parent.privacyRootIssueId !== null)) {
      const parentStandardReaders = await findStandardTrustAgentReadersForIssue(db, companyId, parent);
      if (parentStandardReaders.length > 0) {
        throw forbidden(
          "Low-trust agents cannot create tasks under a private parent readable by standard-trust agents.",
          { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE, parentId: parent.id },
        );
      }
    }
  }

  if (input.projectId) {
    const standardProjectMembers = await findStandardTrustAgentMembersForPrivateProject(
      db,
      companyId,
      input.projectId,
    );
    if (standardProjectMembers.length > 0) {
      throw forbidden(
        "Low-trust agents cannot create tasks in a private project readable by standard-trust agents.",
        { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE, projectId: input.projectId },
      );
    }
  }

  if (input.channelId) {
    const standardChannelMembers = await findStandardTrustAgentMembersForPrivateChannel(
      db,
      companyId,
      input.channelId,
    );
    if (standardChannelMembers.length > 0) {
      throw forbidden(
        "Low-trust agents cannot create tasks in a private channel readable by standard-trust agents.",
        { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE, channelId: input.channelId },
      );
    }
  }

  return { visibility: "private" };
}

/**
 * Validates a batch of already-classified low-trust task creations in O(1)
 * batched queries (no per-item DB lookups inside a loop).
 */
export async function assertLowTrustTaskCreationBatchAllowed(
  db: LowTrustPrivacyDb,
  companyId: string,
  items: readonly LowTrustTaskCreationInput[],
): Promise<void> {
  if (items.length === 0 || typeof db?.select !== "function") return;

  for (const item of items) {
    if (item.rawVisibility === "open") {
      throw forbidden("Low-trust agents cannot create open tasks.", {
        code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE,
      });
    }
  }

  const uniqueAssigneeIds = [
    ...new Set(items.map((item) => item.assigneeAgentId).filter((id): id is string => Boolean(id))),
  ];
  const uniqueParentIds = [
    ...new Set(items.map((item) => item.parentId).filter((id): id is string => Boolean(id))),
  ];
  const uniqueProjectIds = [
    ...new Set(items.map((item) => item.projectId).filter((id): id is string => Boolean(id))),
  ];
  const uniqueChannelIds = [
    ...new Set(items.map((item) => item.channelId).filter((id): id is string => Boolean(id))),
  ];

  // 1. Assignees: all assigned agents must be positively low-trust.
  if (uniqueAssigneeIds.length > 0) {
    const lowTrustMap = await areAgentsPositivelyLowTrust(db, companyId, uniqueAssigneeIds);
    for (const assigneeId of uniqueAssigneeIds) {
      if (lowTrustMap.get(assigneeId) !== true) {
        throw forbidden("Low-trust agents cannot assign tasks to standard-trust agents.", {
          code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE,
        });
      }
    }
  }

  // 2. Private parents: load all referenced parents and check private ancestry in one batch.
  if (uniqueParentIds.length > 0) {
    const parentRows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
        privacyParentIssueId: issues.privacyParentIssueId,
        projectId: issues.projectId,
        channelId: issues.channelId,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, uniqueParentIds)));

    const privateParents = parentRows.filter(
      (parent) => parent.visibility === "private" || parent.privacyRootIssueId !== null,
    );
    if (privateParents.length > 0) {
      const privateParentIds = privateParents.map((p) => p.id);
      const idListSql = sql.join(
        privateParentIds.map((id) => sql`${id}`),
        sql`, `,
      );
      const ancestry = await db
        .select({
          id: issues.id,
          projectId: issues.projectId,
          channelId: issues.channelId,
          assigneeAgentId: issues.assigneeAgentId,
        })
        .from(issues)
        .where(
          inArray(
            issues.id,
            sql`(
              with recursive ancestry as (
                select id, company_id, privacy_parent_issue_id
                from issues
                where id in (${idListSql}) and company_id = ${companyId}
                union
                select p.id, p.company_id, p.privacy_parent_issue_id
                from issues p
                join ancestry c
                  on p.id = c.privacy_parent_issue_id and p.company_id = c.company_id
                where p.visibility = 'private'
                   or p.privacy_root_issue_id is not null
                   or exists (select 1 from projects pp where pp.id = p.project_id and pp.visibility = 'private')
                   or exists (select 1 from channels ch where ch.id = p.channel_id and ch.company_id = p.company_id and ch.visibility = 'private')
              )
              select id from ancestry
            )`,
          ),
        );

      const ancestryIssueIds = [
        ...new Set([...privateParentIds, ...ancestry.map((row) => row.id)]),
      ];
      const candidateAgentIds = new Set<string>();
      const candidateTeamIds = new Set<string>();
      for (const parent of privateParents) {
        if (parent.assigneeAgentId) candidateAgentIds.add(parent.assigneeAgentId);
      }
      for (const row of ancestry) {
        if (row.assigneeAgentId) candidateAgentIds.add(row.assigneeAgentId);
      }

      const ancestryProjectIds = [
        ...new Set([
          ...privateParents.flatMap((p) => (p.projectId ? [p.projectId] : [])),
          ...ancestry.flatMap((row) => (row.projectId ? [row.projectId] : [])),
        ]),
      ];
      const ancestryChannelIds = [
        ...new Set([
          ...privateParents.flatMap((p) => (p.channelId ? [p.channelId] : [])),
          ...ancestry.flatMap((row) => (row.channelId ? [row.channelId] : [])),
        ]),
      ];

      const [grantRows, privateProjRows, projMemberRows, privateChanRows, chanMemberRows] =
        await Promise.all([
          db
            .select({
              subjectType: issueAccessGrants.subjectType,
              subjectId: issueAccessGrants.subjectId,
            })
            .from(issueAccessGrants)
            .where(
              and(
                inUuidArray(issueAccessGrants.issueId, ancestryIssueIds),
                inArray(issueAccessGrants.subjectType, ["agent", "team"]),
                isNull(issueAccessGrants.revokedAt),
              ),
            ),
          ancestryProjectIds.length > 0
            ? db
                .select({ id: projects.id, ownerTeamId: projects.ownerTeamId })
                .from(projects)
                .where(
                  and(
                    eq(projects.companyId, companyId),
                    inUuidArray(projects.id, ancestryProjectIds),
                    eq(projects.visibility, "private"),
                  ),
                )
            : Promise.resolve([]),
          ancestryProjectIds.length > 0
            ? db
                .select({
                  projectId: projectAccessMembers.projectId,
                  subjectType: projectAccessMembers.subjectType,
                  subjectId: projectAccessMembers.subjectId,
                })
                .from(projectAccessMembers)
                .innerJoin(
                  projects,
                  and(
                    eq(projects.id, projectAccessMembers.projectId),
                    eq(projects.companyId, projectAccessMembers.companyId),
                  ),
                )
                .where(
                  and(
                    eq(projectAccessMembers.companyId, companyId),
                    inUuidArray(projectAccessMembers.projectId, ancestryProjectIds),
                    eq(projects.visibility, "private"),
                    inArray(projectAccessMembers.subjectType, ["agent", "team"]),
                  ),
                )
            : Promise.resolve([]),
          ancestryChannelIds.length > 0
            ? db
                .select({
                  id: channels.id,
                  createdByAgentId: channels.createdByAgentId,
                  ownerTeamId: channels.ownerTeamId,
                })
                .from(channels)
                .where(
                  and(
                    eq(channels.companyId, companyId),
                    inUuidArray(channels.id, ancestryChannelIds),
                    eq(channels.visibility, "private"),
                  ),
                )
            : Promise.resolve([]),
          ancestryChannelIds.length > 0
            ? db
                .select({
                  channelId: channelAccessMembers.channelId,
                  subjectType: channelAccessMembers.subjectType,
                  subjectId: channelAccessMembers.subjectId,
                })
                .from(channelAccessMembers)
                .innerJoin(
                  channels,
                  and(
                    eq(channels.id, channelAccessMembers.channelId),
                    eq(channels.companyId, channelAccessMembers.companyId),
                  ),
                )
                .where(
                  and(
                    eq(channelAccessMembers.companyId, companyId),
                    inUuidArray(channelAccessMembers.channelId, ancestryChannelIds),
                    eq(channels.visibility, "private"),
                    inArray(channelAccessMembers.subjectType, ["agent", "team"]),
                  ),
                )
            : Promise.resolve([]),
        ]);

      for (const row of grantRows) {
        if (row.subjectType === "team") candidateTeamIds.add(row.subjectId);
        else candidateAgentIds.add(row.subjectId);
      }
      for (const row of privateProjRows) {
        if (row.ownerTeamId) candidateTeamIds.add(row.ownerTeamId);
      }
      for (const row of projMemberRows) {
        if (row.subjectType === "team") candidateTeamIds.add(row.subjectId);
        else candidateAgentIds.add(row.subjectId);
      }
      for (const row of privateChanRows) {
        if (row.createdByAgentId) candidateAgentIds.add(row.createdByAgentId);
        if (row.ownerTeamId) candidateTeamIds.add(row.ownerTeamId);
      }
      for (const row of chanMemberRows) {
        if (row.subjectType === "team") candidateTeamIds.add(row.subjectId);
        else candidateAgentIds.add(row.subjectId);
      }

      if (candidateTeamIds.size > 0) {
        const teamAgentRows = await db
          .select({ subjectId: teamMembers.subjectId })
          .from(teamMembers)
          .innerJoin(
            teams,
            and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
          )
          .where(
            and(
              eq(teamMembers.companyId, companyId),
              inUuidArray(teamMembers.teamId, [...candidateTeamIds]),
              eq(teamMembers.subjectType, "agent"),
              isNull(teams.archivedAt),
            ),
          );
        for (const row of teamAgentRows) candidateAgentIds.add(row.subjectId);
      }

      if (candidateAgentIds.size > 0) {
        const allCandidates = [...candidateAgentIds];
        const lowTrustMap = await areAgentsPositivelyLowTrust(db, companyId, allCandidates);
        if (allCandidates.some((agentId) => !lowTrustMap.get(agentId))) {
          throw forbidden(
            "Low-trust agents cannot create tasks under a private parent readable by standard-trust agents.",
            { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE },
          );
        }
      }
    }
  }

  // 3. Private projects: check all referenced private projects in one batch.
  if (uniqueProjectIds.length > 0) {
    const privateProjects = await db
      .select({ id: projects.id, ownerTeamId: projects.ownerTeamId })
      .from(projects)
      .where(
        and(
          eq(projects.companyId, companyId),
          inUuidArray(projects.id, uniqueProjectIds),
          eq(projects.visibility, "private"),
        ),
      );
    if (privateProjects.length > 0) {
      const privateProjectIds = privateProjects.map((p) => p.id);
      const memberRows = await db
        .select({
          subjectType: projectAccessMembers.subjectType,
          subjectId: projectAccessMembers.subjectId,
        })
        .from(projectAccessMembers)
        .where(
          and(
            eq(projectAccessMembers.companyId, companyId),
            inUuidArray(projectAccessMembers.projectId, privateProjectIds),
            inArray(projectAccessMembers.subjectType, ["agent", "team"]),
          ),
        );
      const agentIdsSet = new Set<string>();
      const teamIdsSet = new Set<string>(
        privateProjects.flatMap((p) => (p.ownerTeamId ? [p.ownerTeamId] : [])),
      );
      for (const row of memberRows) {
        if (row.subjectType === "team") teamIdsSet.add(row.subjectId);
        else agentIdsSet.add(row.subjectId);
      }
      if (teamIdsSet.size > 0) {
        const teamAgentRows = await db
          .select({ subjectId: teamMembers.subjectId })
          .from(teamMembers)
          .innerJoin(
            teams,
            and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
          )
          .where(
            and(
              eq(teamMembers.companyId, companyId),
              inUuidArray(teamMembers.teamId, [...teamIdsSet]),
              eq(teamMembers.subjectType, "agent"),
              isNull(teams.archivedAt),
            ),
          );
        for (const row of teamAgentRows) agentIdsSet.add(row.subjectId);
      }
      if (agentIdsSet.size > 0) {
        const agentIds = [...agentIdsSet];
        const lowTrustMap = await areAgentsPositivelyLowTrust(db, companyId, agentIds);
        if (agentIds.some((agentId) => !lowTrustMap.get(agentId))) {
          throw forbidden(
            "Low-trust agents cannot create tasks in a private project readable by standard-trust agents.",
            { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE },
          );
        }
      }
    }
  }

  // 4. Private channels: check all referenced private channels in one batch.
  if (uniqueChannelIds.length > 0) {
    const privateChannels = await db
      .select({
        id: channels.id,
        createdByAgentId: channels.createdByAgentId,
        ownerTeamId: channels.ownerTeamId,
      })
      .from(channels)
      .where(
        and(
          eq(channels.companyId, companyId),
          inUuidArray(channels.id, uniqueChannelIds),
          eq(channels.visibility, "private"),
        ),
      );
    if (privateChannels.length > 0) {
      const privateChannelIds = privateChannels.map((c) => c.id);
      const memberRows = await db
        .select({
          subjectType: channelAccessMembers.subjectType,
          subjectId: channelAccessMembers.subjectId,
        })
        .from(channelAccessMembers)
        .where(
          and(
            eq(channelAccessMembers.companyId, companyId),
            inUuidArray(channelAccessMembers.channelId, privateChannelIds),
            inArray(channelAccessMembers.subjectType, ["agent", "team"]),
          ),
        );
      const agentIdsSet = new Set<string>(
        privateChannels.flatMap((c) => (c.createdByAgentId ? [c.createdByAgentId] : [])),
      );
      const teamIdsSet = new Set<string>(
        privateChannels.flatMap((c) => (c.ownerTeamId ? [c.ownerTeamId] : [])),
      );
      for (const row of memberRows) {
        if (row.subjectType === "team") teamIdsSet.add(row.subjectId);
        else agentIdsSet.add(row.subjectId);
      }
      if (teamIdsSet.size > 0) {
        const teamAgentRows = await db
          .select({ subjectId: teamMembers.subjectId })
          .from(teamMembers)
          .innerJoin(
            teams,
            and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
          )
          .where(
            and(
              eq(teamMembers.companyId, companyId),
              inUuidArray(teamMembers.teamId, [...teamIdsSet]),
              eq(teamMembers.subjectType, "agent"),
              isNull(teams.archivedAt),
            ),
          );
        for (const row of teamAgentRows) agentIdsSet.add(row.subjectId);
      }
      if (agentIdsSet.size > 0) {
        const agentIds = [...agentIdsSet];
        const lowTrustMap = await areAgentsPositivelyLowTrust(db, companyId, agentIds);
        if (agentIds.some((agentId) => !lowTrustMap.get(agentId))) {
          throw forbidden(
            "Low-trust agents cannot create tasks in a private channel readable by standard-trust agents.",
            { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE },
          );
        }
      }
    }
  }
}

/**
 * Validates `PATCH /issues/:id` mutations for a `low_trust_review` actor, including
 * live mixed-trust write checks, visibility, reassignment, reparenting, and project moves.
 */
export async function assertLowTrustTaskUpdateAllowed(
  db: LowTrustPrivacyDb,
  companyId: string,
  existing: LowTrustIssueTarget,
  patch: LowTrustTaskUpdateInput,
  actor: LowTrustPrivacyActor | null | undefined,
): Promise<void> {
  const isLowTrust = await isActorLowTrustReview(db, companyId, actor, { issue: existing });
  if (!isLowTrust) return;

  await assertLowTrustTaskWriteAllowed(db, companyId, existing, actor);

  if (patch.visibility === "open") {
    throw forbidden("Low-trust agents cannot make tasks open.", {
      code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE,
      issueId: existing.id,
    });
  }

  if (patch.assigneeAgentId) {
    const assigneeIsLowTrust = await isAgentPositivelyLowTrust(db, companyId, patch.assigneeAgentId);
    if (!assigneeIsLowTrust) {
      throw forbidden("Low-trust agents cannot assign tasks to standard-trust agents.", {
        code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE,
        issueId: existing.id,
      });
    }
  }

  if (patch.parentId && patch.parentId !== existing.privacyParentIssueId) {
    const [parent] = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
        privacyParentIssueId: issues.privacyParentIssueId,
        projectId: issues.projectId,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(and(eq(issues.id, patch.parentId), eq(issues.companyId, companyId)))
      .limit(1);

    if (parent && (parent.visibility === "private" || parent.privacyRootIssueId !== null)) {
      const parentStandardReaders = await findStandardTrustAgentReadersForIssue(db, companyId, parent);
      if (parentStandardReaders.length > 0) {
        throw forbidden(
          "Low-trust agents cannot move tasks under a private parent readable by standard-trust agents.",
          { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE, issueId: existing.id, parentId: parent.id },
        );
      }
    }
  }

  if (patch.projectId && patch.projectId !== existing.projectId) {
    const standardProjectMembers = await findStandardTrustAgentMembersForPrivateProject(
      db,
      companyId,
      patch.projectId,
    );
    if (standardProjectMembers.length > 0) {
      throw forbidden(
        "Low-trust agents cannot move tasks into a private project readable by standard-trust agents.",
        { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE, issueId: existing.id, projectId: patch.projectId },
      );
    }
  }

  if (patch.channelId && patch.channelId !== existing.channelId) {
    const standardChannelMembers = await findStandardTrustAgentMembersForPrivateChannel(
      db,
      companyId,
      patch.channelId,
    );
    if (standardChannelMembers.length > 0) {
      throw forbidden(
        "Low-trust agents cannot move tasks into a private channel readable by standard-trust agents.",
        { code: LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE, issueId: existing.id, channelId: patch.channelId },
      );
    }
  }
}

/**
 * Finds all private descendants (excluding `rootIssueId`) in the subtree rooted at `rootIssueId`.
 */
export async function findPrivateDescendantsInSubtree(
  db: LowTrustPrivacyDb,
  companyId: string,
  rootIssueId: string,
) {
  return db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      visibility: issues.visibility,
      privacyRootIssueId: issues.privacyRootIssueId,
      privacyParentIssueId: issues.privacyParentIssueId,
      parentId: issues.parentId,
      projectId: issues.projectId,
      channelId: issues.channelId,
      status: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
      responsibleUserId: issues.responsibleUserId,
      createdByUserId: issues.createdByUserId,
    })
    .from(issues)
    .where(
      inArray(
        issues.id,
        sql`(
          with recursive descendants as (
            select i.id
            from issues i
            where i.id = ${rootIssueId} and i.company_id = ${companyId}
            union
            select i.id
            from issues i
            join descendants p
              on i.privacy_parent_issue_id = p.id or i.parent_id = p.id
            where i.company_id = ${companyId}
              and (i.visibility = 'private' or i.privacy_root_issue_id is not null)
          )
          select id from descendants where id <> ${rootIssueId}
        )`,
      ),
    );
}

/**
 * Finds all issue IDs in `rootIssueIds` plus all of their private descendants in a single CTE.
 */
export async function findPrivateSubtreeIssueIdsForRoots(
  db: LowTrustPrivacyDb,
  companyId: string,
  rootIssueIds: readonly string[],
): Promise<string[]> {
  const uniqueRootIds = [...new Set(rootIssueIds.filter((id): id is string => Boolean(id)))];
  if (uniqueRootIds.length === 0) return [];
  const rows = await db
    .select({ id: issues.id })
    .from(issues)
    .where(
      inArray(
        issues.id,
        sql`(
          with recursive descendants as (
            select i.id
            from issues i
            where i.company_id = ${companyId}
              and i.id = any(${sql.param(uniqueRootIds)}::uuid[])
            union
            select i.id
            from issues i
            join descendants p
              on i.privacy_parent_issue_id = p.id or i.parent_id = p.id
            where i.company_id = ${companyId}
              and (i.visibility = 'private' or i.privacy_root_issue_id is not null)
          )
          select id from descendants
        )`,
      ),
    );
  return rows.map((row) => row.id);
}

/**
 * Finds all issue IDs directly in `projectIds` plus all of their private descendants
 * (including descendants moved to another or null project).
 */
export async function findPrivateSubtreeIssueIdsForProjects(
  db: LowTrustPrivacyDb,
  companyId: string,
  projectIds: readonly string[],
): Promise<string[]> {
  const uniqueProjectIds = [...new Set(projectIds.filter((id): id is string => Boolean(id)))];
  if (uniqueProjectIds.length === 0) return [];
  const rows = await db
    .select({ id: issues.id })
    .from(issues)
    .where(
      inArray(
        issues.id,
        sql`(
          with recursive descendants as (
            select i.id
            from issues i
            where i.company_id = ${companyId}
              and i.project_id = any(${sql.param(uniqueProjectIds)}::uuid[])
            union
            select i.id
            from issues i
            join descendants p
              on i.privacy_parent_issue_id = p.id or i.parent_id = p.id
            where i.company_id = ${companyId}
              and (i.visibility = 'private' or i.privacy_root_issue_id is not null)
          )
          select id from descendants
        )`,
      ),
    );
  return rows.map((row) => row.id);
}

/**
 * Finds all issue IDs directly in `channelIds` plus all of their private descendants.
 */
export async function findPrivateSubtreeIssueIdsForChannels(
  db: LowTrustPrivacyDb,
  companyId: string,
  channelIds: readonly string[],
): Promise<string[]> {
  const uniqueChannelIds = [...new Set(channelIds.filter((id): id is string => Boolean(id)))];
  if (uniqueChannelIds.length === 0) return [];
  const rows = await db
    .select({ id: issues.id })
    .from(issues)
    .where(
      inArray(
        issues.id,
        sql`(
          with recursive descendants as (
            select i.id
            from issues i
            where i.company_id = ${companyId}
              and i.channel_id = any(${sql.param(uniqueChannelIds)}::uuid[])
            union
            select i.id
            from issues i
            join descendants p
              on i.privacy_parent_issue_id = p.id or i.parent_id = p.id
            where i.company_id = ${companyId}
              and (i.visibility = 'private' or i.privacy_root_issue_id is not null)
          )
          select id from descendants
        )`,
      ),
    );
  return rows.map((row) => row.id);
}

/**
 * Finds all private issues (and their private descendants) exposed to `teamId` via
 * team-owned/shared private projects, team-owned/shared private channels, or team
 * issue access grants.
 */
export async function findPrivateSubtreeIssueIdsForTeamExposure(
  db: LowTrustPrivacyDb,
  companyId: string,
  teamId: string,
): Promise<string[]> {
  if (!isCanonicalUuid(teamId)) return [];
  const [ownedPrivateProjects, sharedPrivateProjects, ownedPrivateChannels, sharedPrivateChannels, teamGrantedIssues] =
    await Promise.all([
      db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.companyId, companyId),
            eq(projects.ownerTeamId, teamId),
            eq(projects.visibility, "private"),
          ),
        ),
      db
        .select({ projectId: projectAccessMembers.projectId })
        .from(projectAccessMembers)
        .innerJoin(
          projects,
          and(
            eq(projects.id, projectAccessMembers.projectId),
            eq(projects.companyId, projectAccessMembers.companyId),
            eq(projects.visibility, "private"),
          ),
        )
        .where(
          and(
            eq(projectAccessMembers.companyId, companyId),
            eq(projectAccessMembers.subjectType, "team"),
            eq(projectAccessMembers.subjectId, teamId),
          ),
        ),
      db
        .select({ id: channels.id })
        .from(channels)
        .where(
          and(
            eq(channels.companyId, companyId),
            eq(channels.ownerTeamId, teamId),
            eq(channels.visibility, "private"),
          ),
        ),
      db
        .select({ channelId: channelAccessMembers.channelId })
        .from(channelAccessMembers)
        .innerJoin(
          channels,
          and(
            eq(channels.id, channelAccessMembers.channelId),
            eq(channels.companyId, channelAccessMembers.companyId),
            eq(channels.visibility, "private"),
          ),
        )
        .where(
          and(
            eq(channelAccessMembers.companyId, companyId),
            eq(channelAccessMembers.subjectType, "team"),
            eq(channelAccessMembers.subjectId, teamId),
          ),
        ),
      db
        .select({ issueId: issueAccessGrants.issueId })
        .from(issueAccessGrants)
        .innerJoin(
          issues,
          and(eq(issues.id, issueAccessGrants.issueId), eq(issues.companyId, companyId)),
        )
        .where(
          and(
            eq(issueAccessGrants.subjectType, "team"),
            eq(issueAccessGrants.subjectId, teamId),
            isNull(issueAccessGrants.revokedAt),
          ),
        ),
    ]);

  const projectIds = [
    ...new Set([
      ...ownedPrivateProjects.map((row) => row.id),
      ...sharedPrivateProjects.map((row) => row.projectId),
    ]),
  ];
  const channelIds = [
    ...new Set([
      ...ownedPrivateChannels.map((row) => row.id),
      ...sharedPrivateChannels.map((row) => row.channelId),
    ]),
  ];
  const rootIssueIds = [...new Set(teamGrantedIssues.map((row) => row.issueId))];

  const [projectIssues, channelIssues, grantedIssues] = await Promise.all([
    findPrivateSubtreeIssueIdsForProjects(db, companyId, projectIds),
    findPrivateSubtreeIssueIdsForChannels(db, companyId, channelIds),
    findPrivateSubtreeIssueIdsForRoots(db, companyId, rootIssueIds),
  ]);
  return [...new Set([...projectIssues, ...channelIssues, ...grantedIssues])];
}

/**
 * Finds all private issues (and their private descendants) readable by `agentId` via
 * direct issue grants, private project memberships, private channel memberships/creation,
 * or current assignment (used when an agent is upgraded from low-trust to standard trust).
 */
export async function findPrivateSubtreeIssueIdsForAgentExposure(
  db: LowTrustPrivacyDb,
  companyId: string,
  agentId: string,
): Promise<string[]> {
  if (!isCanonicalUuid(agentId)) return [];
  const [grantedIssues, assignedIssues, privateProjectMembers, createdPrivateChannels, privateChannelMembers] =
    await Promise.all([
      db
        .select({ issueId: issueAccessGrants.issueId })
        .from(issueAccessGrants)
        .innerJoin(
          issues,
          and(eq(issues.id, issueAccessGrants.issueId), eq(issues.companyId, companyId)),
        )
        .where(
          and(
            eq(issueAccessGrants.subjectType, "agent"),
            eq(issueAccessGrants.subjectId, agentId),
            isNull(issueAccessGrants.revokedAt),
          ),
        ),
      db
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.assigneeAgentId, agentId),
            sql`(${issues.visibility} = 'private' or ${issues.privacyRootIssueId} is not null)`,
          ),
        ),
      db
        .select({ projectId: projectAccessMembers.projectId })
        .from(projectAccessMembers)
        .innerJoin(
          projects,
          and(
            eq(projects.id, projectAccessMembers.projectId),
            eq(projects.companyId, projectAccessMembers.companyId),
            eq(projects.visibility, "private"),
          ),
        )
        .where(
          and(
            eq(projectAccessMembers.companyId, companyId),
            eq(projectAccessMembers.subjectType, "agent"),
            eq(projectAccessMembers.subjectId, agentId),
          ),
        ),
      db
        .select({ id: channels.id })
        .from(channels)
        .where(
          and(
            eq(channels.companyId, companyId),
            eq(channels.createdByAgentId, agentId),
            eq(channels.visibility, "private"),
          ),
        ),
      db
        .select({ channelId: channelAccessMembers.channelId })
        .from(channelAccessMembers)
        .innerJoin(
          channels,
          and(
            eq(channels.id, channelAccessMembers.channelId),
            eq(channels.companyId, channelAccessMembers.companyId),
            eq(channels.visibility, "private"),
          ),
        )
        .where(
          and(
            eq(channelAccessMembers.companyId, companyId),
            eq(channelAccessMembers.subjectType, "agent"),
            eq(channelAccessMembers.subjectId, agentId),
          ),
        ),
    ]);

  const rootIssueIds = [
    ...new Set([
      ...grantedIssues.map((row) => row.issueId),
      ...assignedIssues.map((row) => row.id),
    ]),
  ];
  const projectIds = [...new Set(privateProjectMembers.map((row) => row.projectId))];
  const channelIds = [
    ...new Set([
      ...createdPrivateChannels.map((row) => row.id),
      ...privateChannelMembers.map((row) => row.channelId),
    ]),
  ];

  const [projectIssues, channelIssues, directIssues] = await Promise.all([
    findPrivateSubtreeIssueIdsForProjects(db, companyId, projectIds),
    findPrivateSubtreeIssueIdsForChannels(db, companyId, channelIds),
    findPrivateSubtreeIssueIdsForRoots(db, companyId, rootIssueIds),
  ]);
  return [...new Set([...projectIssues, ...channelIssues, ...directIssues])];
}

/**
 * Finds all positively low-trust assignees on `rootIssueId` and its private descendants.
 */
export async function findLowTrustAssigneesInSubtree(
  db: LowTrustPrivacyDb,
  companyId: string,
  rootIssueId: string,
): Promise<LowTrustSubtreeAssignee[]> {
  const subtreeRows = await db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issues)
    .where(
      inArray(
        issues.id,
        sql`(
          with recursive descendants as (
            select i.id
            from issues i
            where i.id = ${rootIssueId} and i.company_id = ${companyId}
            union
            select i.id
            from issues i
            join descendants p
              on i.privacy_parent_issue_id = p.id or i.parent_id = p.id
            where i.company_id = ${companyId}
              and (i.visibility = 'private' or i.privacy_root_issue_id is not null)
          )
          select id from descendants
        )`,
      ),
    );

  const assignedRows = subtreeRows.filter(
    (row): row is { id: string; identifier: string | null; assigneeAgentId: string } =>
      Boolean(row.assigneeAgentId),
  );
  if (assignedRows.length === 0) return [];

  const agentIds = [...new Set(assignedRows.map((row) => row.assigneeAgentId))];
  const agentRows = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, agentIds)));

  const lowTrustAgentById = new Map<string, { id: string; name: string }>();
  for (const agent of agentRows) {
    if (isAgentPolicyPositivelyLowTrust(companyId, agent)) {
      lowTrustAgentById.set(agent.id, { id: agent.id, name: agent.name });
    }
  }

  const results: LowTrustSubtreeAssignee[] = [];
  for (const row of assignedRows) {
    const lowTrustAgent = lowTrustAgentById.get(row.assigneeAgentId);
    if (!lowTrustAgent) continue;
    results.push({
      issueId: row.id,
      identifier: row.identifier,
      agentId: lowTrustAgent.id,
      agentName: lowTrustAgent.name,
      isRoot: row.id === rootIssueId,
    });
  }
  return results;
}

/**
 * Auto-unassigns positively low-trust assignees on the given issues within a transaction:
 * locks candidate rows `FOR UPDATE`, clears execution/checkout lock fields, moves any
 * `in_progress` task to `todo`, increments `statusVersion`, and batch-inserts
 * `issue.low_trust_auto_unassigned` activity rows in a single statement.
 */
export async function autoUnassignLowTrustAssignees(
  tx: LowTrustPrivacyDb,
  companyId: string,
  issueIds: readonly string[],
  actor: LowTrustAutoUnassignActor,
): Promise<AutoUnassignedLowTrustAssignee[]> {
  const uniqueIssueIds = [...new Set(issueIds.filter((id): id is string => Boolean(id)))];
  if (uniqueIssueIds.length === 0) return [];

  const candidateIssues = await tx
    .select({
      id: issues.id,
      status: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, uniqueIssueIds)))
    .for("update");

  const assignedIssues = candidateIssues.filter(
    (row): row is { id: string; status: string; assigneeAgentId: string } => Boolean(row.assigneeAgentId),
  );
  if (assignedIssues.length === 0) return [];

  const lowTrustMap = await areAgentsPositivelyLowTrust(
    tx,
    companyId,
    assignedIssues.map((row) => row.assigneeAgentId),
  );
  const toUnassign = assignedIssues.filter((row) => lowTrustMap.get(row.assigneeAgentId) === true);
  if (toUnassign.length === 0) return [];

  const targetIds = toUnassign.map((row) => row.id);
  const targetAgentIds = [...new Set(toUnassign.map((row) => row.assigneeAgentId))];
  const now = new Date();
  await tx
    .update(issues)
    .set({
      assigneeAgentId: null,
      checkoutRunId: null,
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
      status: sql`case when ${issues.status} = 'in_progress' then 'todo' else ${issues.status} end`,
      statusVersion: sql`${issues.statusVersion} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(issues.companyId, companyId),
        inUuidArray(issues.id, targetIds),
        inUuidArray(issues.assigneeAgentId, targetAgentIds),
      ),
    );

  const reason = actor.reason ?? "mixed_trust_boundary";
  await logActivitiesBatch(
    tx as unknown as Db,
    toUnassign.map((row) => ({
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId ?? null,
      runId: actor.runId ?? null,
      agentApiKeyId: actor.agentApiKeyId ?? null,
      action: "issue.low_trust_auto_unassigned",
      entityType: "issue",
      entityId: row.id,
      issueId: row.id,
      details: {
        previousAssigneeAgentId: row.assigneeAgentId,
        ...(row.status === "in_progress" ? { previousStatus: "in_progress", status: "todo" } : {}),
        reason,
      },
    })),
  );

  return toUnassign.map((row) => ({
    issueId: row.id,
    previousAssigneeAgentId: row.assigneeAgentId,
  }));
}

/**
 * Returns true if a record database permission row grants ANY capability
 * (read, create, update, delete, or manage_schema).
 *
 * All five capabilities create standard-trust exposure on a low-trust database:
 * `canRead` reads directly, `canManageSchema` can open the database or grant read,
 * and write/upsert endpoints return record payloads.
 */
export function recordPermissionRowGrantsStandardTrustExposure(row: {
  canRead: boolean;
  canCreate?: boolean;
  canUpdate?: boolean;
  canDelete?: boolean;
  canManageSchema?: boolean;
}): boolean {
  return (
    row.canRead ||
    Boolean(row.canCreate) ||
    Boolean(row.canUpdate) ||
    Boolean(row.canDelete) ||
    Boolean(row.canManageSchema)
  );
}

/**
 * Returns true if a record database is accessible by any standard-trust agent:
 * - `database.accessMode !== "restricted"`, OR
 * - any permission row granting any capability has `principalType === "agent"` and `!isAgentPositivelyLowTrust`, OR
 * - any permission row granting any capability has `principalType === "role"` and
 *   `!HUMAN_ONLY_RECORD_ROLES.has(row.principalId.toLowerCase())`.
 */
export async function hasStandardTrustAgentReaderOnDatabase(
  db: LowTrustPrivacyDb,
  companyId: string,
  database: { accessMode: string; ownerTeamId?: string | null },
  permissionRows: ReadonlyArray<{
    principalType: string;
    principalId: string;
    canRead: boolean;
    canCreate?: boolean;
    canUpdate?: boolean;
    canDelete?: boolean;
    canManageSchema?: boolean;
  }>,
): Promise<boolean> {
  if (database.accessMode !== "restricted") return true;

  const exposedRows = permissionRows.filter(recordPermissionRowGrantsStandardTrustExposure);
  for (const row of exposedRows) {
    if (
      row.principalType === "role" &&
      !HUMAN_ONLY_RECORD_ROLES.has(row.principalId.toLowerCase())
    ) {
      return true;
    }
  }

  const directlyDeniedAgentIds = new Set<string>(
    permissionRows
      .filter(
        (row) =>
          row.principalType === "agent" && !recordPermissionRowGrantsStandardTrustExposure(row),
      )
      .map((row) => row.principalId),
  );
  const readerAgentIds = new Set<string>(
    exposedRows
      .filter((row) => row.principalType === "agent")
      .map((row) => row.principalId),
  );
  const readerTeamIds = [
    ...new Set(
      [
        ...(database.ownerTeamId ? [database.ownerTeamId] : []),
        ...exposedRows
          .filter((row) => row.principalType === "team")
          .map((row) => row.principalId),
      ].filter(isCanonicalUuid),
    ),
  ];
  if (readerTeamIds.length > 0) {
    const teamAgentRows = await db
      .select({ subjectId: teamMembers.subjectId })
      .from(teamMembers)
      .innerJoin(
        teams,
        and(
          eq(teams.id, teamMembers.teamId),
          eq(teams.companyId, teamMembers.companyId),
          isNull(teams.archivedAt),
        ),
      )
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          eq(teamMembers.subjectType, "agent"),
          inUuidArray(teamMembers.teamId, readerTeamIds),
        ),
      );
    for (const row of teamAgentRows) {
      if (!directlyDeniedAgentIds.has(row.subjectId)) {
        readerAgentIds.add(row.subjectId);
      }
    }
  }

  const agentIds = [...readerAgentIds];
  if (agentIds.length === 0) return false;

  const lowTrustMap = await areAgentsPositivelyLowTrust(db, companyId, agentIds);
  return agentIds.some((agentId) => !lowTrustMap.get(agentId));
}

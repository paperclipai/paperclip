import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentRuntimeState, agents, budgetIncidents, projects } from "@paperclipai/db";
import type { AttentionItem } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { filterReadableAgentsForPrivacy } from "./agent-privacy.js";
import type { AttentionReadTiming } from "./attention-read-timing.js";
import { ATTENTION_AGENT_ERROR_STATUS } from "./attention-source-eligibility.js";
import { projectReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { budgetService } from "./budgets.js";

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export type AgentBudgetLaneOptions = {
  readDb: Db;
  companyId: string;
  actor?: AuthorizationActor;
  summaryOnly: boolean;
  includeAllSources: boolean;
  timing: AttentionReadTiming;
};

export async function listUnreadablePrivateAgents(
  readDb: Pick<Db, "select">,
  companyId: string,
  actor: AuthorizationActor,
): Promise<Array<{ id: string; name: string }>> {
  const privateAgents = await readDb
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      visibility: agents.visibility,
      privacyOwnerUserId: agents.privacyOwnerUserId,
      ownerTeamId: agents.ownerTeamId,
      createdByUserId: agents.createdByUserId,
      reportsTo: agents.reportsTo,
    })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.visibility, "private")));
  if (privateAgents.length === 0) return [];
  const readable = await filterReadableAgentsForPrivacy(readDb, companyId, actor, privateAgents);
  const readableIds = new Set(readable.map((agent) => agent.id));
  return privateAgents
    .filter((agent) => !readableIds.has(agent.id))
    .map((agent) => ({ id: agent.id, name: agent.name }));
}

export async function listUnreadablePrivateAgentIds(
  readDb: Pick<Db, "select">,
  companyId: string,
  actor: AuthorizationActor,
): Promise<string[]> {
  const unreadable = await listUnreadablePrivateAgents(readDb, companyId, actor);
  return unreadable.map((agent) => agent.id);
}

export async function redactUnreadablePrivateAgentsOnAttentionItems(
  readDb: Pick<Db, "select">,
  companyId: string,
  actor: AuthorizationActor,
  items: AttentionItem[],
): Promise<void> {
  if (items.length === 0) return;
  const unreadableIds = await listUnreadablePrivateAgentIds(readDb, companyId, actor);
  if (unreadableIds.length === 0) return;
  const unreadable = new Set(unreadableIds);

  for (const item of items) {
    let redactedOrigin = false;
    if (item.requester?.kind === "agent" && unreadable.has(item.requester.id)) {
      item.requester = null;
      redactedOrigin = true;
    }
    if (item.resolverAudience) {
      if (item.resolverAudience.addresseeAgentId && unreadable.has(item.resolverAudience.addresseeAgentId)) {
        item.resolverAudience.addresseeAgentId = null;
        item.resolverAudience.addresseeName = null;
      }
      if (item.resolverAudience.createdByAgentId && unreadable.has(item.resolverAudience.createdByAgentId)) {
        item.resolverAudience.createdByAgentId = null;
        item.resolverAudience.createdByAgentName = null;
        redactedOrigin = true;
      }
    }
    if (item.decideByAttribution?.agentId && unreadable.has(item.decideByAttribution.agentId)) {
      item.decideByAttribution.agentId = null;
      item.decideByAttribution.agentName = null;
    }
    if (item.interaction) {
      if (item.interaction.addresseeAgentId && unreadable.has(item.interaction.addresseeAgentId)) {
        item.interaction.addresseeAgentId = null;
      }
      if (item.interaction.createdByAgentId && unreadable.has(item.interaction.createdByAgentId)) {
        item.interaction.createdByAgentId = null;
        redactedOrigin = true;
      }
    }
    const meta = item.subject.metadata as Record<string, unknown> | undefined;
    if (meta) {
      for (const key of ["agentId", "originAgentId", "requestedByAgentId", "createdByAgentId", "addresseeAgentId"]) {
        const value = meta[key];
        if (typeof value === "string" && unreadable.has(value)) {
          delete meta[key];
          if (key === "originAgentId" || key === "agentId" || key === "requestedByAgentId") {
            redactedOrigin = true;
          }
        }
      }
    }
    if (redactedOrigin) {
      item.originAgentName = null;
    }
  }
}

export async function listReadableAgentNamesForAttention(
  readDb: Pick<Db, "select">,
  companyId: string,
  actor: AuthorizationActor,
  candidateAgentIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(candidateAgentIds.filter((id) => UUID_RE.test(id)))];
  if (uniqueIds.length === 0) return new Map();
  const agentRows = await readDb
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      visibility: agents.visibility,
      privacyOwnerUserId: agents.privacyOwnerUserId,
      ownerTeamId: agents.ownerTeamId,
      createdByUserId: agents.createdByUserId,
      reportsTo: agents.reportsTo,
    })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, uniqueIds)));
  const readable = await filterReadableAgentsForPrivacy(readDb, companyId, actor, agentRows);
  return new Map(readable.map((agent) => [agent.id, agent.name]));
}

export async function filterReadableAgentIdsForAttention(
  readDb: Pick<Db, "select">,
  companyId: string,
  actor: AuthorizationActor,
  candidateAgentIds: readonly string[],
): Promise<Set<string>> {
  const readable = await listReadableAgentNamesForAttention(readDb, companyId, actor, candidateAgentIds);
  return new Set(readable.keys());
}

export async function filterReadableBudgetIncidentsForAttention<
  T extends { scopeType: string; scopeId: string },
>(
  readDb: Db,
  companyId: string,
  actor: AuthorizationActor,
  incidents: T[],
): Promise<T[]> {
  if (incidents.length === 0) return incidents;

  const agentScopeIds = [
    ...new Set(
      incidents
        .filter((row) => row.scopeType === "agent" && UUID_RE.test(row.scopeId))
        .map((row) => row.scopeId),
    ),
  ];
  const projectScopeIds = [
    ...new Set(
      incidents
        .filter((row) => row.scopeType === "project" && UUID_RE.test(row.scopeId))
        .map((row) => row.scopeId),
    ),
  ];

  const [readableAgentIds, readableProjectIds] = await Promise.all([
    agentScopeIds.length > 0
      ? filterReadableAgentIdsForAttention(readDb, companyId, actor, agentScopeIds)
      : Promise.resolve(new Set<string>()),
    projectScopeIds.length > 0
      ? (async () => {
          const projectRead = await projectReadSqlCondition(readDb, actor);
          const rows = await readDb
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.companyId, companyId),
                inUuidArray(projects.id, projectScopeIds),
                projectRead,
              ),
            );
          return new Set(rows.map((row) => row.id));
        })()
      : Promise.resolve(new Set<string>()),
  ]);

  return incidents.filter((row) => {
    if (row.scopeType === "agent") return readableAgentIds.has(row.scopeId);
    if (row.scopeType === "project") return readableProjectIds.has(row.scopeId);
    return row.scopeType === "company" || row.scopeType === "team";
  });
}

export async function loadBudgetIncidentLane(options: AgentBudgetLaneOptions) {
  const { readDb, companyId, actor, summaryOnly, includeAllSources, timing } = options;
  if (!includeAllSources) return [];
  return timing.time("lane_budget_incidents", async () => {
    // Check open incidents with one cheap indexed read first: summary reads and
    // companies with zero open incidents avoid opening an accounting snapshot
    // transaction; when open incidents exist on feed reads, use `openIncidents`
    // instead of `overview` so we never compute spend for every budget policy.
    const rows = await readDb
      .select({
        id: budgetIncidents.id,
        policyId: budgetIncidents.policyId,
        scopeType: budgetIncidents.scopeType,
        scopeId: budgetIncidents.scopeId,
        windowStart: budgetIncidents.windowStart,
        thresholdType: budgetIncidents.thresholdType,
        amountLimit: budgetIncidents.amountLimit,
        amountObserved: budgetIncidents.amountObserved,
        status: budgetIncidents.status,
        approvalId: budgetIncidents.approvalId,
        createdAt: budgetIncidents.createdAt,
        updatedAt: budgetIncidents.updatedAt,
      })
      .from(budgetIncidents)
      .where(and(eq(budgetIncidents.companyId, companyId), eq(budgetIncidents.status, "open")))
      .orderBy(desc(budgetIncidents.createdAt));
    if (rows.length === 0) return [];
    const incidents = summaryOnly
      ? rows.map((row) => ({
          ...row,
          scopeName: "",
          approvalStatus: null as string | null,
        }))
      : await budgetService(readDb).openIncidents(companyId);
    if (!actor) return incidents;
    return filterReadableBudgetIncidentsForAttention(readDb, companyId, actor, incidents);
  });
}

export async function loadErroredAgentLane(options: AgentBudgetLaneOptions) {
  const { readDb, companyId, actor, includeAllSources, timing } = options;
  if (!includeAllSources) return [];
  const rows = await timing.time("lane_errored_agents", () =>
    readDb
      .select({
        id: agents.id,
        companyId: agents.companyId,
        name: agents.name,
        role: agents.role,
        status: agents.status,
        errorReason: agents.errorReason,
        visibility: agents.visibility,
        privacyOwnerUserId: agents.privacyOwnerUserId,
        ownerTeamId: agents.ownerTeamId,
        createdByUserId: agents.createdByUserId,
        reportsTo: agents.reportsTo,
        lastRunId: agentRuntimeState.lastRunId,
        lastError: agentRuntimeState.lastError,
        createdAt: agents.createdAt,
        updatedAt: agents.updatedAt,
      })
      .from(agents)
      .leftJoin(
        agentRuntimeState,
        and(eq(agentRuntimeState.agentId, agents.id), eq(agentRuntimeState.companyId, companyId)),
      )
      .where(and(eq(agents.companyId, companyId), eq(agents.status, ATTENTION_AGENT_ERROR_STATUS)))
      .orderBy(desc(agents.updatedAt), desc(agents.id)),
  );
  if (!actor) return rows;
  return filterReadableAgentsForPrivacy(readDb, companyId, actor, rows);
}

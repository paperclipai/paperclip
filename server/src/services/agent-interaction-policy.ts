import { agents, issues, type Db } from "@paperclipai/db";
import { extractAgentMentionIds, isUuidLike, type AgentInteractionPermissionKey } from "@paperclipai/shared";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { inUuidArray } from "../database-id-filter.js";
import { forbidden, notFound } from "../errors.js";
import { currentPluginInteractionOrigin } from "./plugin-interaction-context.js";
import { preparedStatement, supportsPreparedStatements } from "./prepared-statements.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type InteractionDb = Db | DbTransaction;

const interactionIssuesStatement = preparedStatement((db: InteractionDb) =>
  db
    .select({
      id: issues.id,
      assigneeAgentId: issues.assigneeAgentId,
      conversationAgentId: issues.conversationAgentId,
    })
    .from(issues)
    .where(and(eq(issues.companyId, sql.placeholder("companyId")), sql`${issues.id} = ANY(${sql.placeholder("issueIds")}::uuid[])`))
    .orderBy(issues.id)
    .prepare("agent_interaction_issues"),
);

const interactionAgentsStatement = preparedStatement((db: InteractionDb) =>
  db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(
      or(
        and(eq(agents.companyId, sql.placeholder("companyId")), sql`${agents.id} = ANY(${sql.placeholder("agentIds")}::uuid[])`),
        and(eq(agents.companyId, sql.placeholder("actorCompanyId")), eq(agents.id, sql.placeholder("actorAgentId"))),
      ),
    )
    .orderBy(agents.id)
    .prepare("agent_interaction_agents"),
);

export type AgentInteractionOperation = "assign" | "comment" | "edit" | "configure" | "mention";

export interface AgentInteractionInput {
  companyId: string;
  actorAgentId?: string | null;
  actorCompanyId?: string;
  operation: AgentInteractionOperation;
  issueId?: string | null;
  targetAgentId?: string | null;
  assigneeUserId?: string | null;
  parentIssueId?: string | null;
  texts?: readonly string[];
  lock?: boolean | "update";
  lockAgentIds?: readonly string[];
  delivery?: boolean;
}

export interface AgentInteractionDenial {
  code: "agent_interaction_denied";
  operation: AgentInteractionOperation;
  permission: AgentInteractionPermissionKey;
  direction: "incoming" | "outgoing";
  policyAgentId: string;
  actorAgentId: string;
  targetAgentId: string | null;
  issueId: string | null;
}

export async function agentInteractionDenial(
  db: Db | DbTransaction,
  input: AgentInteractionInput,
): Promise<AgentInteractionDenial | null> {
  const origin = currentPluginInteractionOrigin();
  const actorCompanyId = input.actorCompanyId ?? input.companyId;
  if (origin && origin.companyId !== actorCompanyId) throw notFound("Company resource not found");
  const actorAgentId = origin?.agentId ?? input.actorAgentId;
  if (!actorAgentId) return null;

  const issueIds = [...new Set([input.issueId, input.parentIssueId].filter((id): id is string => Boolean(id)))].sort();
  const usePrepared = !input.lock && supportsPreparedStatements(db);
  const tasks = issueIds.length
    ? await (usePrepared
      ? interactionIssuesStatement(db).execute({ companyId: input.companyId, issueIds })
      : (() => {
          const taskQuery = db.select({
            id: issues.id, assigneeAgentId: issues.assigneeAgentId, conversationAgentId: issues.conversationAgentId,
          }).from(issues).where(and(eq(issues.companyId, input.companyId), inArray(issues.id, issueIds))).orderBy(issues.id);
          return input.lock ? taskQuery.for("update") : taskQuery;
        })())
    : [];
  if (tasks.length !== issueIds.length) throw notFound("Task not found");
  const issue = tasks.find(task => task.id === input.issueId);
  const parent = tasks.find(task => task.id === input.parentIssueId);
  const owner = (task: typeof issue) => task?.conversationAgentId ?? task?.assigneeAgentId ?? null;
  const mentions = [...new Set((input.texts ?? []).flatMap(extractAgentMentionIds).filter(isUuidLike))];
  const agentIds = [...new Set([
    actorAgentId, input.targetAgentId, owner(issue), owner(parent), ...mentions, ...(input.lockAgentIds ?? []).filter(isUuidLike),
  ].filter((id): id is string => Boolean(id)))].sort();
  const rows = await (usePrepared
    ? interactionAgentsStatement(db).execute({
        companyId: input.companyId,
        agentIds,
        actorCompanyId,
        actorAgentId,
      })
    : (() => {
        const agentQuery = db.select({ id: agents.id, companyId: agents.companyId, permissions: agents.permissions }).from(agents)
          .where(or(and(eq(agents.companyId, input.companyId), inArray(agents.id, agentIds)),
            and(eq(agents.companyId, actorCompanyId), eq(agents.id, actorAgentId)))).orderBy(agents.id);
        return input.lock ? agentQuery.for(input.lock === "update" ? "no key update" : "share") : agentQuery;
      })());
  const byId = new Map(rows.map(row => [row.id, row.permissions]));
  if (!rows.some(row => row.id === actorAgentId && row.companyId === actorCompanyId)
    || (input.targetAgentId && !rows.some(row => row.id === input.targetAgentId && row.companyId === input.companyId))) {
    throw notFound("Agent not found");
  }

  function denied(
    permission: AgentInteractionPermissionKey,
    policyAgentId: string,
    direction: AgentInteractionDenial["direction"],
    targetAgentId: string | null,
    operation = input.operation,
    issueId = input.issueId ?? null,
  ): AgentInteractionDenial | null {
    const permissions = byId.get(policyAgentId);
    const interactions = permissions && typeof permissions === "object"
      ? (permissions as Record<string, unknown>).interactions : null;
    if (!interactions || typeof interactions !== "object" ||
        (interactions as Record<string, unknown>)[permission] !== false) return null;
    return { code: "agent_interaction_denied", operation, permission, direction,
      policyAgentId, actorAgentId: actorAgentId!, targetAgentId, issueId };
  }

  function peer(
    targetAgentId: string | null,
    outgoing: AgentInteractionPermissionKey,
    incoming: AgentInteractionPermissionKey,
    operation = input.operation,
    issueId = input.issueId ?? null,
  ) {
    if (targetAgentId === actorAgentId) return null;
    return denied(outgoing, actorAgentId!, "outgoing", targetAgentId, operation, issueId)
      ?? (targetAgentId ? denied(incoming, targetAgentId, "incoming", targetAgentId, operation, issueId) : null);
  }

  let result: AgentInteractionDenial | null = null;
  switch (input.operation) {
    case "assign":
      if (!input.delivery) {
        if (issue) result = peer(owner(issue), "canEditOtherTasks", "canReceiveTaskEditsFromAgents", "edit");
        if (!result && parent) result = peer(owner(parent), "canEditOtherTasks", "canReceiveTaskEditsFromAgents", "edit", parent.id);
      }
      if (!result && input.targetAgentId) result = peer(input.targetAgentId,
        "canAssignTasksToAgents", "canReceiveAssignmentsFromAgents");
      if (!result && input.assigneeUserId) result = denied("canAssignTasksToHumans", actorAgentId, "outgoing", null);
      break;
    case "comment":
      result = peer(input.delivery && input.targetAgentId ? input.targetAgentId : owner(issue),
        "canCommentOnOtherTasks", "canReceiveCommentsFromAgents");
      break;
    case "edit":
      result = peer(owner(issue), "canEditOtherTasks", "canReceiveTaskEditsFromAgents");
      if (!result && parent) result = peer(owner(parent), "canEditOtherTasks", "canReceiveTaskEditsFromAgents", "edit", parent.id);
      break;
    case "configure":
      if (input.targetAgentId) result = peer(input.targetAgentId,
        "canConfigureOtherAgents", "canReceiveConfigurationChangesFromAgents");
      break;
    case "mention":
      if (input.targetAgentId) result = peer(input.targetAgentId, "canMentionAgents", "canReceiveMentionsFromAgents");
      break;
  }
  if (result) return result;
  for (const target of mentions) {
    if (!byId.has(target)) continue;
    result = peer(target, "canMentionAgents", "canReceiveMentionsFromAgents", "mention");
    if (result) return result;
  }
  return null;
}

export async function assertAgentInteraction(db: Db | DbTransaction, input: AgentInteractionInput): Promise<void> {
  const denial = await agentInteractionDenial(db, input);
  if (denial) throw forbidden(`Agent interaction is disabled by ${denial.permission}. A human permission manager can change this setting.`, denial);
}

export async function assertAgentBatchEditInteraction(
  db: Db | DbTransaction,
  input: {
    companyId: string;
    actorAgentId?: string | null;
    actorCompanyId?: string;
    issues: ReadonlyArray<{
      id: string;
      assigneeAgentId: string | null;
      conversationAgentId: string | null;
    }>;
    lock?: boolean | "update";
  },
): Promise<void> {
  if (input.issues.length === 0) return;
  const origin = currentPluginInteractionOrigin();
  const actorCompanyId = input.actorCompanyId ?? input.companyId;
  if (origin && origin.companyId !== actorCompanyId) throw notFound("Company resource not found");
  const actorAgentId = origin?.agentId ?? input.actorAgentId;
  if (!actorAgentId) return;

  const ownerOf = (task: { assigneeAgentId: string | null; conversationAgentId: string | null }) =>
    task.conversationAgentId ?? task.assigneeAgentId ?? null;
  const ownerAgentIds = [...new Set(
    input.issues
      .map(ownerOf)
      .filter((id): id is string => Boolean(id)),
  )];
  const agentIds = [...new Set([actorAgentId, ...ownerAgentIds])].sort();

  const agentQuery = db
    .select({ id: agents.id, companyId: agents.companyId, permissions: agents.permissions })
    .from(agents)
    .where(
      or(
        and(eq(agents.companyId, input.companyId), inUuidArray(agents.id, agentIds)),
        and(eq(agents.companyId, actorCompanyId), eq(agents.id, actorAgentId)),
      ),
    )
    .orderBy(agents.id);
  const rows = await (input.lock
    ? agentQuery.for(input.lock === "update" ? "no key update" : "share")
    : agentQuery);
  if (!rows.some((row) => row.id === actorAgentId && row.companyId === actorCompanyId)) {
    throw notFound("Agent not found");
  }
  const byId = new Map(rows.map((row) => [row.id, row.permissions]));

  const isDisabled = (policyAgentId: string, permission: AgentInteractionPermissionKey): boolean => {
    const permissions = byId.get(policyAgentId);
    const interactions =
      permissions && typeof permissions === "object"
        ? (permissions as Record<string, unknown>).interactions
        : null;
    return Boolean(
      interactions &&
        typeof interactions === "object" &&
        (interactions as Record<string, unknown>)[permission] === false,
    );
  };

  for (const task of input.issues) {
    const targetAgentId = ownerOf(task);
    if (targetAgentId === actorAgentId) continue;
    if (isDisabled(actorAgentId, "canEditOtherTasks")) {
      const denial: AgentInteractionDenial = {
        code: "agent_interaction_denied",
        operation: "edit",
        permission: "canEditOtherTasks",
        direction: "outgoing",
        policyAgentId: actorAgentId,
        actorAgentId,
        targetAgentId,
        issueId: task.id,
      };
      throw forbidden(
        `Agent interaction is disabled by ${denial.permission}. A human permission manager can change this setting.`,
        denial,
      );
    }
    if (targetAgentId && isDisabled(targetAgentId, "canReceiveTaskEditsFromAgents")) {
      const denial: AgentInteractionDenial = {
        code: "agent_interaction_denied",
        operation: "edit",
        permission: "canReceiveTaskEditsFromAgents",
        direction: "incoming",
        policyAgentId: targetAgentId,
        actorAgentId,
        targetAgentId,
        issueId: task.id,
      };
      throw forbidden(
        `Agent interaction is disabled by ${denial.permission}. A human permission manager can change this setting.`,
        denial,
      );
    }
  }
}

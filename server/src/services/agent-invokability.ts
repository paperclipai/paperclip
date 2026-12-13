import { and, asc, eq, inArray, notInArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import { getAgentWorkEligibility, isAgentStatusInvokable, type AgentEligibilityAgent, type AgentOrgChainHealth } from "@paperclipai/shared";
import { readAgentReportingChain } from "../lib/agent-reporting-chain.js";

type AgentStatus = (typeof agents.$inferSelect)["status"];

export type AgentOrgRow = Pick<
  typeof agents.$inferSelect,
  "id" | "companyId" | "name" | "reportsTo" | "status"
>;

export type AgentInvokabilityBlockReason =
  | "missing"
  | "paused"
  | "terminated"
  | "pending_approval"
  | "error"
  | "unknown_status"
  | "manager_missing"
  | "manager_company_mismatch"
  | "manager_terminated"
  | "reporting_cycle"
  | "reporting_chain_too_deep";

export type AgentInvokability =
  | { invokable: true }
  | {
      invokable: false;
      reason: AgentInvokabilityBlockReason;
      message: string;
      details: Record<string, unknown>;
      invalidOrgChain: boolean;
    };

export const DIRECT_NON_INVOKABLE_STATUSES = new Set<AgentStatus>([
  "paused",
  "terminated",
  "pending_approval",
]);

/**
 * Statuses the atomic execution-start gate refuses for a run that is not a
 * person-requested recovery. Adds `error` to the always-blocked set: an
 * automatic run admitted before the agent errored must not still promote it
 * to `running`, or the errored agent keeps starting provider work — the
 * repeated-failure loop the lifecycle change is meant to stop.
 * Person-requested recovery wakes are the documented way an errored agent
 * runs again, so they keep the narrower `DIRECT_NON_INVOKABLE_STATUSES` gate.
 */
export const AUTOMATIC_RUN_NON_INVOKABLE_STATUSES = new Set<AgentStatus>([
  ...DIRECT_NON_INVOKABLE_STATUSES,
  "error",
]);

function blocked(
  reason: AgentInvokabilityBlockReason,
  message: string,
  details: Record<string, unknown>,
  invalidOrgChain = false,
): AgentInvokability {
  return { invokable: false, reason, message, details, invalidOrgChain };
}

function statusBlockReason(status: AgentStatus): AgentInvokabilityBlockReason | null {
  if (status === "paused") return "paused";
  if (status === "terminated") return "terminated";
  if (status === "pending_approval") return "pending_approval";
  if (status === "error") return "error";
  return null;
}

function toEligibilityAgent(row: AgentOrgRow): AgentEligibilityAgent {
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    status: row.status,
    reportsTo: row.reportsTo,
  };
}

function invalidChainReason(health: AgentOrgChainHealth): AgentInvokabilityBlockReason {
  if (health.reason === "terminated_ancestor") return "manager_terminated";
  if (health.reason === "cycle") return "reporting_cycle";
  return "manager_missing";
}

export function evaluateAgentInvokability(
  agent: AgentOrgRow | null | undefined,
  companyAgents: AgentOrgRow[],
): AgentInvokability {
  if (!agent) {
    return blocked("missing", "Agent no longer exists", {}, false);
  }

  const eligibility = getAgentWorkEligibility({
    agent: toEligibilityAgent(agent),
    agents: companyAgents.map(toEligibilityAgent),
  });

  if (eligibility.invokable) return { invokable: true };

  const directStatusReason = eligibility.invokabilityReason === "unknown_status"
    ? "unknown_status"
    : statusBlockReason(agent.status);
  if (directStatusReason) {
    return blocked(
      directStatusReason,
      "Agent is not invokable in its current state",
      { agentId: agent.id, agentStatus: agent.status },
      false,
    );
  }

  const health = eligibility.orgChainHealth;
  const firstInvalidAncestor = health.firstInvalidAncestor;
  return blocked(
    invalidChainReason(health),
    "Agent is not invokable because its reporting chain is invalid",
    {
      agentId: agent.id,
      managerId: firstInvalidAncestor?.id ?? null,
      managerStatus: firstInvalidAncestor?.status ?? null,
      reportingChainAgentIds: health.fullChain
        .filter((entry) => entry.relation === "ancestor")
        .map((entry) => entry.id),
      orgChainHealth: health,
    },
    true,
  );
}

export async function evaluateAgentInvokabilityFromDb(
  db: Db,
  agent: AgentOrgRow | null | undefined,
): Promise<AgentInvokability> {
  if (!agent || !isAgentStatusInvokable(agent.status)) return evaluateAgentInvokability(agent, []);
  return evaluateAgentInvokability(agent, await readAgentReportingChain(db, agent));
}

/**
 * Invokability for the person-requested recovery path on an errored agent.
 * The waiver lifts only the agent's own `error` status: a missing agent or a
 * reporting chain that went invalid while the run sat queued still blocks
 * dispatch, because the chain carries current execution authority.
 */
export function evaluateErroredAgentRecoveryInvokability(
  agent: AgentOrgRow | null | undefined,
  companyAgents: AgentOrgRow[],
): AgentInvokability {
  if (!agent || agent.status !== "error") return evaluateAgentInvokability(agent, companyAgents);
  return evaluateAgentInvokability({ ...agent, status: "idle" }, companyAgents);
}

export async function evaluateErroredAgentRecoveryInvokabilityFromDb(
  db: Db,
  agent: AgentOrgRow | null | undefined,
): Promise<AgentInvokability> {
  if (!agent || agent.status !== "error") return evaluateAgentInvokabilityFromDb(db, agent);
  return evaluateAgentInvokability({ ...agent, status: "idle" }, await readAgentReportingChain(db, agent));
}

export type ErroredAgentRecoveryPromotion = {
  /** The promoted agent row, or null when the start is refused. */
  agent: typeof agents.$inferSelect | null;
  invokability: AgentInvokability;
};

/**
 * Promote an agent to `running` for a person-requested recovery run, proving
 * the reporting chain and writing the status inside one transaction. The
 * agent row locks first so its own `reportsTo` cannot move under us, then the
 * chain ancestors lock in id order: a concurrent manager terminate or pause
 * either commits before these reads or waits for the promote — it cannot land
 * between the check and the write the way a read-then-update pair can.
 */
export async function promoteErroredAgentRecoveryIfInvokable(
  db: Db,
  agent: AgentOrgRow,
): Promise<ErroredAgentRecoveryPromotion> {
  return db.transaction(async (tx) => {
    const [lockedAgent] = await tx
      .select({ id: agents.id, companyId: agents.companyId, name: agents.name, reportsTo: agents.reportsTo, status: agents.status })
      .from(agents)
      .where(eq(agents.id, agent.id))
      .for("update");
    const chain = lockedAgent?.reportsTo ? await readAgentReportingChain(tx, lockedAgent) : [];
    if (chain.length > 0) {
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(inArray(agents.id, chain.map((row) => row.id)))
        .orderBy(asc(agents.id))
        .for("update");
    }
    const invokability = evaluateErroredAgentRecoveryInvokability(
      lockedAgent ?? null,
      await readAgentReportingChain(tx, lockedAgent ?? agent),
    );
    if (!invokability.invokable) return { agent: null, invokability };
    const promoted = await tx
      .update(agents)
      .set({ status: "running", updatedAt: new Date() })
      .where(
        and(
          eq(agents.id, agent.id),
          notInArray(agents.status, [...DIRECT_NON_INVOKABLE_STATUSES]),
          eq(agents.lifecycleState, "ready"),
        ),
      )
      .returning()
      .then((rows) => rows[0] ?? null);
    return { agent: promoted, invokability };
  });
}

export function listInvalidOrgChainDescendantIds(
  terminatedAgentId: string,
  companyAgents: AgentOrgRow[],
): string[] {
  const byManager = new Map<string | null, AgentOrgRow[]>();
  for (const row of companyAgents) {
    const siblings = byManager.get(row.reportsTo ?? null) ?? [];
    siblings.push(row);
    byManager.set(row.reportsTo ?? null, siblings);
  }

  const invalidDescendantIds: string[] = [];
  const stack = [...(byManager.get(terminatedAgentId) ?? [])];
  const seen = new Set<string>([terminatedAgentId]);
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current.id)) continue;
    seen.add(current.id);
    if (current.status !== "terminated") {
      invalidDescendantIds.push(current.id);
    }
    stack.push(...(byManager.get(current.id) ?? []));
  }
  return invalidDescendantIds;
}

export function shouldCancelRunsForNonInvokableAgent(result: AgentInvokability) {
  return !result.invokable && (result.reason === "terminated" || result.invalidOrgChain);
}

import { and, asc, desc, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { getAgentWorkEligibility, isAgentStatusInvokable, type AgentEligibilityAgent, type AgentOrgChainHealth } from "@paperclipai/shared";
import { readAgentReportingChain } from "../lib/agent-reporting-chain.js";
import { isAiAuthenticationRepairable } from "./ai-auth-failure.js";
import {
  connectionRepairSourceRunId,
  isConnectionRepairWakeup,
  isErroredAgentRecoveryWakeup,
} from "../lib/wake-reasons.js";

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

/**
 * Re-derives a wake's connection-repair claim against the agent's current
 * failure. wakeConnectionIntentAfterResolution stamps the run the accepted
 * connection repaired (`repairSourceRunId`); the stamp is delivery-time
 * evidence, so a gate lifting a *current* agent error requires that the
 * agent's latest run is still that run, failed, and AI-auth repairable. An
 * unrelated error entered after the acceptance does not match.
 */
export async function connectionRepairEvidenceCurrent(
  db: Db,
  input: { companyId: string; agentId: string; sourceRunId: string | null | undefined },
): Promise<boolean> {
  if (!input.sourceRunId) return false;
  // finishedAt IS NOT NULL keeps queued/running rows — including the very run
  // this wake would start — out of "the current error".
  const [latest] = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      resultJson: heartbeatRuns.resultJson,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
      isNotNull(heartbeatRuns.finishedAt),
    ))
    .orderBy(desc(heartbeatRuns.finishedAt), desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1);
  return latest?.id === input.sourceRunId
    && latest.status === "failed"
    && isAiAuthenticationRepairable(latest);
}

/**
 * isErroredAgentRecoveryWakeup with the delivery-time connection-repair stamp
 * re-derived against the agent's current failure. Other recovery markers
 * (retry, failed-run, recovery-action ids) carry their own evidence and pass
 * through unchanged.
 */
export async function erroredAgentRecoveryWakeupCurrent(
  db: Db,
  request: {
    requestedByActorType?: string | null;
    reason?: string | null;
    payload?: Record<string, unknown> | null;
  },
  agent: { id: string; companyId: string },
): Promise<boolean> {
  if (!isErroredAgentRecoveryWakeup(request)) return false;
  if (!isConnectionRepairWakeup(request)) return true;
  return connectionRepairEvidenceCurrent(db, {
    companyId: agent.companyId,
    agentId: agent.id,
    sourceRunId: connectionRepairSourceRunId(request),
  });
}

export type ErroredAgentRecoveryPromotion = {
  agent: typeof agents.$inferSelect | null;
  invokability: AgentInvokability;
};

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

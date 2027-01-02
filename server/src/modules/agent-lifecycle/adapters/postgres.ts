import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { agents, agentApiKeys, companies, budgetPolicies, type Db } from "@paperclipai/db";
import type { AgentLifecycleOperation } from "@paperclipai/shared";
import { AgentLifecycleConflict, canConfigureAgentConnection, compatibilityStatus, isLifecycleWorkPending, transition, type LifecycleCommand } from "../domain/policy.js";
import type { LifecycleEffects } from "./effects.js";
import type { LifecycleStore } from "../application/ports.js";

export function assertRootDatabase(db: Db) {
  if ("nestedIndex" in db) throw new AgentLifecycleConflict("Lifecycle commands require the root database connection");
}

type LifecycleRow = typeof agents.$inferSelect;

const LIFECYCLE_PENDING_BASE_MS = 2_000;
const LIFECYCLE_PENDING_MAX_MS = 60_000;

export function lifecyclePendingRetryDelayMs(passes: number) {
  return Math.min(LIFECYCLE_PENDING_MAX_MS, LIFECYCLE_PENDING_BASE_MS * 2 ** Math.max(0, passes - 1));
}
type ChangeOptions = { version?: number; owner?: string; reason?: string; responsibleUserId?: string | null };

// Prepared drafts wait for the wizard; they have no background verification obligation.
export const pendingLifecycleWork = and(
  inArray(agents.lifecycleState, ["preparing", "verifying", "pausing", "resuming", "terminating", "cleaning_up"]),
  sql`not (${agents.lifecycleState} = 'verifying' and ${agents.lifecycleHolds} @> '["setup"]'::jsonb)`,
  sql`not (${agents.lifecycleState} in ('verifying', 'resuming')
    and coalesce(${agents.lifecycleOperation}->>'retryRequired', 'false') = 'true'
    and coalesce(${agents.lifecycleOperation}->>'verificationPauseNoticePending', 'false') <> 'true')`,
  sql`not (${agents.lifecycleState} = 'verifying' and coalesce(${agents.lifecycleOperation}->>'waitingForSignal', 'false') = 'true')`,
);

/** A bounded startup pass rechecks this saved wait once, without a timer. */
export const lifecycleSignalWait = and(
  eq(agents.lifecycleState, "verifying"),
  sql`coalesce(${agents.lifecycleOperation}->>'waitingForSignal', 'false') = 'true'`,
  sql`coalesce(${agents.lifecycleOperation}->>'retryRequired', 'false') <> 'true'`,
);

/** The producer owns this outer transaction. Register its intent before either
 * the recheck write or the corresponding external fact commits. */
/**
 * Releases a lifecycle lease whose holder process restart recovery proved gone.
 * Compare-and-swap on that exact holder and lease owner; the lifecycle state,
 * operation and progress are untouched, so the worker claims the step again.
 */
export async function releaseAgentLifecycleLeaseOfHolderInTransaction(
  tx: Pick<Db, "select" | "update">,
  input: { agentId: string; holder: { bootId: string | null; pid: number | null } },
  notify: () => Promise<void>,
): Promise<{ released: false; reason: string } | { released: true; agent: LifecycleRow; leaseUntil: string }> {
  if (!("nestedIndex" in tx)) throw new AgentLifecycleConflict("Lifecycle lease release requires the caller transaction");
  const [agent] = await tx.select().from(agents).where(eq(agents.id, input.agentId)).for("update");
  const operation = agent?.lifecycleOperation;
  if (!agent || !operation?.leaseOwner || !operation.leaseUntil) return { released: false, reason: "lease_no_longer_held" };
  if (operation.leaseHolder?.bootId !== input.holder.bootId || operation.leaseHolder?.pid !== input.holder.pid) {
    return { released: false, reason: "owner_changed_since_proof" };
  }
  // Register the wake intent before the write so drain and sleep checks see it.
  await notify();
  const [row] = await tx.update(agents).set({
    lifecycleOperation: sql`${agents.lifecycleOperation} - 'leaseOwner' - 'leaseUntil' - 'leaseHolder'`,
  }).where(and(eq(agents.id, agent.id), sql`${agents.lifecycleOperation}->>'leaseOwner' = ${operation.leaseOwner}`))
    .returning({ id: agents.id });
  return row ? { released: true, agent, leaseUntil: operation.leaseUntil } : { released: false, reason: "lease_no_longer_held" };
}

export async function requestAgentLifecycleRecheckInTransaction(
  tx: Pick<Db, "select" | "update">,
  input: { companyId: string; agentId: string; expectedVersion?: number; onlyIfWaiting?: boolean; configurationRepaired?: boolean },
  notify: () => Promise<void>,
): Promise<boolean> {
  if (!("nestedIndex" in tx)) throw new AgentLifecycleConflict("Lifecycle rechecks require the producer transaction");
  const [agent] = await tx.select().from(agents).where(and(
    eq(agents.id, input.agentId), eq(agents.companyId, input.companyId),
  )).for("update");
  if (!agent || !["preparing", "verifying", "resuming"].includes(agent.lifecycleState)
    || agent.lifecycleOperation?.retryRequired && !input.configurationRepaired
    || input.expectedVersion !== undefined && agent.lifecycleVersion !== input.expectedVersion
    || input.onlyIfWaiting && !agent.lifecycleOperation?.waitingForSignal) return false;
  await notify();
  // Expiry permits a replacement claim; only an owner change fences a late park.
  const owned = Boolean(agent.lifecycleOperation?.leaseOwner);
  await tx.update(agents).set({ lifecycleError: null,
    lifecycleOperation: owned
      ? sql`${agents.lifecycleOperation} || '{"recheckRequested":true}'::jsonb`
      : input.configurationRepaired
        ? sql`${agents.lifecycleOperation} - 'waitingForSignal' - 'recheckRequested' - 'retryAt' - 'retryRequired' - 'verificationPauseNoticePending' - 'verificationFailures'`
        : sql`${agents.lifecycleOperation} - 'waitingForSignal' - 'recheckRequested' - 'retryAt'`,
    updatedAt: new Date(),
  }).where(and(eq(agents.id, agent.id), eq(agents.companyId, input.companyId), eq(agents.lifecycleVersion, agent.lifecycleVersion)));
  return true;
}

export async function wakeStoppingAgentLifecycleInTransaction(
  tx: Pick<Db, "select" | "update">,
  agentId: string,
  notify: () => Promise<void>,
): Promise<boolean> {
  if (!("nestedIndex" in tx)) throw new AgentLifecycleConflict("Lifecycle wakes require the producer transaction");
  const [agent] = await tx.select({ lifecycleState: agents.lifecycleState, lifecycleOperation: agents.lifecycleOperation })
    .from(agents).where(eq(agents.id, agentId)).for("update");
  const operation = agent?.lifecycleOperation;
  if (!agent || !operation || !["pausing", "terminating", "cleaning_up"].includes(agent.lifecycleState)
    || (!operation.retryAt && !operation.leaseOwner)) return false;
  await notify();
  await tx.update(agents).set({ lifecycleOperation: sql`(${agents.lifecycleOperation} - 'retryAt')
    || case when ${agents.lifecycleOperation} ? 'leaseOwner' then '{"recheckRequested":true}'::jsonb else '{}'::jsonb end` })
    .where(eq(agents.id, agentId));
  return true;
}

/** The caller owns the accounting transaction and has locked this agent. */
async function changeLockedAgent(tx: Db, effects: LifecycleEffects, agent: LifecycleRow,
  command: LifecycleCommand, options: ChangeOptions = {}, policyHolds?: string[], restartPause = false) {
  if (options.version !== undefined && options.version !== agent.lifecycleVersion) return null;
  if (command === "resume" && agent.lifecycleHolds.includes("setup")) throw new AgentLifecycleConflict("Finish agent setup before resuming");
  if (command === "complete" && (!options.owner || !agent.lifecycleOperation?.leaseUntil || agent.lifecycleOperation?.leaseOwner !== options.owner ||
    Date.parse(agent.lifecycleOperation?.leaseUntil ?? "") <= Date.now() ||
    !agent.lifecycleOperation.hostComplete || agent.lifecycleRequiredPluginIds === null ||
    agent.lifecycleRequiredPluginIds.some(id => !agent.lifecycleOperation!.completedPluginIds.includes(id)))) return null;
  if (command === "retry") {
    transition(agent.lifecycleState, command);
    if (options.responsibleUserId && !agent.lifecycleOperation?.responsibleUserId) {
      await effects.notifyWork(tx);
      const [restarted] = await tx.update(agents).set({ lifecycleError: null, lifecycleVersion: agent.lifecycleVersion + 1,
        lifecycleOperation: { ...agent.lifecycleOperation, id: randomUUID(), responsibleUserId: options.responsibleUserId,
          hostComplete: false, completedPluginIds: [], attempts: 0, leaseOwner: undefined, leaseUntil: undefined, leaseHolder: undefined,
          retryAt: undefined, retryRequired: undefined, verificationFailures: undefined, waitingForSignal: undefined, recheckRequested: undefined },
        updatedAt: new Date(),
      }).where(eq(agents.id, agent.id)).returning();
      return restarted;
    }
    if (agent.lifecycleOperation?.leaseUntil && Date.parse(agent.lifecycleOperation.leaseUntil) > Date.now()) {
      await effects.notifyWork(tx);
      const [requested] = await tx.update(agents).set({ lifecycleOperation:
        sql`${agents.lifecycleOperation} || '{"recheckRequested":true}'::jsonb`, updatedAt: new Date(),
      }).where(eq(agents.id, agent.id)).returning();
      return requested;
    }
    await effects.notifyWork(tx);
    const [updated] = await tx.update(agents).set({ lifecycleError: null,
      lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt' - 'retryRequired' - 'verificationPauseNoticePending' - 'verificationFailures' - 'leaseOwner' - 'leaseUntil' - 'leaseHolder' - 'waitingForSignal' - 'recheckRequested'`, updatedAt: new Date() }).where(eq(agents.id, agent.id)).returning();
    return updated;
  }
  if (command === "resume" && !["ready", "paused", "pausing", "resuming"].includes(agent.lifecycleState)) transition(agent.lifecycleState, command);
  let holds = policyHolds ?? agent.lifecycleHolds;
  const reason = options.reason ?? "manual";
  if (command === "reconcile" && policyHolds === undefined) {
    if (["pending_approval", "terminating", "cleaning_up", "terminated", "rejected"].includes(agent.lifecycleState)) return agent;
    const [company] = await tx.select().from(companies).where(eq(companies.id, agent.companyId));
    const policies = await tx.select().from(budgetPolicies).where(and(eq(budgetPolicies.companyId, agent.companyId),
      eq(budgetPolicies.scopeType, "agent"), eq(budgetPolicies.scopeId, agent.id)));
    let budgetBlocked = false;
    for (const policy of policies) if (await effects.policyBlocks(tx, policy)) budgetBlocked = true;
    holds = holds.filter(hold => hold !== "budget" && hold !== "company_archived" && hold !== "company_paused");
    if (budgetBlocked) holds.push("budget");
    if (company.status === "archived" || company.status === "deleting") holds.push("company_archived");
    if (company.status === "paused") holds.push("company_paused");
  }
  if (command === "pause") holds = [...new Set([...holds, reason])];
  if (command === "resume") holds = holds.filter(hold => reason === "user" ? ["budget", "budget_unpriced", "company_archived", "company_paused"].includes(hold) : hold !== reason);
  const blockingHolds = holds.filter(hold => hold !== "setup" || !["preparing", "verifying"].includes(agent.lifecycleState));
  let next = command === "reconcile"
    ? blockingHolds.length && !["pausing", "paused"].includes(agent.lifecycleState) ? "pausing" as const
      : !holds.length && agent.lifecycleState === "paused" ? "resuming" as const : agent.lifecycleState
    : command === "resume" && (holds.length || agent.lifecycleState === "pausing") ? agent.lifecycleState
    : transition(agent.lifecycleState, command, agent.lifecycleOperation?.resumeState);
  if (restartPause && next === "paused") next = "pausing";
  if (command === "complete" && next === "ready" && holds.length) next = "pausing";
  if (command === "complete" && next === "paused" && !holds.length) next = "resuming";
  if (["complete", "reconcile"].includes(command) && next === "paused" && holds.length === 1 && holds[0] === "setup"
    && await effects.setupRequiresPreparation(tx, agent.companyId, agent.defaultEnvironmentId, agent)) next = "preparing";
  if (next === agent.lifecycleState) {
    if (JSON.stringify(holds) !== JSON.stringify(agent.lifecycleHolds) || agent.pauseReason !== (holds[0] ?? null)) {
      const [updated] = await tx.update(agents).set({ lifecycleHolds: holds, pauseReason: holds[0] ?? null }).where(eq(agents.id, agent.id)).returning();
      return updated;
    }
    return agent;
  }
  const operation: AgentLifecycleOperation = {
    responsibleUserId: agent.lifecycleOperation?.responsibleUserId,
    id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 0,
    resumeState: next === "pausing"
      ? agent.lifecycleState === "preparing" || agent.lifecycleState === "verifying" ? agent.lifecycleState : agent.lifecycleOperation?.resumeState ?? "ready"
      : agent.lifecycleOperation?.resumeState,
  };
  if (next === "ready") operation.resumeState = "ready";
  if (next === "pausing") {
    const [company] = await tx.select({ pauseReason: companies.pauseReason }).from(companies)
      .where(eq(companies.id, agent.companyId));
    operation.pauseCause = { holds, companyPauseReason: company?.pauseReason ?? null };
  }
  const status = compatibilityStatus(next, agent.status);
  if(!canConfigureAgentConnection(agent)&&canConfigureAgentConnection({lifecycleState:next,status}))await effects.beforeConnectionEligibilityRestore?.(tx,agent.companyId,agent.id);
  if (status !== agent.status) await effects.beforeStatusChange(tx, agent.companyId, agent.id, agent.status, status);
  if (isLifecycleWorkPending(next)) await effects.notifyWork(tx);
  const [updated] = await tx.update(agents).set({
    lifecycleHolds: holds, lifecycleState: next, lifecycleVersion: agent.lifecycleVersion + 1, lifecycleError: null,
    lifecycleOperation: operation, status,
    pauseReason: holds[0] ?? null,
    pausedAt: next === "pausing" ? new Date() : next === "ready" ? null : agent.pausedAt,
    updatedAt: new Date(),
  }).where(eq(agents.id, agent.id)).returning();
  if (next === "terminating" || next === "rejected") {
    await tx.update(agentApiKeys).set({ revokedAt: new Date() }).where(eq(agentApiKeys.agentId, agent.id));
    await effects.clearPrimary(tx, agent.companyId, agent.id);
  }
  if (command === "approve") await effects.recordCreation(tx, agent.companyId, agent.id);
  if (next === "pausing" || next === "resuming" || next === "terminating" || next === "rejected") {
    await effects.recordStatus(tx, agent.companyId, agent.id,
      next === "resuming" ? "paused" : "idle",
      next === "resuming" ? "idle" : next === "pausing" ? "paused" : "terminated");
  }
  return updated;
}

/** Apply a computed hold without resolving policies or opening another transaction. */
export async function applyAgentPolicyHoldsInTransaction(tx: Db, effects: LifecycleEffects,
  companyId: string, agentId: string, patch: { budget?: boolean; budgetUnpriced?: boolean; companyStatus?: string; restartPause?: boolean }, lockedAgent?: LifecycleRow) {
  if (!("nestedIndex" in tx)) throw new AgentLifecycleConflict("Policy holds require the caller's accounting transaction");
  const agent = lockedAgent ?? (await tx.select().from(agents).where(and(
    eq(agents.id, agentId), eq(agents.companyId, companyId),
  )).for("update"))[0];
  if (!agent || agent.companyId !== companyId || ["pending_approval", "terminating", "cleaning_up", "terminated", "rejected"].includes(agent.lifecycleState)) return null;
  let holds = [...agent.lifecycleHolds];
  if (patch.budget !== undefined) {
    holds = holds.filter(hold => hold !== "budget");
    if (patch.budget) holds.push("budget");
  }
  if (patch.budgetUnpriced !== undefined) {
    holds = holds.filter(hold => hold !== "budget_unpriced");
    if (patch.budgetUnpriced) holds.push("budget_unpriced");
  }
  if (patch.companyStatus !== undefined) {
    holds = holds.filter(hold => hold !== "company_paused" && hold !== "company_archived");
    if (patch.companyStatus === "paused") holds.push("company_paused");
    if (patch.companyStatus === "archived" || patch.companyStatus === "deleting") holds.push("company_archived");
  }
  return changeLockedAgent(tx, effects, agent, "reconcile", {}, holds, patch.restartPause);
}

export function createLifecycleStore(db: Db, effects: LifecycleEffects): LifecycleStore {
  const get = (id: string) => db.select().from(agents).where(eq(agents.id, id)).then(rows => rows[0] ?? null);
  return {
    get,
    async change(id, command, options = {}) {
      const existing = await get(id);
      if (!existing) return null;
      return effects.transaction(db, existing.companyId, async tx => {
        const [agent] = await tx.select().from(agents).where(eq(agents.id, id)).for("update", command === "reconcile" ? { skipLocked: true } : undefined);
        if (!agent) return null;
        return changeLockedAgent(tx, effects, agent, command, options);
      });
    },
    async claim(id, owner, now) {
      // leaseHolder names the claiming process, so restart recovery settles a dead holder's lease at once.
      const leaseHolder = effects.leaseHolder?.() ?? null;
      const [agent] = await db.update(agents).set({
        lifecycleOperation: sql`(coalesce(${agents.lifecycleOperation}, '{"id":"", "hostComplete":false, "completedPluginIds":[], "attempts":0}'::jsonb) - 'recheckRequested')
          || jsonb_build_object('leaseOwner', ${owner}::text, 'leaseUntil', ${(new Date(now.getTime() + 120_000)).toISOString()}::text,
            'attempts', coalesce((${agents.lifecycleOperation}->>'attempts')::integer, 0) + 1)
          || ${JSON.stringify(leaseHolder ? { leaseHolder } : {})}::jsonb`,
      }).where(and(eq(agents.id, id), pendingLifecycleWork,
        sql`(${agents.lifecycleState} in ('pausing', 'terminating', 'cleaning_up') or exists (
          select 1 from ${companies} where ${companies.id} = ${agents.companyId} and ${companies.status} = 'active'))`,
        sql`coalesce((${agents.lifecycleOperation}->>'leaseUntil')::timestamptz, '-infinity') <= ${now.toISOString()}::timestamptz`,
        sql`coalesce((${agents.lifecycleOperation}->>'retryAt')::timestamptz, '-infinity') <= ${now.toISOString()}::timestamptz`,
      )).returning();
      return agent ?? null;
    },
    async renew(agent, owner, now) {
      const rows = await db.update(agents).set({ lifecycleOperation: sql`jsonb_set(${agents.lifecycleOperation}, '{leaseUntil}', ${JSON.stringify(new Date(now.getTime() + 120_000).toISOString())}::jsonb)` })
        .where(and(eq(agents.id, agent.id), eq(agents.lifecycleVersion, agent.lifecycleVersion), sql`${agents.lifecycleOperation}->>'leaseOwner' = ${owner}`)).returning({ id: agents.id });
      return rows.length > 0;
    },
    async setRequiredPlugins(agent, owner, pluginIds) {
      const rows = await db.update(agents).set({ lifecycleRequiredPluginIds: pluginIds })
        .where(and(eq(agents.id, agent.id), eq(agents.lifecycleVersion, agent.lifecycleVersion),
          agent.lifecycleRequiredPluginIds === null ? sql`${agents.lifecycleRequiredPluginIds} is null`
            : sql`${agents.lifecycleRequiredPluginIds} = ${JSON.stringify(agent.lifecycleRequiredPluginIds)}::jsonb`,
          sql`${agents.lifecycleOperation}->>'leaseOwner' = ${owner}`)).returning({ id: agents.id });
      return rows.length > 0;
    },
    async completeHost(agent, owner) {
      const rows = await db.update(agents).set({
        lifecycleOperation: sql`jsonb_set(${agents.lifecycleOperation}, '{hostComplete}', 'true'::jsonb)`,
      }).where(and(eq(agents.id, agent.id), eq(agents.lifecycleVersion, agent.lifecycleVersion),
        sql`${agents.lifecycleOperation}->>'leaseOwner' = ${owner}`)).returning({ id: agents.id });
      return rows.length > 0;
    },
    async completePlugin(agent, owner, pluginId) {
      const rows = await db.update(agents).set({
        lifecycleOperation: sql`jsonb_set(${agents.lifecycleOperation}, '{completedPluginIds}',
          coalesce(${agents.lifecycleOperation}->'completedPluginIds', '[]'::jsonb) || ${JSON.stringify([pluginId])}::jsonb)`,
      }).where(and(eq(agents.id, agent.id), eq(agents.lifecycleVersion, agent.lifecycleVersion),
        sql`${agents.lifecycleRequiredPluginIds} @> ${JSON.stringify([pluginId])}::jsonb`,
        sql`${agents.lifecycleOperation}->>'leaseOwner' = ${owner}`)).returning({ id: agents.id });
      return rows.length > 0;
    },
    async defer(agent, owner, error, now, options) {
      if (options?.waitForSignal && agent.lifecycleState === "verifying") {
        const rows = await db.update(agents).set({ lifecycleError: null,
          lifecycleOperation: sql`(${agents.lifecycleOperation} - 'leaseOwner' - 'leaseUntil' - 'leaseHolder' - 'retryAt' - 'waitingForSignal' - 'recheckRequested')
            || case when coalesce(${agents.lifecycleOperation}->>'recheckRequested', 'false') = 'true'
              then '{}'::jsonb else '{"waitingForSignal":true}'::jsonb end`,
          updatedAt: now,
        }).where(and(eq(agents.id, agent.id), eq(agents.lifecycleVersion, agent.lifecycleVersion),
          sql`${agents.lifecycleOperation}->>'leaseOwner' = ${owner}`)).returning({ id: agents.id });
        return rows.length > 0;
      }
      const previousPasses = (agent.lifecycleOperation as { pendingPasses?: unknown } | null)?.pendingPasses;
      const pendingPasses = options?.pendingReason ? (typeof previousPasses === "number" ? previousPasses : 0) + 1 : undefined;
      const retry: Partial<AgentLifecycleOperation> = options?.retryRequired && ["verifying", "resuming"].includes(agent.lifecycleState)
        ? {
            retryRequired: true,
            ...(options.verificationPauseNoticePending
              ? { verificationPauseNoticePending: true, retryAt: new Date(now.getTime() + 60_000).toISOString() }
              : {}),
          }
        : { retryAt: new Date(now.getTime() + (pendingPasses ? lifecyclePendingRetryDelayMs(pendingPasses) : error ? 60_000 : 2_000)).toISOString() };
      if (options?.pendingReason && pendingPasses) Object.assign(retry, { pendingReason: options.pendingReason, pendingPasses });
      if (options?.verificationFailures !== undefined && agent.lifecycleState === "verifying") {
        retry.verificationFailures = options.verificationFailures;
      }
      const rows = await db.update(agents).set({
        lifecycleError: sql`case when coalesce(${agents.lifecycleOperation}->>'recheckRequested', 'false') = 'true' then null else ${error}::text end`,
        lifecycleOperation: sql`((case when coalesce(${agents.lifecycleOperation}->>'recheckRequested', 'false') = 'true'
            then ${agents.lifecycleOperation} - 'verificationFailures' else ${agents.lifecycleOperation} end)
          - 'leaseOwner' - 'leaseUntil' - 'leaseHolder' - 'retryAt' - 'retryRequired' - 'verificationPauseNoticePending' - 'waitingForSignal' - 'recheckRequested')
          || case when coalesce(${agents.lifecycleOperation}->>'recheckRequested', 'false') = 'true'
            then '{}'::jsonb else ${JSON.stringify(retry)}::jsonb end`,
        updatedAt: now,
      }).where(and(eq(agents.id, agent.id), eq(agents.lifecycleVersion, agent.lifecycleVersion),
        sql`${agents.lifecycleOperation}->>'leaseOwner' = ${owner}`)).returning({ id: agents.id });
      return rows.length > 0;
    },
    async clearVerificationPauseNotice(agent, owner) {
      const rows = await db.update(agents).set({
        lifecycleError: sql`case when coalesce(${agents.lifecycleOperation}->>'recheckRequested', 'false') = 'true' then null else ${agents.lifecycleError} end`,
        lifecycleOperation: sql`case when coalesce(${agents.lifecycleOperation}->>'recheckRequested', 'false') = 'true'
          then ${agents.lifecycleOperation} - 'retryRequired' - 'verificationPauseNoticePending' - 'verificationFailures' - 'retryAt' - 'leaseOwner' - 'leaseUntil' - 'leaseHolder' - 'waitingForSignal' - 'recheckRequested'
          else ${agents.lifecycleOperation} - 'verificationPauseNoticePending' - 'retryAt' - 'leaseOwner' - 'leaseUntil' - 'leaseHolder' end`,
        updatedAt: new Date(),
      }).where(and(
        eq(agents.id, agent.id),
        eq(agents.lifecycleVersion, agent.lifecycleVersion),
        sql`coalesce(${agents.lifecycleOperation}->>'retryRequired', 'false') = 'true'`,
        sql`coalesce(${agents.lifecycleOperation}->>'verificationPauseNoticePending', 'false') = 'true'`,
        owner ? sql`${agents.lifecycleOperation}->>'leaseOwner' = ${owner}` : sql`not (${agents.lifecycleOperation} ? 'leaseOwner')`,
      )).returning({ id: agents.id });
      return rows.length > 0;
    },
    async pending(limit, now) {
      return db.select({ id: agents.id }).from(agents).where(and(
        pendingLifecycleWork,
        sql`coalesce((${agents.lifecycleOperation}->>'leaseUntil')::timestamptz, '-infinity') <= ${now.toISOString()}::timestamptz`,
        sql`coalesce((${agents.lifecycleOperation}->>'retryAt')::timestamptz, '-infinity') <= ${now.toISOString()}::timestamptz`,
      )).orderBy(asc(agents.updatedAt), asc(agents.id)).limit(limit).then(rows => rows.map(row => row.id));
    },
  };
}

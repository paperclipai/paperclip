import { and, asc, eq, exists, gt, isNotNull, sql } from "drizzle-orm";
import { heartbeatRuns, issues, nativeRunFinalizations, statusDecisionEffects, type Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import type { NativeFinalizationWorkScope } from "../native-finalization-notifications.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { dispatchPendingNativeStatusEffects, nativePendingEffectDueAt } from "./status-decision-committer.js";

export function pendingNativeStatusEffectsCondition(db: Db) {
  return exists(db.select({ id: statusDecisionEffects.id }).from(statusDecisionEffects).where(and(
    eq(statusDecisionEffects.companyId, nativeRunFinalizations.companyId),
    eq(statusDecisionEffects.issueId, nativeRunFinalizations.issueId),
    eq(statusDecisionEffects.decisionId, nativeRunFinalizations.decisionId),
    sql`${statusDecisionEffects.deliveryState} in ('pending', 'failed')`,
  )));
}

const MAX_INLINE_PENDING_EFFECT_DECISIONS = 500;

export async function findPendingNativeStatusEffects(db: Db, scope?: NativeFinalizationWorkScope, after?: string) {
  let pendingDecisionIds: string[] | undefined;
  if (!scope?.runId) {
    // Drive unscoped and company-wide discovery from the tiny partial index
    // `status_decision_effects_pending_delivery_idx` so empty/near-empty
    // pending-effect queues do not scan `native_run_finalizations` and probe
    // `status_decision_effects` once per committed finalization.
    const pending = await db
      .selectDistinct({ decisionId: statusDecisionEffects.decisionId })
      .from(statusDecisionEffects)
      .where(and(
        scope ? eq(statusDecisionEffects.companyId, scope.companyId) : undefined,
        inArray(statusDecisionEffects.deliveryState, ["pending", "failed"]),
      ))
      .limit(MAX_INLINE_PENDING_EFFECT_DECISIONS + 1);
    if (pending.length === 0) return [];
    if (pending.length <= MAX_INLINE_PENDING_EFFECT_DECISIONS) {
      pendingDecisionIds = pending.map((row) => row.decisionId);
    }
  }
  return db.select({
    id: nativeRunFinalizations.runId, companyId: nativeRunFinalizations.companyId,
    issueId: nativeRunFinalizations.issueId, decisionId: nativeRunFinalizations.decisionId,
    phase: nativeRunFinalizations.phase, resultId: nativeRunFinalizations.resultId,
    nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
    leaseOwner: nativeRunFinalizations.leaseOwner, leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
  }).from(nativeRunFinalizations)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, nativeRunFinalizations.runId),
      eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId)))
    .innerJoin(issues, and(eq(issues.id, nativeRunFinalizations.issueId), eq(issues.companyId, nativeRunFinalizations.companyId)))
    .where(and(eq(heartbeatRuns.runtimeMode, "native"), isNotNull(nativeRunFinalizations.resultId),
      isNotNull(nativeRunFinalizations.decisionId), sql`${nativeRunFinalizations.phase} <> 'terminal_failure'`,
      scope ? and(eq(nativeRunFinalizations.companyId, scope.companyId), scope.runId ? eq(nativeRunFinalizations.runId, scope.runId) : undefined) : undefined,
      after ? gt(nativeRunFinalizations.runId, after) : undefined,
      pendingDecisionIds
        ? inArray(nativeRunFinalizations.decisionId, pendingDecisionIds)
        : pendingNativeStatusEffectsCondition(db),
    )).orderBy(asc(nativeRunFinalizations.runId)).limit(100);
}

export function registerNativePendingEffectWork(db: Db, coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, canRun: () => boolean) {
  type Entry = { id: string; companyId: string; dueAt: number };
  async function load(scope?: NativeFinalizationWorkScope, signal?: AbortSignal): Promise<Entry[]> {
    const entries: Entry[] = [];
    let after: string | undefined;
    while (canRun() && !signal?.aborted) {
      const rows = await findPendingNativeStatusEffects(db, scope, after);
      for (const row of rows) entries.push({ id: row.id, companyId: row.companyId, dueAt: nativePendingEffectDueAt(row)! });
      if (rows.length < 100) return entries;
      after = rows[rows.length - 1].id;
    }
    throw new Error("Native pending effect discovery stopped");
  }
  return registerScopedDeadlineWork(coordinator, {
    queue: DELIVERY_QUEUES.nativePendingEffects, batchSize: 25,
    decodeScope: (hint: string): NativeFinalizationWorkScope | undefined => hint === "*" ? undefined : JSON.parse(hint),
    scopeKey: { entry: (entry: Entry) => entry.companyId, scope: (scope: NativeFinalizationWorkScope) => scope.companyId },
    matches: (entry: Entry, scope?: NativeFinalizationWorkScope) => !scope || entry.companyId === scope.companyId && (!scope.runId || entry.id === scope.runId),
    scopeKey: { entry: (entry: Entry) => entry.companyId, scope: (scope: NativeFinalizationWorkScope) => scope.companyId },
    load,
    check: async (entry: Entry, signal?: AbortSignal) => {
      if (!canRun() || signal?.aborted) throw new Error("Native pending effect recovery stopped");
      const scope = { companyId: entry.companyId, runId: entry.id };
      const [current] = await findPendingNativeStatusEffects(db, scope);
      if (!current) return null;
      const dueAt = nativePendingEffectDueAt(current)!;
      if (dueAt > Date.now()) return { ...entry, dueAt };
      if (!canRun() || signal?.aborted) throw new Error("Native pending effect recovery stopped");
      await dispatchPendingNativeStatusEffects({ db, companyId: current.companyId, issueId: current.issueId,
        runId: current.id, decisionId: current.decisionId!, onlyWhenDue: true });
      const [pending] = await findPendingNativeStatusEffects(db, scope);
      if (!pending) return null;
      const nextDueAt = nativePendingEffectDueAt(pending)!;
      return { ...entry, dueAt: nextDueAt > Date.now() ? nextDueAt : Date.now() + 30_000 };
    },
  }, canRun);
}

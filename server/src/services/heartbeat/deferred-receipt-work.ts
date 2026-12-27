import { PersistedExecutionWaitRefusal } from "../deferred-execution-wait.js";
import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { agentWakeupRequests, type Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { assignmentWakePayloadSql, type DeferredExecutionScope, type DeferredReceiptRecoveryOptions } from "../deferred-execution-notifications.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { SHARED_WORKSPACE_BUSY_WAIT } from "../fresh-workspace-continuation.js";
import { dependencyResolvedWakePayloadSql } from "../issue-dependency-wakeups.js";
import { DEFERRED_CHAT_WAKE_RETRY_KEY, deferredChatWakeNextAttemptAt } from "../durable-chat-wakeup.js";

type Entry = { id: string; companyId: string; dueAt: number; immediate: boolean; operatorRetry?: boolean; forced?: boolean; gateCleared?: boolean };
type NativeIntentOptions = DeferredExecutionScope & {
  onDeferredDeadline(at: number): void;
  onError(error: unknown): void;
};

export function registerDeferredReceiptWork(
  db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  owner: {
    resume(scope: DeferredReceiptRecoveryOptions): Promise<unknown>;
    settleTaskChat(scope: DeferredExecutionScope): Promise<unknown>;
    createNativeBatch(): (scope: NativeIntentOptions) => Promise<unknown>;
    schedulingSuppressed(): Promise<boolean>;
    subscribeRefresh?(refresh: () => void): () => void;
  },
  canRun: () => boolean,
) {
  let unsubscribeRefresh: (() => void) | undefined;
  function releaseRefresh() {
    unsubscribeRefresh?.();
    unsubscribeRefresh = undefined;
  }
  async function sharedWorkspaceWait(entry: Entry) {
    const [waiting] = await db.select({
      parentRequestId: sql<string | null>`${agentWakeupRequests.payload}->>'taskRetryRequestId'`,
    }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, entry.companyId), eq(agentWakeupRequests.id, entry.id),
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      sql`${agentWakeupRequests.payload}#>>'{executionWait,reason}' = ${SHARED_WORKSPACE_BUSY_WAIT}`));
    return waiting;
  }
  function register(kind: "deferred" | "task_chat" | "native") {
    const cursors = new Map<string, string>();
    let enabled = false;
    let dispatchNative: ReturnType<typeof owner.createNativeBatch>;
    const queue = kind === "deferred" ? DELIVERY_QUEUES.deferredExecutionReceipts
      : kind === "task_chat" ? DELIVERY_QUEUES.taskRetryReceiptSettlement : DELIVERY_QUEUES.nativeStatusWakeIntents;
    return registerScopedDeadlineWork<Entry, DeferredExecutionScope>(coordinator, {
      queue,
      batchSize: kind === "native" ? 100 : undefined,
      reconstructionIntervalMs: 30_000,
      beforePass: async () => {
        enabled = !(await owner.schedulingSuppressed());
        if (kind === "native") dispatchNative = owner.createNativeBatch();
      },
      decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint),
      matches: (entry, scope) => !scope || entry.companyId === scope.companyId && (!scope.requestId || entry.id === scope.requestId),
      // A busy company can invalidate a paginated scan before the pending
      // batch drains. Keep unread ready receipts ahead of freshly reloaded
      // receipts already checked; actual wait/claim deadlines still replace
      // unless a gate-cleared targeted hint already promoted this receipt.
      mergeEntry: (pending, loaded) => pending.gateCleared && !loaded.gateCleared
        ? { ...loaded, dueAt: Math.min(pending.dueAt, loaded.dueAt), immediate: true, forced: true, gateCleared: true }
        : pending.immediate && loaded.immediate
          ? { ...loaded, dueAt: Math.min(pending.dueAt, loaded.dueAt) } : loaded,
      priority: entry => entry.operatorRetry ? 2 : entry.gateCleared ? 1 : 0,
      onStop: releaseRefresh,
      load: async scope => {
        const key = scope ? JSON.stringify({ companyId: scope.companyId, requestId: scope.requestId }) : "*";
        if (!enabled) { cursors.delete(key); return []; }
        const cursor = cursors.get(key);
        const operatorRetry = sql`coalesce(${agentWakeupRequests.reason}, '') = 'task_retry'
          and coalesce(${agentWakeupRequests.requestedByActorType}, '') = 'user'`;
        const columns = { id: agentWakeupRequests.id, companyId: agentWakeupRequests.companyId,
          status: agentWakeupRequests.status, updatedAt: agentWakeupRequests.updatedAt,
          claimedAt: agentWakeupRequests.claimedAt, error: agentWakeupRequests.error,
          operatorRetry: sql<boolean>`${operatorRetry}`,
          chatRetryAt: sql<string | null>`${agentWakeupRequests.payload} #>> ${`{${DEFERRED_CHAT_WAKE_RETRY_KEY},nextAttemptAt}`}`,
          delayed: sql<boolean>`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is not null
            or ${agentWakeupRequests.payload}->'executionWait' is not null`,
          interruptedLegacy: kind === "deferred"
            ? sql<boolean>`(${agentWakeupRequests.payload}->'queuedCommentInterrupt' is not null
              or ${agentWakeupRequests.payload}->'executionWait' is not null)
              and exists (select 1 from heartbeat_runs r
                where r.company_id = ${agentWakeupRequests.companyId} and r.agent_id = ${agentWakeupRequests.agentId}
                  and r.runtime_mode = 'legacy' and r.status = 'cancelled'
                  and r.result_json->>'queuedCommentInterruptQueueId' = ${agentWakeupRequests.id}::text)`
            : sql<boolean>`false`,
        };
        const eligible = and(
          scope ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
          scope?.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
          kind === "native" ? and(
            eq(agentWakeupRequests.requestedByActorType, "system"),
            eq(agentWakeupRequests.requestedByActorId, "native-status-committer"),
            sql`${agentWakeupRequests.status} IN ('queued', 'claimed')`,
            isNull(agentWakeupRequests.runId),
          ) : and(sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
            kind === "task_chat" ? and(eq(agentWakeupRequests.reason, "task_retry"),
              sql`${agentWakeupRequests.payload}#>>'{taskRetry,chatActionId}' is not null`) : or(
              eq(agentWakeupRequests.reason, "task_retry"),
              sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is not null`,
              sql`${agentWakeupRequests.payload}->'executionWait' is not null`,
              sql`jsonb_typeof(${agentWakeupRequests.payload}#>'{_paperclipWakeContext,wakeCommentIds}') = 'array'
                and ${agentWakeupRequests.payload}#>'{_paperclipWakeContext,wakeCommentIds}' <> '[]'::jsonb`,
              sql`${agentWakeupRequests.payload}->>'mutation' = 'interaction'`,
              sql`${agentWakeupRequests.payload}->>'mutation' = 'annotation_reaction'`,
              dependencyResolvedWakePayloadSql,
              assignmentWakePayloadSql,
              sql`exists (select 1 from heartbeat_runs r where r.company_id = ${agentWakeupRequests.companyId}
                and r.runtime_mode = 'legacy' and r.status = 'cancelled'
                and r.result_json->>'queuedCommentInterruptQueueId' = ${agentWakeupRequests.id}::text)`,
            )),
        );
        const prioritized = kind === "deferred" && !cursor
          ? await db.select(columns).from(agentWakeupRequests).where(and(eligible, operatorRetry))
            .orderBy(asc(agentWakeupRequests.id)).limit(100)
          : [];
        const rows = await db.select(columns).from(agentWakeupRequests).where(and(eligible,
          cursor ? gt(agentWakeupRequests.id, cursor) : undefined))
          .orderBy(asc(agentWakeupRequests.id)).limit(100);
        const complete = rows.length < 100;
        if (complete) cursors.delete(key); else cursors.set(key, rows.at(-1)!.id);
        const now = Date.now();
        return { rows: [...prioritized, ...rows].map(row => {
          const forced = kind === "deferred" && scope?.requestId === row.id;
          const gateCleared = forced && scope?.immediate === true;
          const chatRetryAt = kind === "deferred" && !forced && row.chatRetryAt ? Date.parse(row.chatRetryAt) : NaN;
          const deadline = kind === "native" && row.status === "claimed" && row.claimedAt ? row.claimedAt.getTime() + 60_000
            : kind === "native" && row.error ? row.updatedAt.getTime() + 30_000
            : kind === "deferred" && !gateCleared && row.delayed && !row.interruptedLegacy ? Math.max(row.updatedAt.getTime() + 30_000, chatRetryAt || 0)
            : Number.isFinite(chatRetryAt) ? chatRetryAt
            : null;
          const immediate = deadline === null || deadline <= now;
          return { id: row.id, companyId: row.companyId, dueAt: immediate ? now : deadline, immediate,
            operatorRetry: kind === "deferred" && row.operatorRetry, forced, gateCleared };
        }), complete };
      },
      check: async entry => {
        if (!enabled) return null;
        if (kind !== "task_chat") {
          const [current] = await db.select({ status: agentWakeupRequests.status, payload: agentWakeupRequests.payload,
            updatedAt: agentWakeupRequests.updatedAt, claimedAt: agentWakeupRequests.claimedAt, error: agentWakeupRequests.error,
            interruptedLegacy: kind === "deferred"
              ? sql<boolean>`${agentWakeupRequests.status} = 'deferred_issue_execution'
                and (${agentWakeupRequests.payload}->'queuedCommentInterrupt' is not null
                  or ${agentWakeupRequests.payload}->'executionWait' is not null)
                and exists (select 1 from heartbeat_runs r
                  where r.company_id = ${agentWakeupRequests.companyId} and r.agent_id = ${agentWakeupRequests.agentId}
                    and r.runtime_mode = 'legacy' and r.status = 'cancelled'
                    and r.result_json->>'queuedCommentInterruptQueueId' = ${agentWakeupRequests.id}::text)`
              : sql<boolean>`false`,
          }).from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, entry.companyId),
            eq(agentWakeupRequests.id, entry.id)));
          if (!current) return null;
          const chatRetryAt = kind === "deferred" && !entry.forced && current.status === "deferred_issue_execution"
            ? deferredChatWakeNextAttemptAt(current.payload) : null;
          const delayedDue = kind === "native" && current.status === "claimed" && current.claimedAt
            ? current.claimedAt.getTime() + 60_000
            : kind === "native" && current.status === "queued" && current.error ? current.updatedAt.getTime() + 30_000
              : kind === "deferred" && !entry.gateCleared && current.status === "deferred_issue_execution" && !current.interruptedLegacy
                && (current.payload?.queuedCommentInterrupt || current.payload?.executionWait)
                ? current.updatedAt.getTime() + 30_000 : null;
          const due = chatRetryAt === null ? delayedDue : Math.max(delayedDue ?? 0, chatRetryAt);
          if (due !== null && due > Date.now()) return { ...entry, dueAt: due, immediate: false };
        }
        const errors: unknown[] = [];
        let next: number | null = null;
        const scope = { companyId: entry.companyId, requestId: entry.id };
        if (kind === "native") await dispatchNative({ ...scope,
          onDeferredDeadline: at => { next = next === null ? at : Math.min(next, at); },
          onError: error => { errors.push(error); },
        });
        else if (kind === "task_chat") await owner.settleTaskChat(scope);
        else {
          const failed = (error: unknown) => { if (!(error instanceof PersistedExecutionWaitRefusal)) errors.push(error); };
          const resume = async (requestId: string) => {
            try { await owner.resume({ ...scope, requestId, onError: failed,
              onDeferredDeadline: at => { next = next === null ? at : Math.min(next, at); } }); }
            catch (error) { failed(error); }
          };
          await resume(entry.id);
          // A connected-conversation Retry records this wait on its chat receipt,
          // but only the parent Retry receipt can start that chat request again.
          const chatRetry = await sharedWorkspaceWait(entry);
          if (chatRetry?.parentRequestId) await resume(chatRetry.parentRequestId);
        }
        if (errors.length) throw new AggregateError(errors, `Deferred receipt ${entry.id} could not settle`);
        if (kind !== "native") {
          // ponytail: a workspace operation finishing sends no notification, so a
          // Retry waiting on the shared folder polls every 30 s while it waits.
          if (await sharedWorkspaceWait(entry)) next = Math.min(next ?? Infinity, Date.now() + 30_000);
        }
        return next === null ? null : { ...entry, dueAt: next, immediate: false, forced: false, gateCleared: false };
      },
    }, canRun);
  }
  const workers = [register("deferred"), register("task_chat"), register("native")];
  unsubscribeRefresh = owner.subscribeRefresh?.(() => { for (const worker of workers) worker.refresh(); });
  return { ready: Promise.all(workers.map(worker => worker.ready)),
    wake() { for (const worker of workers) worker.invalidate(); },
    async stop() { await Promise.all(workers.map(worker => worker.stop())); } };
}

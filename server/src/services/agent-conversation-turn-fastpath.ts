import { sql } from "drizzle-orm";
import {
  heartbeatRuns,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  DATABASE_WORK_CHANNEL,
  databaseWorkCommitNotification,
  publishDatabaseWorkSettled,
} from "@paperclipai/db/work-signals";
import { isUuidLike } from "@paperclipai/shared";
import { isContextCompactionRun } from "./context-compaction.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

const JS_TRIM_WHITESPACE_CHARS =
  " \t\n\r\f\v\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

export type FastConversationTurnPrepareResult = {
  context: Record<string, unknown>;
  reset: boolean;
  conversation: boolean;
  adoptedCheckout?: boolean;
};

/**
 * Single-RTT atomic CTE fastpath for non-reset conversation turns. Locks the
 * issue row with `FOR NO KEY UPDATE`, validates `conversationSessionGeneration`,
 * detects `/new` reset wakes (returning `null` so the caller runs the full
 * reset transaction), optionally adopts `checkout_run_id` / `execution_run_id`,
 * and updates `issues` + `heartbeat_runs.context_snapshot` in one round-trip.
 */
export async function tryPrepareConversationTurnFast(
  db: Db,
  params: {
    run: typeof heartbeatRuns.$inferSelect;
    context: Record<string, unknown>;
    issueId: string;
    commentId: string | null;
    needsHistoricalQuestionBoundary: boolean;
    adoptCheckoutForAgentId?: string | null;
  },
): Promise<FastConversationTurnPrepareResult | null> {
  const { run, context, issueId, commentId, needsHistoricalQuestionBoundary } = params;
  if (
    typeof db.execute !== "function" ||
    !isUuidLike(issueId) ||
    !isUuidLike(run.companyId) ||
    !isUuidLike(run.id) ||
    (commentId !== null && !isUuidLike(commentId)) ||
    isContextCompactionRun(context) ||
    needsHistoricalQuestionBoundary
  ) {
    return null;
  }

  const expectedGeneration =
    typeof context.conversationSessionGeneration === "number" &&
    Number.isInteger(context.conversationSessionGeneration)
      ? context.conversationSessionGeneration
      : null;
  const adoptAgentId =
    params.adoptCheckoutForAgentId && isUuidLike(params.adoptCheckoutForAgentId)
      ? params.adoptCheckoutForAgentId
      : null;
  const commitNotifications = [
    databaseWorkCommitNotification(db, DELIVERY_QUEUES.issueMonitors),
    databaseWorkCommitNotification(db, DELIVERY_QUEUES.agentTimers),
  ].filter((payload): payload is string => Boolean(payload));

  const fastRows = await db.execute<{
    found: boolean;
    isConversationIssue: boolean;
    generationMismatch: boolean;
    isReset: boolean;
    generation: number | null;
    adoptedCheckout: boolean;
  }>(sql`
    with locked_issue as materialized (
      select
        i.id,
        i.company_id,
        i.conversation_agent_id,
        i.conversation_user_id,
        i.conversation_session_generation,
        i.assignee_agent_id,
        i.checkout_run_id,
        i.execution_run_id
      from ${issues} i
      where i.id = ${issueId}::uuid
        and i.company_id = ${run.companyId}::uuid
      for no key update
    ),
    wake_comment as materialized (
      select ic.id, ic.author_user_id, ic.body
      from ${issueComments} ic
      where ${commentId}::uuid is not null
        and ic.id = ${commentId}::uuid
        and ic.issue_id = ${issueId}::uuid
        and ic.company_id = ${run.companyId}::uuid
    ),
    verdict as materialized (
      select
        exists (select 1 from locked_issue) as found,
        coalesce((
          select li.conversation_agent_id is not null and li.conversation_user_id is not null
          from locked_issue li
        ), false) as is_conv,
        coalesce((
          select ${expectedGeneration}::int is not null
            and li.conversation_session_generation <> ${expectedGeneration}::int
          from locked_issue li
        ), false) as gen_mismatch,
        coalesce((
          select wc.author_user_id is not null
            and btrim(coalesce(wc.body, ''), ${JS_TRIM_WHITESPACE_CHARS}) = '/new'
          from wake_comment wc
        ), false) as is_reset,
        (select li.conversation_session_generation from locked_issue li) as generation,
        coalesce((
          select ${adoptAgentId}::uuid is not null
            and li.assignee_agent_id = ${adoptAgentId}::uuid
            and (li.checkout_run_id is null or li.checkout_run_id = ${run.id}::uuid)
            and (li.execution_run_id is null or li.execution_run_id = ${run.id}::uuid)
          from locked_issue li
        ), false) as can_adopt
    ),
    updated_issue as (
      update ${issues} u
      set
        conversation_state = 'active',
        status = 'in_progress',
        checkout_run_id = case when (select can_adopt from verdict) then ${run.id}::uuid else u.checkout_run_id end,
        execution_run_id = case when (select can_adopt from verdict) then ${run.id}::uuid else u.execution_run_id end,
        execution_locked_at = case when (select can_adopt from verdict) then now() else u.execution_locked_at end,
        updated_at = now()
      from verdict v
      where v.found and v.is_conv and not v.gen_mismatch and not v.is_reset
        and u.id = ${issueId}::uuid
        and u.company_id = ${run.companyId}::uuid
      returning u.id
    ),
    updated_run as (
      update ${heartbeatRuns} hr
      set context_snapshot = coalesce(hr.context_snapshot, '{}'::jsonb)
        || jsonb_build_object(
          'conversationSessionGeneration', v.generation,
          'conversationMode', true
        )
        || (case when v.can_adopt then '{"paperclipHarnessCheckedOut":true}'::jsonb else '{}'::jsonb end)
      from verdict v
      inner join updated_issue ui on true
      where v.found and v.is_conv and not v.gen_mismatch and not v.is_reset
        and hr.id = ${run.id}::uuid
      returning hr.id
    ),
    notify_remote as materialized (
      select pg_notify(${DATABASE_WORK_CHANNEL}, payload)
      from jsonb_array_elements_text(${JSON.stringify(commitNotifications)}::jsonb) as n(payload)
      where exists (select 1 from updated_run)
    )
    select
      v.found as "found",
      v.is_conv as "isConversationIssue",
      v.gen_mismatch as "generationMismatch",
      v.is_reset as "isReset",
      v.generation as "generation",
      (exists (select 1 from updated_issue) and v.can_adopt) as "adoptedCheckout",
      (select count(*)::int from notify_remote) as "notifiedCount"
    from verdict v
  `);
  const fastList = Array.isArray(fastRows)
    ? fastRows
    : ((fastRows as { rows?: typeof fastRows }).rows ?? []);
  const fast = fastList[0];
  if (!fast) return null;
  if (!fast.found || !fast.isConversationIssue) {
    return { context, reset: false, conversation: false, adoptedCheckout: false };
  }
  if (fast.generationMismatch) {
    throw new Error("Conversation session changed; this older turn cannot resume");
  }
  if (!fast.isReset && typeof fast.generation === "number") {
    publishDatabaseWorkSettled(db, DELIVERY_QUEUES.issueMonitors);
    publishDatabaseWorkSettled(db, DELIVERY_QUEUES.agentTimers);
    const next: Record<string, unknown> = {
      ...context,
      conversationSessionGeneration: fast.generation,
      conversationMode: true,
      ...(fast.adoptedCheckout ? { paperclipHarnessCheckedOut: true } : {}),
    };
    return {
      context: next,
      reset: false,
      conversation: true,
      adoptedCheckout: Boolean(fast.adoptedCheckout),
    };
  }
  return null;
}

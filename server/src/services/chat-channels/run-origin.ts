import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import { chatConversations, chatEndpoints, chatMessageLinks, heartbeatRuns, issueComments, runIdentityContexts, type Db } from "@paperclipai/db";
import type { ChatProvider } from "@paperclipai/shared";
import { forbidden, HttpError } from "../../errors.js";
import { boundRunIssueId, boundRunIssueIdSql } from "../run-task-binding.js";

type Run = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "responsibleUserId" | "activeIdentityContextId" | "nativeIssueId" | "issueId" | "contextSnapshot">;
type Context = typeof runIdentityContexts.$inferSelect;
type Options = { allowLegacyWakeComment?: boolean; provider?: ChatProvider };

/** A value of one provenance read: a literal of the run in a single read, or a
 * column of the request row in a batch read. */
type Value = string | SQL;

const contextColumns = {
  id: runIdentityContexts.id, runId: runIdentityContexts.runId, companyId: runIdentityContexts.companyId,
  status: runIdentityContexts.status, responsibleUserId: runIdentityContexts.responsibleUserId,
  messageId: runIdentityContexts.messageId, parentContextId: runIdentityContexts.parentContextId,
};
const readColumns = {
  context: contextColumns,
  link: { issueId: chatConversations.issueId, provider: chatEndpoints.provider },
  boardMessage: { authorUserId: issueComments.authorUserId },
  parent: contextColumns,
  sourceRun: {
    issueId: boundRunIssueIdSql().as("bound_issue_id"),
    responsibleUserId: heartbeatRuns.responsibleUserId,
    wakeCommentId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'wakeCommentId'`.as("wake_comment_id"),
  },
};

/** The reads of the provenance check. Each read returns its first row, if
 * any. The single check and the batch check build every read here, so both
 * apply the same joins, company scope and filters. */
const provenanceReads = {
  /** The active identity context of the run. */
  context: (db: Db, of: Record<"contextId" | "runId" | "companyId", Value>) => db.select(readColumns.context)
    .from(runIdentityContexts).where(and(
      eq(runIdentityContexts.id, of.contextId),
      eq(runIdentityContexts.runId, of.runId),
      eq(runIdentityContexts.companyId, of.companyId),
      eq(runIdentityContexts.status, "accepted"),
    )).limit(1),
  /** The channel conversation that received the accepted message. */
  link: (db: Db, of: Record<"messageId" | "companyId", Value>) => db.select(readColumns.link).from(chatMessageLinks)
    .innerJoin(chatConversations, and(eq(chatConversations.id, chatMessageLinks.conversationId), eq(chatConversations.companyId, of.companyId)))
    .innerJoin(chatEndpoints, and(eq(chatEndpoints.id, chatConversations.endpointId), eq(chatEndpoints.companyId, of.companyId)))
    .where(and(eq(chatMessageLinks.companyId, of.companyId), eq(chatMessageLinks.commentId, of.messageId),
      eq(chatMessageLinks.direction, "inbound"))).limit(1),
  /** The accepted message as a board message of the task of the run. */
  boardMessage: (db: Db, of: Record<"messageId" | "companyId" | "issueId", Value>) => db.select(readColumns.boardMessage)
    .from(issueComments).where(and(
      eq(issueComments.id, of.messageId), eq(issueComments.companyId, of.companyId),
      eq(issueComments.issueId, of.issueId),
      or(eq(issueComments.authorType, "user"), and(isNull(issueComments.authorType), isNull(issueComments.authorAgentId))),
      isNull(issueComments.deletedAt),
    )).limit(1),
  /** The identity context that the current context continues. */
  parent: (db: Db, of: Record<"contextId" | "companyId", Value>) => db.select(readColumns.parent)
    .from(runIdentityContexts).where(and(
      eq(runIdentityContexts.id, of.contextId),
      eq(runIdentityContexts.companyId, of.companyId),
      eq(runIdentityContexts.status, "accepted"),
    )).limit(1),
  /** The run of the parent context, for the same agent. */
  sourceRun: (db: Db, of: Record<"runId" | "companyId" | "agentId", Value>) => db.select(readColumns.sourceRun)
    .from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, of.runId),
      eq(heartbeatRuns.companyId, of.companyId),
      eq(heartbeatRuns.agentId, of.agentId),
    )).limit(1),
};

type Kind = keyof typeof provenanceReads;
type Row<K extends Kind> = Awaited<ReturnType<typeof provenanceReads[K]>>[number];
type Values<K extends Kind> = Record<keyof Parameters<typeof provenanceReads[K]>[1], string>;
type Read = { [K in Kind]: { kind: K; values: Values<K> } }[Kind];
type ReadOf = (db: Db, of: Record<string, Value>) => ReturnType<typeof provenanceReads[Kind]>;
type Walk = Generator<Read, string | null, unknown>;

/** Every value of a read is a UUID. A run without a task binding matches no board message. */
const NO_TASK = "00000000-0000-0000-0000-000000000000";

function* read<K extends Kind>(kind: K, values: Values<K>): Generator<Read, Row<K> | undefined, unknown> {
  return (yield { kind, values } as Read) as Row<K> | undefined;
}

/** The provenance decision for one run. The walk asks for one read at a time
 * and decides on the returned rows only, so the single check and the batch
 * check make the same decision from the same rows. */
function* sourceMessageWalk(run: Run, options: Options & { context?: Row<"context"> | null }): Walk {
  let legacyMessageId = options.allowLegacyWakeComment && typeof run.contextSnapshot?.wakeCommentId === "string"
    ? run.contextSnapshot.wakeCommentId : null;
  if (!run.activeIdentityContextId) {
    return legacyMessageId;
  }
  const active = options.context ?? (yield* read("context", {
    contextId: run.activeIdentityContextId, runId: run.id, companyId: run.companyId,
  }));
  if (!active || active.id !== run.activeIdentityContextId || active.runId !== run.id ||
      active.companyId !== run.companyId || active.status !== "accepted" ||
      active.responsibleUserId !== run.responsibleUserId) {
    throw forbidden("Chat requester provenance changed");
  }
  let origin: Row<"context"> = active;
  const seen = new Set<string>();
  let acceptedMessageSeen = false;
  while (true) {
    if (origin.messageId) {
      acceptedMessageSeen = true;
      if (!options.provider) return origin.messageId;
      const inherited = origin.id !== active.id;
      const link = yield* read("link", { messageId: origin.messageId, companyId: run.companyId });
      if (link) {
        if (link.issueId !== boundRunIssueId(run)) {
          if (inherited) return legacyMessageId;
          throw forbidden("Chat request belongs to another task");
        }
        if (link.provider !== options.provider) return null;
        return origin.messageId;
      }
      const message = yield* read("boardMessage", {
        messageId: origin.messageId, companyId: run.companyId, issueId: boundRunIssueId(run) ?? NO_TASK,
      });
      if (!run.responsibleUserId || message?.authorUserId !== run.responsibleUserId) {
        if (inherited) return legacyMessageId;
        throw forbidden("Chat requester provenance changed");
      }
      // This verified board message may continue its same-user channel history,
      // but its own wake metadata is not the earlier channel request.
      legacyMessageId = null;
    }
    if (!origin.parentContextId) return legacyMessageId;
    if (seen.has(origin.id)) throw forbidden("Chat source provenance could not be verified");
    seen.add(origin.id);
    const parent: Row<"parent"> | undefined = yield* read("parent", { contextId: origin.parentContextId, companyId: run.companyId });
    if (!parent) throw forbidden("Chat requester provenance changed");
    if (parent.responsibleUserId !== run.responsibleUserId) {
      if (acceptedMessageSeen) return null;
      throw forbidden("Chat requester provenance changed");
    }
    const sourceRun = yield* read("sourceRun", { runId: parent.runId, companyId: run.companyId, agentId: run.agentId });
    if (!sourceRun || !boundRunIssueId(run) || sourceRun.issueId !== boundRunIssueId(run)) {
      throw forbidden("Chat tools cannot be inherited by another task");
    }
    if (options.allowLegacyWakeComment && sourceRun.responsibleUserId === run.responsibleUserId &&
        typeof sourceRun.wakeCommentId === "string") legacyMessageId ??= sourceRun.wakeCommentId;
    origin = parent;
  }
}

export async function chatRunSourceMessageId(db: Db, run: Run, options: Options & { context?: Context | null } = {}): Promise<string | null> {
  const walk = sourceMessageWalk(run, options);
  let step = walk.next();
  while (!step.done) {
    const [row] = await (provenanceReads[step.value.kind] as ReadOf)(db, step.value.values);
    step = walk.next(row);
  }
  return step.value;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RecursiveOriginOutcome =
  | "found"
  | "found_legacy"
  | "none"
  | "provenance_changed"
  | "wrong_task"
  | "cycle"
  | "inherited_foreign"
  | "inherit_wrong_task";

type RecursiveOriginRow = {
  ordinal: number | string;
  outcome: RecursiveOriginOutcome;
  messageId: string | null;
};

const FORBIDDEN_REASON_MESSAGE: Record<
  "provenance_changed" | "wrong_task" | "cycle" | "inherit_wrong_task",
  string
> = {
  provenance_changed: "Chat requester provenance changed",
  wrong_task: "Chat request belongs to another task",
  cycle: "Chat source provenance could not be verified",
  inherit_wrong_task: "Chat tools cannot be inherited by another task",
};

/** The result of `chatRunSourceMessageId` for one run of a batch: the message
 * that the single check returns, or the 403 that it throws. */
export type ChatRunSourceMessage = { messageId: string | null } | { forbidden: HttpError };

/** `chatRunSourceMessageId` for many runs in a single recursive SQL statement,
 * regardless of requester lineage depth or run count. Each run gets the exact
 * decision and 403 error message of a separate `chatRunSourceMessageId` call,
 * while avoiding `heartbeat_runs.context_snapshot` TOAST reads unless
 * `allowLegacyWakeComment` needs a fallback wake comment or a parent run lacks
 * `native_issue_id` and `issue_id`. A database error rejects the whole batch. */
export async function chatRunSourceMessageIds(db: Db, runs: Run[], options: Options = {}): Promise<ChatRunSourceMessage[]> {
  if (runs.length === 0) return [];
  const allowLegacy = Boolean(options.allowLegacyWakeComment);
  const provider = options.provider ?? null;
  const results = new Array<ChatRunSourceMessage>(runs.length);
  const activeEntries: Array<{
    index: number;
    run: Run;
    boundIssueId: string | null;
    boardIssueId: string;
    initialLegacyMessageId: string | null;
  }> = [];

  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]!;
    const initialLegacyMessageId = allowLegacy && typeof run.contextSnapshot?.wakeCommentId === "string"
      ? run.contextSnapshot.wakeCommentId
      : null;
    if (!run.activeIdentityContextId) {
      results[index] = { messageId: initialLegacyMessageId };
      continue;
    }
    const boundIssueId = boundRunIssueId(run);
    const boardIssueId = boundIssueId && UUID_RE.test(boundIssueId) ? boundIssueId : NO_TASK;
    activeEntries.push({ index, run, boundIssueId, boardIssueId, initialLegacyMessageId });
  }
  if (activeEntries.length === 0) return results;

  const runIds = activeEntries.map(({ run }) => run.id);
  const companyIds = activeEntries.map(({ run }) => run.companyId);
  const agentIds = activeEntries.map(({ run }) => run.agentId);
  const boundIssueIds = activeEntries.map(({ boundIssueId }) => boundIssueId);
  const boardIssueIds = activeEntries.map(({ boardIssueId }) => boardIssueId);
  const contextIds = activeEntries.map(({ run }) => run.activeIdentityContextId!);
  const responsibleUserIds = activeEntries.map(({ run }) => run.responsibleUserId ?? null);
  const legacyMessageIds = activeEntries.map(({ initialLegacyMessageId }) => initialLegacyMessageId);

  const providerChecksSql = provider
    ? sql`
      left join lateral (
        select
          cc.issue_id,
          ce.provider
        from ${chatMessageLinks} cml
        inner join ${chatConversations} cc
          on cc.id = cml.conversation_id
          and cc.company_id = w.company_id
        inner join ${chatEndpoints} ce
          on ce.id = cc.endpoint_id
          and ce.company_id = w.company_id
        where w.message_id is not null
          and cml.company_id = w.company_id
          and cml.comment_id = w.message_id
          and cml.direction = 'inbound'
        limit 1
      ) link on true
      left join lateral (
        select
          ic.author_user_id,
          true as found
        from ${issueComments} ic
        where w.message_id is not null
          and link.provider is null
          and ic.id = w.message_id
          and ic.company_id = w.company_id
          and ic.issue_id = w.board_issue_id
          and (ic.author_type = 'user' or (ic.author_type is null and ic.author_agent_id is null))
          and ic.deleted_at is null
        limit 1
      ) board_msg on true
      cross join lateral (
        select
          (w.accepted_message_seen or w.message_id is not null) as next_accepted_message_seen,
          case when w.message_id is not null then null else w.legacy_message_id end as cleared_legacy_message_id,
          case
            when w.message_id is not null and link.provider is not null then
              case
                when w.bound_issue_id is null or link.issue_id::text is distinct from w.bound_issue_id then 'wrong_task'
                when link.provider <> ${provider} then 'none'
                else 'found'
              end
            when w.message_id is not null and (
              w.responsible_user_id is null
              or w.responsible_user_id = ''
              or board_msg.found is null
              or board_msg.author_user_id is distinct from w.responsible_user_id
            ) then 'provenance_changed'
            when w.parent_context_id is null then 'found_legacy'
            when w.ctx_id = any(w.visited) then 'cycle'
            else null
          end as pre_outcome
      ) step
    `
    : sql`
      cross join lateral (
        select
          (w.accepted_message_seen or w.message_id is not null) as next_accepted_message_seen,
          w.legacy_message_id as cleared_legacy_message_id,
          case
            when w.message_id is not null then 'found'
            when w.parent_context_id is null then 'found_legacy'
            when w.ctx_id = any(w.visited) then 'cycle'
            else null
          end as pre_outcome
      ) step
    `;

  const legacyWakeCommentSql = allowLegacy
    ? sql`case
        when step.cleared_legacy_message_id is null
          and ${heartbeatRuns.responsibleUserId} is not distinct from w.responsible_user_id
          and jsonb_typeof(${heartbeatRuns.contextSnapshot}->'wakeCommentId') = 'string'
        then ${heartbeatRuns.contextSnapshot}->>'wakeCommentId'
        else null
      end`
    : sql`null::text`;

  const rows = await db.execute(sql`
    with recursive walk as (
      select
        req.ordinal,
        req.company_id,
        req.agent_id,
        req.bound_issue_id,
        req.board_issue_id,
        req.responsible_user_id,
        active_ctx.id as ctx_id,
        active_ctx.message_id,
        active_ctx.parent_context_id,
        false as accepted_message_seen,
        req.legacy_message_id,
        array[]::uuid[] as visited,
        true as is_active,
        (active_ctx.id is null or active_ctx.responsible_user_id is distinct from req.responsible_user_id) as done,
        case
          when active_ctx.id is null or active_ctx.responsible_user_id is distinct from req.responsible_user_id
            then 'provenance_changed'
          else null
        end as outcome,
        null::text as result_message_id
      from unnest(
        ${sql.param(runIds)}::uuid[],
        ${sql.param(companyIds)}::uuid[],
        ${sql.param(agentIds)}::uuid[],
        ${sql.param(boundIssueIds)}::text[],
        ${sql.param(boardIssueIds)}::uuid[],
        ${sql.param(contextIds)}::uuid[],
        ${sql.param(responsibleUserIds)}::text[],
        ${sql.param(legacyMessageIds)}::text[]
      ) with ordinality as req(
        run_id, company_id, agent_id, bound_issue_id, board_issue_id, context_id, responsible_user_id, legacy_message_id, ordinal
      )
      left join lateral (
        select
          ric.id,
          ric.responsible_user_id,
          ric.message_id,
          ric.parent_context_id
        from ${runIdentityContexts} ric
        where ric.id = req.context_id
          and ric.run_id = req.run_id
          and ric.company_id = req.company_id
          and ric.status = 'accepted'
        limit 1
      ) active_ctx on true

      union all

      select
        w.ordinal,
        w.company_id,
        w.agent_id,
        w.bound_issue_id,
        w.board_issue_id,
        w.responsible_user_id,
        parent_ctx.id as ctx_id,
        parent_ctx.message_id,
        parent_ctx.parent_context_id,
        step.next_accepted_message_seen as accepted_message_seen,
        coalesce(step.cleared_legacy_message_id, source_run.legacy_wake_comment_id) as legacy_message_id,
        array_append(w.visited, w.ctx_id) as visited,
        false as is_active,
        (
          step.pre_outcome is not null
          or parent_ctx.id is null
          or parent_ctx.responsible_user_id is distinct from w.responsible_user_id
          or source_run.found is null
          or w.bound_issue_id is null
          or source_run.bound_issue_id is distinct from w.bound_issue_id
        ) as done,
        case
          when step.pre_outcome in ('wrong_task', 'provenance_changed') and not w.is_active then 'inherited_foreign'
          when step.pre_outcome is not null then step.pre_outcome
          when parent_ctx.id is null then 'provenance_changed'
          when parent_ctx.responsible_user_id is distinct from w.responsible_user_id then
            case when step.next_accepted_message_seen then 'none' else 'provenance_changed' end
          when source_run.found is null or w.bound_issue_id is null or source_run.bound_issue_id is distinct from w.bound_issue_id
            then 'inherit_wrong_task'
          else null
        end as outcome,
        case
          when step.pre_outcome = 'found' then w.message_id::text
          when step.pre_outcome = 'found_legacy' then step.cleared_legacy_message_id
          when step.pre_outcome in ('wrong_task', 'provenance_changed') and not w.is_active then w.legacy_message_id
          else null
        end as result_message_id
      from walk w
      ${providerChecksSql}
      left join lateral (
        select
          p.id,
          p.run_id,
          p.responsible_user_id,
          p.message_id,
          p.parent_context_id
        from ${runIdentityContexts} p
        where step.pre_outcome is null
          and p.id = w.parent_context_id
          and p.company_id = w.company_id
          and p.status = 'accepted'
        limit 1
      ) parent_ctx on true
      left join lateral (
        select
          ${boundRunIssueIdSql()} as bound_issue_id,
          ${legacyWakeCommentSql} as legacy_wake_comment_id,
          true as found
        from ${heartbeatRuns}
        where step.pre_outcome is null
          and parent_ctx.id is not null
          and parent_ctx.responsible_user_id is not distinct from w.responsible_user_id
          and ${heartbeatRuns.id} = parent_ctx.run_id
          and ${heartbeatRuns.companyId} = w.company_id
          and ${heartbeatRuns.agentId} = w.agent_id
        limit 1
      ) source_run on true
      where not w.done
    )
    select ordinal, outcome, result_message_id as "messageId"
    from walk
    where done
  `) as unknown as RecursiveOriginRow[];

  for (const row of rows) {
    const entry = activeEntries[Number(row.ordinal) - 1];
    if (!entry) continue;
    if (row.outcome === "found" || row.outcome === "found_legacy" || row.outcome === "inherited_foreign") {
      results[entry.index] = { messageId: row.messageId ?? null };
    } else if (row.outcome === "none") {
      results[entry.index] = { messageId: null };
    } else {
      results[entry.index] = { forbidden: forbidden(FORBIDDEN_REASON_MESSAGE[row.outcome]) };
    }
  }
  return results;
}

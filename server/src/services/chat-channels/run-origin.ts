import { sql, type SQL } from "drizzle-orm";
import { chatConversations, chatEndpoints, chatMessageLinks, heartbeatRuns, issueComments, runIdentityContexts, type Db } from "@paperclipai/db";
import type { ChatProvider } from "@paperclipai/shared";
import { forbidden, HttpError } from "../../errors.js";
import { boundRunIssueId, boundRunIssueIdSql } from "../run-task-binding.js";

type Run = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "responsibleUserId" | "activeIdentityContextId" | "nativeIssueId" | "issueId" | "contextSnapshot">;
type Context = typeof runIdentityContexts.$inferSelect;
type Options = { allowLegacyWakeComment?: boolean; provider?: ChatProvider };

const NO_TASK = "00000000-0000-0000-0000-000000000000";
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

export type ChatRunSourceMessage = { messageId: string | null } | { forbidden: HttpError };

function buildRecursiveWalkTail(provider: ChatProvider | null, allowLegacy: boolean): SQL {
  const providerChecksSql = provider
    ? sql`
      left join lateral (
        select
          cc.issue_id,
          ce.provider
        from (
          select cml.conversation_id
          from ${chatMessageLinks} cml
          where w.message_id is not null
            and cml.company_id = w.company_id
            and cml.comment_id is not null
            and cml.comment_id = w.message_id
            and cml.direction = 'inbound'
          offset 0
        ) cml_match
        cross join lateral (
          select c.issue_id, c.endpoint_id
          from ${chatConversations} c
          where c.company_id = w.company_id
            and c.id = cml_match.conversation_id
          limit 1
          offset 0
        ) cc
        cross join lateral (
          select e.provider
          from ${chatEndpoints} e
          where e.company_id = w.company_id
            and e.id = cc.endpoint_id
          limit 1
          offset 0
        ) ce
        limit 1
        offset 0
      ) link on true
      left join lateral (
        select
          ic_row.author_user_id,
          true as found
        from (
          select
            ic.issue_id,
            ic.author_user_id,
            ic.author_type,
            ic.author_agent_id,
            ic.deleted_at
          from ${issueComments} ic
          where w.message_id is not null
            and link.provider is null
            and ic.company_id = w.company_id
            and ic.id = w.message_id
          limit 1
          offset 0
        ) ic_row
        where ic_row.issue_id = w.board_issue_id
          and (ic_row.author_type = 'user' or (ic_row.author_type is null and ic_row.author_agent_id is null))
          and ic_row.deleted_at is null
        limit 1
        offset 0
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

  return sql`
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
          p_row.id,
          p_row.run_id,
          p_row.responsible_user_id,
          p_row.message_id,
          p_row.parent_context_id
        from (
          select
            p.id,
            p.company_id,
            p.status,
            p.run_id,
            p.responsible_user_id,
            p.message_id,
            p.parent_context_id
          from ${runIdentityContexts} p
          where step.pre_outcome is null
            and w.parent_context_id is not null
            and p.id = w.parent_context_id
          limit 1
          offset 0
        ) p_row
        where p_row.company_id = w.company_id
          and p_row.status = 'accepted'
        limit 1
        offset 0
      ) parent_ctx on true
      left join lateral (
        select
          r_row.bound_issue_id,
          r_row.legacy_wake_comment_id,
          true as found
        from (
          select
            ${heartbeatRuns.companyId} as company_id,
            ${heartbeatRuns.agentId} as agent_id,
            ${boundRunIssueIdSql()} as bound_issue_id,
            ${legacyWakeCommentSql} as legacy_wake_comment_id
          from ${heartbeatRuns}
          where step.pre_outcome is null
            and parent_ctx.id is not null
            and parent_ctx.responsible_user_id is not distinct from w.responsible_user_id
            and ${heartbeatRuns.id} = parent_ctx.run_id
          limit 1
          offset 0
        ) r_row
        where r_row.company_id = w.company_id
          and r_row.agent_id = w.agent_id
        limit 1
        offset 0
      ) source_run on true
      where not w.done
  `;
}

function decodeRecursiveOriginRow(row: RecursiveOriginRow): ChatRunSourceMessage {
  if (row.outcome === "found" || row.outcome === "found_legacy" || row.outcome === "inherited_foreign") {
    return { messageId: row.messageId ?? null };
  }
  if (row.outcome === "none") {
    return { messageId: null };
  }
  return { forbidden: forbidden(FORBIDDEN_REASON_MESSAGE[row.outcome]) };
}

export async function chatRunSourceMessageId(
  db: Db,
  run: Run,
  options: Options & { context?: Context | null } = {},
): Promise<string | null> {
  const allowLegacy = Boolean(options.allowLegacyWakeComment);
  const initialLegacyMessageId = allowLegacy && typeof run.contextSnapshot?.wakeCommentId === "string"
    ? run.contextSnapshot.wakeCommentId
    : null;
  if (!run.activeIdentityContextId) {
    return initialLegacyMessageId;
  }
  if (options.context != null) {
    const active = options.context;
    if (
      active.id !== run.activeIdentityContextId ||
      active.runId !== run.id ||
      active.companyId !== run.companyId ||
      active.status !== "accepted" ||
      active.responsibleUserId !== run.responsibleUserId
    ) {
      throw forbidden("Chat requester provenance changed");
    }
    if (active.messageId && !options.provider) {
      return active.messageId;
    }
    if (!active.messageId && !active.parentContextId) {
      return initialLegacyMessageId;
    }
    const boundIssueId = boundRunIssueId(run);
    const boardIssueId = boundIssueId && UUID_RE.test(boundIssueId) ? boundIssueId : NO_TASK;
    const provider = options.provider ?? null;
    const rows = await db.execute(sql`
      with recursive walk as (
        select
          1::bigint as ordinal,
          ${sql.param(run.companyId)}::uuid as company_id,
          ${sql.param(run.agentId)}::uuid as agent_id,
          ${sql.param(boundIssueId)}::text as bound_issue_id,
          ${sql.param(boardIssueId)}::uuid as board_issue_id,
          ${sql.param(run.responsibleUserId ?? null)}::text as responsible_user_id,
          ${sql.param(active.id)}::uuid as ctx_id,
          ${sql.param(active.messageId ?? null)}::uuid as message_id,
          ${sql.param(active.parentContextId ?? null)}::uuid as parent_context_id,
          false as accepted_message_seen,
          ${sql.param(initialLegacyMessageId)}::text as legacy_message_id,
          array[]::uuid[] as visited,
          true as is_active,
          false as done,
          null::text as outcome,
          null::text as result_message_id

        union all

        ${buildRecursiveWalkTail(provider, allowLegacy)}
      )
      select ordinal, outcome, result_message_id as "messageId"
      from walk
      where done
    `) as unknown as RecursiveOriginRow[];
    const row = rows[0];
    if (!row) {
      throw forbidden("Chat requester provenance changed");
    }
    const decoded = decodeRecursiveOriginRow(row);
    if ("forbidden" in decoded) throw decoded.forbidden;
    return decoded.messageId;
  }
  const [result] = await chatRunSourceMessageIds(db, [run], options);
  if (!result) {
    throw forbidden("Chat requester provenance changed");
  }
  if ("forbidden" in result) throw result.forbidden;
  return result.messageId;
}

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
          ric_row.id,
          ric_row.responsible_user_id,
          ric_row.message_id,
          ric_row.parent_context_id
        from (
          select
            ric.id,
            ric.run_id,
            ric.company_id,
            ric.status,
            ric.responsible_user_id,
            ric.message_id,
            ric.parent_context_id
          from ${runIdentityContexts} ric
          where ric.id = req.context_id
          limit 1
          offset 0
        ) ric_row
        where ric_row.run_id = req.run_id
          and ric_row.company_id = req.company_id
          and ric_row.status = 'accepted'
        limit 1
        offset 0
      ) active_ctx on true

      union all

      ${buildRecursiveWalkTail(provider, allowLegacy)}
    )
    select ordinal, outcome, result_message_id as "messageId"
    from walk
    where done
  `) as unknown as RecursiveOriginRow[];

  for (const row of rows) {
    const entry = activeEntries[Number(row.ordinal) - 1];
    if (!entry) continue;
    results[entry.index] = decodeRecursiveOriginRow(row);
  }
  return results;
}

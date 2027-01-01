import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { ChatTaskOutcome } from "@paperclipai/shared";
import { uuidArrayParam } from "../database-id-filter.js";

type Connection = Pick<Db, "execute">;
const MINUTE = 60_000;

export const CHAT_UPDATE_TIMING = {
  quietMs: MINUTE,
  combineMs: 10 * MINUTE,
  awayMs: 30 * MINUTE,
  checkInMs: 30 * MINUTE,
} as const;

const NEEDS_PERSON: ReadonlySet<ChatTaskOutcome> = new Set(["blocked", "in_review", "stopped"]);

export interface ChatPace {
  lastMessage: { id: string; at: Date; repliedAt: Date | null } | null;
  lastActiveAt: Date | null;
  otherRunning: { askedIn: string | null }[];
}

export interface ChatNews {
  outcome: ChatTaskOutcome;
  since: Date;
  askedIn: string | null;
  heldFor: string | null;
}

export type ChatUpdateTiming =
  | { speak: true }
  | { speak: false; heldFor: "conversation" | "other_work" | "away"; until: Date };

export function isAway(lastActiveAt: Date | null, lastMessageAt: Date | null, now: Date) {
  if (!lastActiveAt) return false;
  return now.getTime() - Math.max(lastActiveAt.getTime(), lastMessageAt?.getTime() ?? 0) >= CHAT_UPDATE_TIMING.awayMs;
}

export function chatUpdateTiming(news: readonly ChatNews[], pace: ChatPace, now: Date): ChatUpdateTiming {
  const message = pace.lastMessage;
  const busy = pace.otherRunning.length > 0;
  if (isAway(pace.lastActiveAt, message?.at ?? null, now)) {
    return busy ? { speak: false, heldFor: "away", until: new Date(now.getTime() + CHAT_UPDATE_TIMING.combineMs) } : { speak: true };
  }
  const returned = news.some(item => item.heldFor === "away");
  const deadline = Math.min(...news.map(item => item.since.getTime())) + CHAT_UPDATE_TIMING.combineMs;
  if (now.getTime() >= deadline) return { speak: true };
  const answersLastMessage = message !== null && news.some(item => item.askedIn === message.id)
    && !pace.otherRunning.some(task => task.askedIn === message.id);
  if (answersLastMessage) return { speak: true };
  if (message) {
    const quietAt = Math.max(message.at.getTime(), message.repliedAt?.getTime() ?? 0) + CHAT_UPDATE_TIMING.quietMs;
    if (now.getTime() < quietAt) return { speak: false, heldFor: returned ? "away" : "conversation", until: new Date(Math.min(quietAt, deadline)) };
  }
  if (!busy || returned || news.some(item => NEEDS_PERSON.has(item.outcome))) return { speak: true };
  return { speak: false, heldFor: "other_work", until: new Date(deadline) };
}

export function nextCheckInAt(lastWordAt: Date, lastMessageAt: Date | null) {
  const silence = Math.max(CHAT_UPDATE_TIMING.checkInMs, lastMessageAt ? lastWordAt.getTime() - lastMessageAt.getTime() : 0);
  return new Date(lastWordAt.getTime() + silence);
}

export function workRunsCondition(task: { id: SQLWrapper; companyId: SQLWrapper }): SQL {
  return sql`exists (select 1 from heartbeat_runs run where run.company_id = ${task.companyId} and run.status in ('queued', 'running')
    and (run.issue_id = ${task.id} or run.issue_id in (select subtask.id from issues subtask
      where subtask.company_id = ${task.companyId} and subtask.parent_id = ${task.id} and subtask.hidden_at is null)))`;
}
const TASK_RUNS = workRunsCondition({ id: sql`task.id`, companyId: sql`task.company_id` });

export async function loadRunningTaskIds(db: Connection, companyId: string, taskIds: readonly string[]) {
  if (!taskIds.length) return new Set<string>();
  const rows = Array.from(await db.execute(sql`select task.id from issues task where task.company_id = ${companyId}
    and task.id = any(${uuidArrayParam(taskIds)}) and ${TASK_RUNS}`) as unknown as Iterable<{ id: string }>);
  return new Set(rows.map(row => row.id));
}

const wakeWaitsCondition = (task: { id: SQL; companyId: SQL }) => sql`exists (select 1 from agent_wakeup_requests wake
  where wake.company_id = ${task.companyId} and wake.status in ('queued', 'deferred_issue_execution') and wake.payload ->> 'issueId' = ${task.id}::text)`;
const TASK_WAITS_FOR_RUN = wakeWaitsCondition({ id: sql`task.id`, companyId: sql`task.company_id` });

export async function loadTaskIdsWithWaitingWake(db: Connection, companyId: string, taskIds: readonly string[]) {
  if (!taskIds.length) return new Set<string>();
  const rows = Array.from(await db.execute(sql`select task.id from issues task where task.company_id = ${companyId}
    and task.id = any(${uuidArrayParam(taskIds)}) and ${TASK_WAITS_FOR_RUN}`) as unknown as Iterable<{ id: string }>);
  return new Set(rows.map(row => row.id));
}

export async function isHandedOffRun(db: Connection, runId: string) {
  const [row] = Array.from(await db.execute(sql`
    select exists (select 1 from heartbeat_runs run
      join issues task on task.id = run.issue_id and task.company_id = run.company_id
      join chat_task_handoffs handoff on handoff.task_id = any(array[task.id, task.parent_id]) and handoff.company_id = run.company_id
      where run.id = ${runId}) as handed_off
  `) as unknown as Iterable<{ handed_off: boolean }>);
  return row?.handed_off ?? false;
}

const dateOrNull = (value: string | Date | null) => value === null ? null : new Date(value);

export async function loadChatPace(db: Connection, chat: { id: string; companyId: string; conversationUserId: string | null },
  reportedTaskIds: readonly string[]): Promise<ChatPace> {
  const [row] = Array.from(await db.execute(sql`
    select message.id as message_id, message.created_at as message_at,
      (select min(reply.created_at) from issue_comments reply
        where reply.company_id = ${chat.companyId} and reply.issue_id = ${chat.id} and reply.author_agent_id is not null
          and reply.deleted_at is null and reply.created_at > message.created_at) as replied_at,
      (select presence.last_active_at from user_presence presence
        where presence.company_id = ${chat.companyId} and presence.user_id = ${chat.conversationUserId}::text) as last_active_at,
      (select json_agg(json_build_object('askedIn', coalesce(handoff.latest_source_comment_id, handoff.source_comment_id)))
        from chat_task_handoffs handoff join issues task on task.id = handoff.task_id and task.company_id = handoff.company_id
        where handoff.company_id = ${chat.companyId} and handoff.conversation_id = ${chat.id}
          and task.status not in ('done', 'cancelled') and task.hidden_at is null
          and task.id <> all(${uuidArrayParam(reportedTaskIds)})
          and (${TASK_RUNS} or (handoff.latest_source_comment_id = message.id and ${TASK_WAITS_FOR_RUN}))) as other_running
    from (select 1) one
    left join lateral (select comment.id, comment.created_at from issue_comments comment
      where comment.company_id = ${chat.companyId} and comment.issue_id = ${chat.id}
        and comment.author_user_id is not null and comment.author_agent_id is null and comment.deleted_at is null
      order by comment.created_at desc limit 1) message on true
  `) as unknown as Iterable<{ message_id: string | null; message_at: string | Date; replied_at: string | Date | null;
    last_active_at: string | Date | null; other_running: { askedIn: string | null }[] | null }>);
  return {
    lastMessage: row?.message_id ? { id: row.message_id, at: new Date(row.message_at), repliedAt: dateOrNull(row.replied_at) } : null,
    lastActiveAt: dateOrNull(row?.last_active_at ?? null),
    otherRunning: row?.other_running ?? [],
  };
}

export async function findCheckIns(db: Connection, now: Date) {
  const fresh = new Date(now.getTime() - CHAT_UPDATE_TIMING.checkInMs).toISOString();
  const chats = Array.from(await db.execute(sql`
    select chat.id, live.started_at, last_word.at as last_word_at, message.at as message_at, presence.last_active_at,
      exists (select 1 from chat_task_handoffs handoff join chat_completion_deliveries delivery on delivery.task_id = handoff.task_id
        where handoff.company_id = chat.company_id and handoff.conversation_id = chat.id
          and delivery.status in ('pending', 'queued')) as has_news
    from (select work.company_id, work.conversation_id, min(work.started_at) as started_at from (
      select handoff.company_id, handoff.conversation_id, (select min(first.created_at) from heartbeat_runs first
          where first.company_id = run.company_id and first.issue_id in (handoff.task_id, run.issue_id)) as started_at
        from heartbeat_runs run
        join issues task on task.id = run.issue_id and task.company_id = run.company_id
        join chat_task_handoffs handoff on handoff.task_id = any(array[task.id, task.parent_id]) and handoff.company_id = run.company_id
        where run.status in ('queued', 'running')
      union all select handoff.company_id, handoff.conversation_id, null from chat_task_handoffs handoff
        where handoff.created_at > ${fresh}::timestamptz) work group by work.company_id, work.conversation_id) live
    join issues chat on chat.id = live.conversation_id and chat.company_id = live.company_id and chat.conversation_user_id is not null
    left join chat_update_preferences preference on preference.conversation_id = chat.id
    left join user_presence presence on presence.company_id = chat.company_id and presence.user_id = chat.conversation_user_id
    left join lateral (select max(comment.created_at) as at from issue_comments comment
      where comment.company_id = chat.company_id and comment.issue_id = chat.id and comment.author_user_id is not null
        and comment.author_agent_id is null and comment.deleted_at is null) message on true
    cross join lateral (select greatest(
      (select max(comment.created_at) from issue_comments comment where comment.company_id = chat.company_id
        and comment.issue_id = chat.id and comment.deleted_at is null),
      (select max(handoff.created_at) from chat_task_handoffs handoff where handoff.company_id = chat.company_id
        and handoff.conversation_id = chat.id)) as at) last_word
    where coalesce(preference.level, 'results') <> 'needs_me'
  `) as unknown as Iterable<{ id: string; started_at: string | Date | null; last_word_at: string | Date; message_at: string | Date | null;
    last_active_at: string | Date | null; has_news: boolean }>);
  const due: string[] = [];
  let nextAt: number | null = null;
  for (const chat of chats) {
    const messageAt = dateOrNull(chat.message_at);
    if (chat.has_news || isAway(dateOrNull(chat.last_active_at), messageAt, now)) continue;
    const startedAt = dateOrNull(chat.started_at);
    const at = Math.max(nextCheckInAt(new Date(chat.last_word_at), messageAt).getTime(),
      startedAt ? startedAt.getTime() + CHAT_UPDATE_TIMING.checkInMs : 0);
    if (at <= now.getTime()) due.push(chat.id);
    else nextAt = Math.min(nextAt ?? at, at);
  }
  if (!due.length) return { tasks: [], unchangedTaskIds: [], nextAt };
  const tasks = Array.from(await db.execute(sql`
    select progress.*, not exists (select 1 from chat_completion_deliveries delivery where delivery.task_id = progress.task_id
        and delivery.status_version = progress.status_version
        and (delivery.outcome <> 'still_running' or delivery.event_key = progress.event_key)) as changed
    from (
      select task.company_id, task.id as task_id, task.status_version, 'progress:' || coalesce(extract(epoch from greatest(
        (select max(comment.created_at) from issue_comments comment where comment.company_id = task.company_id and comment.issue_id = task.id),
        (select max(document.updated_at) from issue_documents document where document.company_id = task.company_id and document.issue_id = task.id),
        (select max(greatest(subtask.created_at, subtask.completed_at)) from issues subtask
          where subtask.company_id = task.company_id and subtask.parent_id = task.id)))::text, 'none') as event_key
      from chat_task_handoffs handoff join issues task on task.id = handoff.task_id and task.company_id = handoff.company_id
      where handoff.conversation_id = any(${uuidArrayParam(due)}) and task.status not in ('done', 'cancelled') and task.hidden_at is null
        and ${TASK_RUNS}) progress
  `) as unknown as Iterable<{ company_id: string; task_id: string; status_version: number; event_key: string; changed: boolean }>);
  return { tasks: tasks.filter(task => task.changed).map(task => ({ companyId: task.company_id, taskId: task.task_id, statusVersion: Number(task.status_version),
    eventKey: task.event_key })), unchangedTaskIds: tasks.filter(task => !task.changed).map(task => task.task_id), nextAt };
}

import { notifyDeliveryWork, DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { notifyNativeResponsePresentation } from "./native-response-presentation-notifications.js";
import { readNativeResponsePresentationCandidates } from "./native-runtime/native-response-presentation-query.js";
import { alias } from "drizzle-orm/pg-core";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, min, ne, notExists, notInArray, or, sql, type SQL } from "drizzle-orm";
import { agents, agentWakeupRequests, chatCompletionDeliveries as deliveries, chatTaskFollows, chatTaskHandoffs as handoffs,
  chatUpdatePreferences, companies, heartbeatRunEvents, heartbeatRuns, issueComments, issueDocuments, issueRecoveryActions, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { chatUpdateIsDue, DEFAULT_CHAT_UPDATE_LEVEL, extractIssueReferenceMatches, isUuidLike, type ChatTaskOutcome, type TaskGroupFacts } from "@paperclipai/shared";
import { appendHeartbeatRunEventBatch } from "./heartbeat-run-events.js";
import { inUuidArray } from "../database-id-filter.js";
import { conflict, forbidden, notFound } from "../errors.js";
import { issueReadSqlCondition } from "./authorization.js";
import { handoffSourceMessage } from "./comment-replies.js";
import { loadTaskGroupFacts } from "./task-groups.js";
import { chatUpdateTiming, findCheckIns, isHandedOffRun, loadChatPace, loadRunningTaskIds, loadTaskIdsWithWaitingWake, workRunsCondition } from "./chat-update-timing.js";
import {
  isPersonOwnedFailureCode,
  NON_RETRYABLE_PREFLIGHT_FAILURE_CODES,
  PERMANENT_FAILURE_CODES,
} from "./continuation-cause.js";
import { releaseSavedNews } from "./user-presence.js";

export const CHAT_COMPLETION_WAKE_REASON = "chat_task_completed";
/** Run event: the conversation agent read its handed-off task after it was done. */
export const COMPLETED_HANDOFF_READ_EVENT = "chat_handoff.completed_read";
const MAX_ATTEMPTS = 5;
const LEASE_MS = 60_000;
const TURN_NEWS_LIMIT = 20;
const TURN_SCAN_LIMIT = 200;
const SETTLE_MS = 4_000;
const STOPPED_PAGE_SIZE = 50;
const OPEN_SUBTASK_LIMIT = 50;
type Issue = typeof issues.$inferSelect;
type Run = typeof heartbeatRuns.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Connection = Db | Tx;
const pending = ["pending", "queued"] as const;
const activeRuns = ["queued", "scheduled_retry", "running"];
function ids(run: Run): string[] {
  const value = run.contextSnapshot?.chatCompletionDeliveryIds;
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

const PERMANENT_FAILURE_CODE_SET: ReadonlySet<string> = new Set(PERMANENT_FAILURE_CODES);

/**
 * Person-owned, permanent, preflight, and workspace-validation failures cannot
 * succeed on an automatic outbox retry until the underlying blocker is fixed.
 * Exhausting immediately prevents repeated failed turns and duplicate notices.
 */
function isNonRetryableChatCompletionRunFailure(
  run: Pick<Run, "status" | "errorCode"> | null | undefined,
): boolean {
  if (!run || run.status !== "failed" || !run.errorCode) return false;
  return isPersonOwnedFailureCode(run.errorCode)
    || PERMANENT_FAILURE_CODE_SET.has(run.errorCode)
    || NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has(run.errorCode)
    || run.errorCode === "workspace_validation_failed";
}

/**
 * Returns true when the chat completion outbox still owns a pending retry for
 * this failed run (either it has not processed the failure yet and still has
 * attempts remaining, or it already re-queued/dispatched a successor run).
 */
export async function hasPendingChatCompletionOutboxRetry(
  db: Db,
  run: Pick<Run, "id" | "companyId" | "contextSnapshot"> & Partial<Pick<Run, "status" | "errorCode">>,
): Promise<boolean> {
  const deliveryIds = ids(run as Run);
  if (deliveryIds.length === 0) return false;
  const rows = await db
    .select({
      status: deliveries.status,
      attempts: deliveries.attempts,
      targetRunId: deliveries.targetRunId,
    })
    .from(deliveries)
    .where(and(
      eq(deliveries.companyId, run.companyId),
      inUuidArray(deliveries.id, deliveryIds),
    ));
  const canRetryThisRun = !(run.status && isNonRetryableChatCompletionRunFailure({
    status: run.status,
    errorCode: run.errorCode ?? null,
  }));
  return rows.some((row) =>
    (canRetryThisRun && row.status === "queued" && row.targetRunId === run.id && row.attempts + 1 < MAX_ATTEMPTS)
    || ((row.status === "pending" || row.status === "queued") && row.targetRunId !== run.id),
  );
}

export class ChatCompletionSupersededError extends Error {
  readonly code = "chat_completion_superseded";
  constructor() {
    super("chat_completion_superseded");
    this.name = "ChatCompletionSupersededError";
  }
}

/** Human-confirmed suggestions use the same durable audience as native create_task.
 * The source must be read/authorized by the caller; ownership and generation are
 * rechecked under the creation transaction so reset chats cannot receive new work. */
export async function lockAcceptedChatHandoffSource(tx: Connection, input: {
  companyId: string; conversationId: string; sessionGeneration: number;
  userId?: string | null; agentId?: string | null;
}) {
  const [source] = await tx.select().from(issues).where(and(eq(issues.id, input.conversationId),
    eq(issues.companyId, input.companyId))).for("update");
  if (!source?.conversationAgentId) throw notFound("Originating conversation not found");
  if (source.conversationSessionGeneration !== input.sessionGeneration) {
    throw conflict("The originating conversation was reset; request a new task suggestion");
  }
  if (input.userId ? source.conversationUserId !== input.userId : source.conversationAgentId !== input.agentId) {
    throw forbidden("Task handoff requires the originating conversation's participant");
  }
  return source;
}

export async function recordAcceptedChatHandoff(tx: Connection, task: Issue, source: Issue, sourceCommentId: string | null = null) {
  if (!source.conversationAgentId || source.companyId !== task.companyId || task.conversationAgentId) {
    throw forbidden("Task handoff requires an execution task in the originating conversation's company");
  }
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion);
  await tx.insert(handoffs).values({ taskId: task.id, companyId: task.companyId,
    conversationId: source.id, agentId: source.conversationAgentId,
    sessionGeneration: source.conversationSessionGeneration, sourceCommentId }).onConflictDoNothing();
}


async function turnConversation(tx: Connection, companyId: string, agentId: string, runId: string) {
  const [run] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId),
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
  const sourceId = run?.nativeIssueId ?? run?.contextSnapshot?.issueId;
  if (typeof sourceId !== "string") return null;
  const [source] = await tx.select().from(issues).where(and(eq(issues.id, sourceId), eq(issues.companyId, companyId)));
  if (!source?.conversationAgentId || source.conversationAgentId !== run.agentId ||
    source.conversationSessionGeneration !== run.contextSnapshot?.conversationSessionGeneration) return null;
  return { run, source };
}

export async function followTaskFromChat(tx: Connection, task: Pick<Issue, "id" | "companyId" | "conversationAgentId" | "title" | "description">,
  actor: { agentId: string | null | undefined; runId: string | null | undefined }) {
  if (!actor.agentId || !actor.runId || task.conversationAgentId) return false;
  const turn = await turnConversation(tx, task.companyId, actor.agentId, actor.runId);
  if (!turn) return false;
  const { run, source } = turn;
  const [handoff] = await tx.select().from(handoffs).where(eq(handoffs.taskId, task.id)).for("update");
  const answered = handoff?.conversationId === source.id ? handoff.latestSourceCommentId ?? handoff.sourceCommentId : null;
  const sourceCommentId = await handoffSourceMessage(tx, { companyId: source.companyId, issueId: source.id }, run, task, answered);
  const link = { taskId: task.id, companyId: task.companyId, conversationId: source.id, agentId: actor.agentId, sourceCommentId };
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion);
  const added = await tx.insert(handoffs).values({ ...link, sessionGeneration: source.conversationSessionGeneration, origin: "followed" })
    .onConflictDoNothing().returning({ taskId: handoffs.taskId });
  if (added.length) return true;
  const [owner] = handoff ? [handoff] : await tx.select().from(handoffs).where(eq(handoffs.taskId, task.id)).for("update");
  if (owner && owner.conversationId !== source.id) await moveHandoff(tx, owner, source, link);
  else if (owner && sourceCommentId) await tx.update(handoffs).set({ latestSourceCommentId: sourceCommentId }).where(eq(handoffs.taskId, task.id));
  return false;
}

async function moveHandoff(tx: Connection, owner: typeof handoffs.$inferSelect, source: Issue,
  link: { taskId: string; companyId: string; conversationId: string; agentId: string; sourceCommentId: string | null }) {
  const [earlier] = await tx.delete(chatTaskFollows)
    .where(and(eq(chatTaskFollows.taskId, link.taskId), eq(chatTaskFollows.conversationId, source.id))).returning();
  await tx.insert(chatTaskFollows).values({ taskId: owner.taskId, companyId: owner.companyId, conversationId: owner.conversationId,
    agentId: owner.agentId, origin: owner.origin, sourceCommentId: owner.sourceCommentId, createdAt: owner.createdAt }).onConflictDoNothing();
  await tx.update(handoffs).set({ conversationId: source.id, agentId: link.agentId, sessionGeneration: source.conversationSessionGeneration,
    origin: earlier?.origin ?? "followed", sourceCommentId: earlier?.sourceCommentId ?? link.sourceCommentId, latestSourceCommentId: link.sourceCommentId,
    createdAt: earlier?.createdAt ?? new Date() }).where(eq(handoffs.taskId, link.taskId));
}

export async function recordChatHandoff(tx: Connection, task: Issue, actorRunId: string | null | undefined) {
  if (!actorRunId || task.conversationAgentId || !task.createdByAgentId) return;
  const turn = await turnConversation(tx, task.companyId, task.createdByAgentId, actorRunId);
  if (!turn || turn.source.id === task.id) return;
  const { run, source } = turn;
  await recordAcceptedChatHandoff(tx, task, source,
    await handoffSourceMessage(tx, { companyId: source.companyId, issueId: source.id }, run, task));
}

const REPORTED_STATUSES: Partial<Record<string, ChatTaskOutcome>> = {
  done: "done", blocked: "blocked", in_review: "in_review", cancelled: "cancelled",
};

type ChatReader = { companyId: string; agentId: string; userId: string | null };

async function readableInChat(tx: Connection, { companyId, agentId, userId }: ChatReader) {
  return and(await issueReadSqlCondition(tx, { type: "agent", agentId, companyId }),
    userId ? await issueReadSqlCondition(tx, { type: "board", userId }) : sql`false`);
}

async function lockSubtaskReports(tx: Connection, parentId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:chat-subtask-reports:${parentId}`}, 0))`);
}

async function followLateSubtasks(tx: Connection, subtasks: SQL | undefined) {
  const parent = alias(issues, "finished_parent"), own = alias(handoffs, "own_handoff"), chat = alias(issues, "following_chat");
  const candidates = await tx.select({ taskId: issues.id, companyId: issues.companyId, conversationId: handoffs.conversationId, agentId: handoffs.agentId,
    sessionGeneration: handoffs.sessionGeneration, sourceCommentId: handoffs.sourceCommentId, userId: chat.conversationUserId }).from(issues)
    .innerJoin(parent, and(eq(parent.id, issues.parentId), eq(parent.companyId, issues.companyId), eq(parent.status, "done")))
    .innerJoin(handoffs, and(eq(handoffs.taskId, parent.id), eq(handoffs.companyId, parent.companyId)))
    .innerJoin(chat, and(eq(chat.id, handoffs.conversationId), eq(chat.companyId, handoffs.companyId)))
    .where(and(subtasks, isNull(issues.conversationAgentId), isNull(issues.hiddenAt),
      notExists(tx.select({ taskId: own.taskId }).from(own).where(eq(own.taskId, issues.id)))));
  if (!candidates.length) return;
  const readers = [...new Map(candidates.map(candidate => [`${candidate.companyId}:${candidate.agentId}:${candidate.userId}`, candidate])).values()];
  const readable = await tx.select({ id: issues.id }).from(issues).where(or(...await Promise.all(readers.map(async reader => and(
    eq(issues.companyId, reader.companyId), await readableInChat(tx, reader),
    inUuidArray(issues.id, candidates.filter(candidate => candidate.companyId === reader.companyId && candidate.agentId === reader.agentId
      && candidate.userId === reader.userId).map(candidate => candidate.taskId)))))));
  const readableIds = new Set(readable.map(task => task.id));
  const rows = candidates.filter(candidate => readableIds.has(candidate.taskId)).map(({ userId: _reader, ...link }) => ({ ...link, origin: "followed" as const }));
  if (rows.length) await tx.insert(handoffs).values(rows).onConflictDoNothing();
}

/** Must run on the same transaction as status projection (including native arbitration). */
export async function recordChatCompletion(tx: Connection, before: Issue, after: Issue, actor: {
  userId?: string | null; runId?: string | null;
} = {}): Promise<boolean> {
  if (before.status === after.status) return false;
  await tx.update(deliveries).set({ status: "superseded" }).where(and(eq(deliveries.taskId, after.id),
    eq(deliveries.companyId, after.companyId), inArray(deliveries.status, [...pending])));
  const outcome = REPORTED_STATUSES[after.status];
  if (!outcome) return false;
  const findHandoff = () => tx.select().from(handoffs).where(and(eq(handoffs.taskId, after.id), eq(handoffs.companyId, after.companyId))).then(rows => rows[0]);
  let handoff = await findHandoff();
  if (!handoff && after.parentId) {
    await lockSubtaskReports(tx, after.parentId);
    await followLateSubtasks(tx, and(eq(issues.id, after.id), eq(issues.companyId, after.companyId)));
    handoff = await findHandoff();
  }
  if (!handoff) return false;
  if (outcome === "done") await lockSubtaskReports(tx, after.id);
  if (outcome !== "done" && (actor.userId || await isConversationRun(tx, handoff, actor.runId))) return false;
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion);
  await tx.insert(deliveries).values({ companyId: after.companyId, taskId: after.id, statusVersion: after.statusVersion, outcome,
    ...(outcome === "done" ? {} : { nextAttemptAt: new Date(Date.now() + SETTLE_MS) }) }).onConflictDoNothing();
  return true;
}

export async function keepReportedBlock(tx: Connection, input: { companyId: string; taskId: string; reportedVersion: number; restoredVersion: number }) {
  if (input.reportedVersion === input.restoredVersion) return;
  const task = and(eq(deliveries.companyId, input.companyId), eq(deliveries.taskId, input.taskId));
  const [reported] = await tx.select({ id: deliveries.id }).from(deliveries).where(and(task, eq(deliveries.statusVersion, input.reportedVersion),
    inArray(deliveries.outcome, ["blocked", "stopped"]), eq(deliveries.status, "delivered")));
  if (!reported) return;
  await tx.delete(deliveries).where(and(task, eq(deliveries.statusVersion, input.restoredVersion), eq(deliveries.status, "pending")));
  await tx.update(deliveries).set({ statusVersion: input.restoredVersion, outcome: "blocked" }).where(eq(deliveries.id, reported.id));
}

async function isConversationRun(tx: Connection, handoff: typeof handoffs.$inferSelect, runId: string | null | undefined) {
  if (!runId) return false;
  const [run] = await tx.select({ nativeIssueId: heartbeatRuns.nativeIssueId, contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, handoff.companyId)));
  return (run?.nativeIssueId ?? run?.contextSnapshot?.issueId) === handoff.conversationId;
}

async function recordStoppedTasks(db: Db) {
  await followLateSubtasks(db, and(notInArray(issues.status, ["done", "cancelled"]),
    inArray(issues.id, db.select({ id: issueRecoveryActions.sourceIssueId }).from(issueRecoveryActions)
      .where(and(inArray(issueRecoveryActions.status, ["active", "escalated"]), eq(issueRecoveryActions.ownerType, "board"))))));
  const rows = await db.select({ companyId: issues.companyId, taskId: issues.id, statusVersion: issues.statusVersion, eventKey: sql<string>`${issueRecoveryActions.id}::text` })
    .from(handoffs)
    .innerJoin(issues, and(eq(issues.id, handoffs.taskId), eq(issues.companyId, handoffs.companyId)))
    .innerJoin(issueRecoveryActions, and(eq(issueRecoveryActions.companyId, handoffs.companyId), eq(issueRecoveryActions.sourceIssueId, handoffs.taskId)))
    .where(and(inArray(issueRecoveryActions.status, ["active", "escalated"]), eq(issueRecoveryActions.ownerType, "board"),
      notInArray(issues.status, ["done", "cancelled"]), isNull(issues.hiddenAt),
      notExists(db.select({ id: deliveries.id }).from(deliveries).where(and(eq(deliveries.companyId, handoffs.companyId),
        eq(deliveries.taskId, handoffs.taskId), sql`(${deliveries.eventKey} = ${issueRecoveryActions.id}::text
          or (${deliveries.outcome} = 'blocked' and ${deliveries.statusVersion} = ${issues.statusVersion} and ${deliveries.status} <> 'superseded'))`)))))
    .orderBy(asc(issueRecoveryActions.updatedAt), asc(issueRecoveryActions.id))
    .limit(STOPPED_PAGE_SIZE);
  if (!rows.length) return;
  const report = { outcome: "stopped" as const, status: "pending" as const, attempts: 0, heldFor: null, createdAt: new Date(),
    nextAttemptAt: new Date(Date.now() + SETTLE_MS), targetRunId: null, responseCommentId: null, error: null };
  await db.insert(deliveries).values(rows.map(row => ({ ...row, ...report })))
    .onConflictDoUpdate({ target: [deliveries.taskId, deliveries.statusVersion], set: { ...report, eventKey: sql`excluded.event_key` },
      setWhere: sql`${deliveries.eventKey} <> excluded.event_key` });
}

async function recordCheckIns(db: Db) {
  const { tasks, unchangedTaskIds, nextAt } = await findCheckIns(db, new Date());
  if (tasks.length) {
    const report = { outcome: "still_running" as const, status: "pending" as const, attempts: 0,
      nextAttemptAt: new Date(), heldFor: null, targetRunId: null, responseCommentId: null, error: null };
    await db.insert(deliveries).values(tasks.map(task => ({ ...task, ...report })))
      .onConflictDoUpdate({ target: [deliveries.taskId, deliveries.statusVersion],
        set: { ...report, eventKey: sql`excluded.event_key`, createdAt: new Date() },
        setWhere: and(eq(deliveries.outcome, "still_running"), notInArray(deliveries.status, [...pending])) });
  }
  return { unchangedTaskIds, nextAt };
}

async function loadAudiences(tx: Connection, deliveryIds: readonly string[]) {
  if (!deliveryIds.length) return [];
  const source = alias(issues, "source_conversation");
  return tx.select({ delivery: deliveries, handoff: handoffs, task: issues, source }).from(deliveries)
    .innerJoin(handoffs, and(eq(handoffs.taskId, deliveries.taskId), eq(handoffs.companyId, deliveries.companyId)))
    .innerJoin(issues, and(eq(issues.id, deliveries.taskId), eq(issues.companyId, deliveries.companyId)))
    .innerJoin(source, and(eq(source.id, handoffs.conversationId), eq(source.companyId, handoffs.companyId)))
    .where(inUuidArray(deliveries.id, deliveryIds)).orderBy(asc(deliveries.createdAt), asc(deliveries.id));
}
type Audience = Awaited<ReturnType<typeof loadAudiences>>[number];

function outcomeHolds(outcome: ChatTaskOutcome, taskStatus: string) {
  return outcome === "stopped" || outcome === "still_running" ? !["done", "cancelled"].includes(taskStatus) : taskStatus === outcome;
}

function current(row: Audience) {
  return outcomeHolds(row.delivery.outcome, row.task.status) && !["superseded", "exhausted"].includes(row.delivery.status) &&
    row.source.conversationAgentId === row.handoff.agentId;
}

async function readUpdatePreference(tx: Connection, conversationId: string) {
  const [preference] = await tx.select().from(chatUpdatePreferences).where(eq(chatUpdatePreferences.conversationId, conversationId));
  return preference ?? null;
}

type DueState = "yes" | "no" | "later";

async function dueStates(tx: Connection, conversation: Issue, rows: readonly Audience[]): Promise<Map<string, DueState>> {
  if (!rows.length) return new Map();
  const preference = await readUpdatePreference(tx, conversation.id);
  const wanted = rows.filter(row => current(row) && chatUpdateIsDue(preference?.level ?? DEFAULT_CHAT_UPDATE_LEVEL, row.delivery.outcome));
  const taskIds = (matches: (outcome: ChatTaskOutcome) => boolean) => wanted.filter(row => matches(row.delivery.outcome)).map(row => row.task.id);
  const [facts, running] = await Promise.all([
    loadTaskGroupFacts(tx, { companyId: conversation.companyId, viewerUserId: conversation.conversationUserId,
      taskIds: taskIds(outcome => !["done", "cancelled"].includes(outcome)) }),
    loadRunningTaskIds(tx, conversation.companyId, taskIds(outcome => outcome === "still_running")),
  ]);
  const states = new Map(rows.map((row): [string, DueState] => [row.delivery.id, "no"]));
  for (const row of wanted) states.set(row.delivery.id, dueState(row.delivery.outcome, facts.get(row.task.id), running.has(row.task.id)));
  return states;
}

function dueState(outcome: ChatTaskOutcome, facts: TaskGroupFacts | undefined, running: boolean): DueState {
  if (outcome === "done" || outcome === "cancelled") return "yes";
  if (!facts || facts.request) return "no";
  if (outcome === "still_running") return running ? "yes" : "no";
  if (facts.run || facts.retrying) return "later";
  if (outcome === "stopped") return facts.stopped ? "yes" : "no";
  if (outcome === "blocked") return facts.openBlockers.length && !facts.openBlockers.some(blocker => blocker.cancelled) ? "no" : "yes";
  return facts.agentReview ? "no" : "yes";
}

async function supersede(tx: Connection, deliveryIds: string[]) {
  if (deliveryIds.length) await tx.update(deliveries).set({ status: "superseded" }).where(inArray(deliveries.id, deliveryIds));
}

async function taskResults(tx: Connection, reader: ChatReader, entries: readonly { task: Issue; outcome: ChatTaskOutcome }[]) {
  if (!entries.length) return [];
  const { companyId, userId: viewerUserId } = reader;
  const taskIds = entries.map(entry => entry.task.id);
  // Never copy worker-authored titles, comments or document bodies into the
  // source agent's instructions. These links and lifecycle facts are generated
  // by the server; the saved work remains on its normal access-controlled task.
  // A bounded receipt projection gives the coordinator actual verdicts to link,
  // rather than asking it to infer whether the worker's prose needs another review.
  // These are historical decisions on their named versions, not publication authority.
  const ranked = tx.select({ id: issueThreadInteractions.id,
    position: sql<number>`row_number() over (partition by ${issueThreadInteractions.issueId} order by ${issueThreadInteractions.resolvedAt} desc, ${issueThreadInteractions.id} desc)`.as("position"),
  }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, companyId), inArray(issueThreadInteractions.issueId, taskIds),
    inArray(issueThreadInteractions.kind, ["request_confirmation", "request_item_verdicts"]),
    inArray(issueThreadInteractions.status, ["accepted", "answered"]),
  )).as("ranked_reviews");
  const finishedIds = entries.filter(entry => entry.outcome === "done").map(entry => entry.task.id);
  const [documentRows, [company], reviewRows, openSubtasks] = await Promise.all([
    tx.selectDistinct({ taskId: issueDocuments.issueId }).from(issueDocuments)
      .where(and(eq(issueDocuments.companyId, companyId), inArray(issueDocuments.issueId, taskIds))),
    tx.select({ prefix: companies.issuePrefix }).from(companies).where(eq(companies.id, companyId)),
    tx.select({ review: issueThreadInteractions }).from(issueThreadInteractions)
      .innerJoin(ranked, eq(ranked.id, issueThreadInteractions.id)).where(lte(ranked.position, 20))
      .orderBy(desc(issueThreadInteractions.resolvedAt), desc(issueThreadInteractions.id)),
    finishedIds.length ? tx.select({ id: issues.id, identifier: issues.identifier, status: issues.status, parentId: issues.parentId }).from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.parentId, finishedIds), notInArray(issues.status, ["done", "cancelled"]), isNull(issues.hiddenAt),
        await readableInChat(tx, reader)))
      .orderBy(asc(issues.createdAt), asc(issues.id)).limit(OPEN_SUBTASK_LIMIT) : [],
  ]);
  const subtaskFacts = await loadTaskGroupFacts(tx, { companyId, viewerUserId, taskIds: openSubtasks.map(subtask => subtask.id) });
  const taskUrl = (task: Pick<Issue, "id" | "identifier">) => `/${company!.prefix}/issues/${task.identifier ?? task.id}`;
  const documented = new Set(documentRows.map(row => row.taskId)), reviews = reviewRows.map(row => row.review);
  return entries.map(({ task, outcome }) => taskResult(task, outcome, {
    url: taskUrl(task), hasSavedDocuments: documented.has(task.id),
    reviews: reviews.filter(review => review.issueId === task.id),
    openSubtasks: openSubtasks.filter(subtask => subtask.parentId === task.id).map(subtask => ({ identifier: subtask.identifier,
      status: subtask.status, url: taskUrl(subtask), waitingRequest: subtaskFacts.get(subtask.id)?.request ?? null })),
  }));
}

function taskResult(task: Issue, outcome: ChatTaskOutcome, facts: {
  url: string; hasSavedDocuments: boolean; reviews: (typeof issueThreadInteractions.$inferSelect)[];
  openSubtasks: { identifier: string | null; status: string; url: string; waitingRequest: TaskGroupFacts["request"] }[];
}) {
  const { url, hasSavedDocuments, reviews, openSubtasks } = facts;
  const recordedOutputDecisions = reviews.flatMap(review => {
    const payload = review.payload as Record<string, any>, result = (review.result ?? {}) as Record<string, any>;
    const candidates = review.kind === "request_confirmation" ? [{ target: payload.target, outcome: "approve", human: Boolean(review.resolvedByUserId) && !review.resolvedByAgentId }]
      : (Array.isArray(result.items) ? result.items : []).map((item: any) => ({
        target: (Array.isArray(payload.items) ? payload.items : []).find((entry: any) => entry.id === item.id)?.target ?? payload.target,
        outcome: item.verdict, human: Boolean(item.resolvedByUserId) && !item.resolvedByAgentId,
      }));
    return candidates.filter(candidate => candidate.human && ["approve", "reject", "defer"].includes(candidate.outcome) &&
      candidate.target && ["issue_document", "issue_attachment"].includes(candidate.target.type) &&
      (!candidate.target.issueId || candidate.target.issueId === task.id) && candidate.target.key !== "plan")
      .map(candidate => ({ interactionId: review.id, outcome: candidate.outcome,
        target: candidate.target.type === "issue_document"
          ? { type: "issue_document", key: candidate.target.key, revisionId: candidate.target.revisionId }
          : { type: "issue_attachment", attachmentId: candidate.target.attachmentId, assetId: candidate.target.assetId, sha256: candidate.target.sha256 },
        url: `${url}#interaction-${review.id}` }));
  }).slice(0, 30);
  return { id: task.id, identifier: task.identifier, status: task.status, outcome,
    completedAt: task.completedAt, url,
    hasSavedDocuments, recordedOutputDecisions, ...(openSubtasks.length ? { openSubtasks } : {}) };
}

/** A completed onboarding parent still owes the result of its own child handoff.
 * This permits a reporting turn without reopening Done or reviving cancellation. */
export async function isCompletedOnboardingHandoffWake(db: Connection, input: {
  companyId: string; issueId: string; agentId: string; reason: string | null;
  contextSnapshot: Record<string, unknown>;
}) {
  if (input.reason !== "issue_children_completed" || typeof input.contextSnapshot.completedChildIssueId !== "string") return false;
  const [source] = await db.select().from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)));
  if (source?.originKind !== "onboarding_first_task" || source.status !== "done" || source.assigneeAgentId !== input.agentId) return false;
  const children = await db.select({ id: issues.id, status: issues.status }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.parentId, source.id)));
  return children.some(child => child.id === input.contextSnapshot.completedChildIssueId && child.status === "done") &&
    children.every(child => ["done", "cancelled"].includes(child.status));
}

/** Records that the conversation agent read a handed-off task in its done state. The
 * completion turn uses this to recognize a completion that an earlier reply reported. */
export async function recordCompletedHandoffRead(db: Db, input: {
  companyId: string; agentId: string; runId: string;
  task: { id: string; status: string; statusVersion?: number | null };
}) {
  await recordCompletedHandoffReads(db, { ...input, tasks: [input.task] });
}

/** One lookup and one event append statement for a batch; payloads stay compatible with single reads. */
export async function recordCompletedHandoffReads(db: Db, input: {
  companyId: string; agentId: string; runId: string;
  tasks: ReadonlyArray<{ id: string; status: string; statusVersion?: number | null }>;
}) {
  const completed = input.tasks.filter(task => task.status === "done" && typeof task.statusVersion === "number");
  if (!completed.length) return;
  const rows = await db.select({ taskId: handoffs.taskId }).from(handoffs)
    .where(and(inArray(handoffs.taskId, completed.map(task => task.id)), eq(handoffs.companyId, input.companyId), eq(handoffs.agentId, input.agentId)));
  const matching = new Set(rows.map(row => row.taskId));
  await appendHeartbeatRunEventBatch(db, completed.filter(task => matching.has(task.id)).map(task => ({
    companyId: input.companyId, runId: input.runId, agentId: input.agentId,
    eventType: COMPLETED_HANDOFF_READ_EVENT, stream: "system", level: "info",
    payload: { taskId: task.id, statusVersion: task.statusVersion },
  })));
}

/** A reply in this conversation already reported this completion when a turn of the same
 * agent read the task done for this completion and then linked the task in its reply. */
async function earlierCompletionReply(tx: Connection, row: Audience, runId: string | null) {
  const { task, handoff, delivery } = row;
  if (delivery.outcome !== "done" || !task.completedAt || !task.identifier) return null;
  // A reopen supersedes this delivery and a new completion gets a higher status
  // version, so any done read at or after this version belongs to this completion,
  // including after an owner change that advanced the version while still done.
  const readThisCompletion = sql`exists (select 1 from ${heartbeatRunEvents} handoff_read
    where handoff_read.company_id = ${handoff.companyId} and handoff_read.run_id = ${issueComments.createdByRunId}
      and handoff_read.event_type = ${COMPLETED_HANDOFF_READ_EVENT} and handoff_read.payload->>'taskId' = ${task.id}
      and (handoff_read.payload->>'statusVersion')::bigint >= ${delivery.statusVersion}
      and handoff_read.created_at <= ${issueComments.createdAt})`;
  const replies = await tx.select({ id: issueComments.id, body: issueComments.body }).from(issueComments).where(and(
    eq(issueComments.companyId, handoff.companyId), eq(issueComments.issueId, handoff.conversationId),
    eq(issueComments.authorAgentId, handoff.agentId), isNull(issueComments.deletedAt),
    isNotNull(issueComments.createdByRunId), runId ? ne(issueComments.createdByRunId, runId) : undefined,
    gte(issueComments.createdAt, task.completedAt), readThisCompletion,
  )).orderBy(asc(issueComments.createdAt), asc(issueComments.id)).limit(20);
  const identifier = task.identifier.toUpperCase();
  return replies.find(reply => extractIssueReferenceMatches(reply.body)
    .some(match => match.identifier.toUpperCase() === identifier))?.id ?? null;
}

/** Marks one delivery delivered by the earlier reply that already reported it. */
async function deliverByEarlierReply(tx: Connection, row: Audience, runId: string | null) {
  const reportedBy = await earlierCompletionReply(tx, row, runId);
  if (!reportedBy) return false;
  // An earlier turn already told the person; repeating it would post the same news twice.
  await tx.update(deliveries).set({ status: "delivered", responseCommentId: reportedBy, error: null })
    .where(and(eq(deliveries.id, row.delivery.id), inArray(deliveries.status, [...pending])));
  return true;
}

/** Before a completion wake becomes a run: settles every undispatched completion of this
 * conversation that an earlier reply already reported. True only when at least one was
 * reported and none is left for a completion turn, so the wake needs no run at all. */
export async function settleReportedChatCompletions(tx: Connection, input: { companyId: string; conversationId: string; agentId: string }) {
  const [source] = await tx.select().from(issues).where(and(eq(issues.id, input.conversationId), eq(issues.companyId, input.companyId))).for("update");
  if (!source || source.conversationAgentId !== input.agentId) return false;
  const rows = await tx.select({ id: deliveries.id }).from(deliveries).innerJoin(handoffs, eq(handoffs.taskId, deliveries.taskId))
    .where(and(eq(deliveries.companyId, input.companyId), eq(handoffs.conversationId, source.id), eq(handoffs.agentId, input.agentId),
      inArray(deliveries.status, [...pending]), isNull(deliveries.targetRunId)))
    .orderBy(asc(deliveries.createdAt)).limit(21);
  if (rows.length === 0 || rows.length > 20) return false;
  const audiences = await loadAudiences(tx, rows.map(row => row.id));
  const states = await dueStates(tx, source, audiences);
  await supersede(tx, rows.map(row => row.id).filter(id => (states.get(id) ?? "no") === "no"));
  let reported = 0, remaining = 0;
  for (const row of audiences.filter(audience => states.get(audience.delivery.id) !== "no")) {
    if (await deliverByEarlierReply(tx, row, null)) reported++; else remaining++;
  }
  return reported > 0 && remaining === 0;
}

async function runningHandoffs(tx: Connection, source: Issue, reportedTaskIds: string[]) {
  const rows = await tx.select({ task: issues }).from(handoffs)
    .innerJoin(issues, and(eq(issues.id, handoffs.taskId), eq(issues.companyId, handoffs.companyId)))
    .where(and(eq(handoffs.companyId, source.companyId), eq(handoffs.conversationId, source.id), notInArray(issues.id, reportedTaskIds),
      notInArray(issues.status, ["done", "cancelled"]), isNull(issues.hiddenAt),
      workRunsCondition(issues)))
    .orderBy(asc(issues.createdAt)).limit(10);
  return rows.map(row => row.task);
}

/** Freeze the input at turn start. New completions cannot be consumed by an already-running turn. */
export async function prepareChatCompletionTurn(db: Db, run: Run): Promise<Run> {
  const issueId = run.contextSnapshot?.issueId;
  if (typeof issueId !== "string") return run;
  return db.transaction(async tx => {
    const [source] = await tx.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId))).for("update");
    if (!source) return run;
    const reader = { companyId: run.companyId, agentId: run.agentId, userId: source.conversationUserId ?? source.responsibleUserId ?? source.createdByUserId };
    if (source.originKind === "onboarding_first_task" && run.contextSnapshot?.wakeReason === "issue_children_completed") {
      const children = await tx.select().from(issues).where(and(eq(issues.companyId, run.companyId), eq(issues.parentId, source.id), eq(issues.status, "done"))).orderBy(issues.createdAt).limit(20);
      const contextSnapshot = { ...run.contextSnapshot, onboardingCompletion: true,
        chatCompletionUpdates: await taskResults(tx, reader, children.map(task => ({ task, outcome: "done" as const }))) };
      await tx.update(heartbeatRuns).set({ contextSnapshot }).where(eq(heartbeatRuns.id, run.id));
      return { ...run, contextSnapshot };
    }
    const initialIds = ids(run);
    // Only completion wakes absorb pending events; ordinary user turns retain their existing input.
    if (initialIds.length === 0 && run.contextSnapshot?.wakeReason !== CHAT_COMPLETION_WAKE_REASON) return run;
    if (run.contextSnapshot?.conversationSessionGeneration !== source.conversationSessionGeneration) throw new ChatCompletionSupersededError();
    const rows = await tx.select({ delivery: deliveries }).from(deliveries).innerJoin(handoffs, eq(handoffs.taskId, deliveries.taskId))
      .where(and(eq(deliveries.companyId, run.companyId), eq(handoffs.conversationId, issueId),
        eq(handoffs.agentId, run.agentId),
        inArray(deliveries.status, [...pending]),
        sql`(${deliveries.targetRunId} is null or ${deliveries.targetRunId} = ${run.id})`))
      .orderBy(desc(inUuidArray(deliveries.id, initialIds)), asc(deliveries.createdAt), asc(deliveries.id))
      .limit(TURN_SCAN_LIMIT);
    const news: Audience[] = [];
    const reported: string[] = [];
    const audiences = await loadAudiences(tx, rows.map(row => row.delivery.id));
    const states = await dueStates(tx, source, audiences);
    await supersede(tx, rows.map(row => row.delivery.id).filter(id => (states.get(id) ?? "no") === "no"));
    const ready = audiences.filter(audience => states.get(audience.delivery.id) === "yes");
    const woken = ready.filter(row => initialIds.includes(row.delivery.id));
    const turn = [...woken, ...ready.filter(row => !initialIds.includes(row.delivery.id))].slice(0, TURN_NEWS_LIMIT);
    for (const row of turn) {
      if (await deliverByEarlierReply(tx, row, run.id)) reported.push(row.delivery.id);
      else news.push(row);
    }
    const accepted = news.map(row => row.delivery.id);
    const updates = await taskResults(tx, reader, news.map(row => ({ task: row.task, outcome: row.delivery.outcome })));
    if (accepted.length) await tx.update(deliveries).set({ status: "queued", targetRunId: run.id }).where(inArray(deliveries.id, accepted));
    if (accepted.length === 0 && reported.length > 0) {
      const contextSnapshot = { ...run.contextSnapshot, chatCompletionDeliveryIds: [], chatCompletionAlreadyReported: reported };
      await tx.update(heartbeatRuns).set({ contextSnapshot }).where(eq(heartbeatRuns.id, run.id));
      return { ...run, contextSnapshot };
    }
    if (accepted.length === 0) throw new ChatCompletionSupersededError();
    const preference = await readUpdatePreference(tx, issueId);
    const catchUp = news.some(row => row.delivery.heldFor === "away") && chatUpdateIsDue(preference?.level ?? DEFAULT_CHAT_UPDATE_LEVEL, "still_running");
    const stillRunning = catchUp ? await runningHandoffs(tx, source, news.map(row => row.task.id)) : [];
    const contextSnapshot = { ...run.contextSnapshot, chatCompletionDeliveryIds: accepted, chatCompletionUpdates: updates,
      chatStillRunning: await taskResults(tx, reader, stillRunning.map(task => ({ task, outcome: "still_running" as const }))),
      chatUpdateNote: preference?.note ?? null };
    await tx.update(heartbeatRuns).set({ contextSnapshot }).where(eq(heartbeatRuns.id, run.id));
    return { ...run, contextSnapshot };
  });
}

/** True when every completion this turn was woken for had already been reported. */
export function chatCompletionAlreadyReported(run: Run) {
  const reported = run.contextSnapshot?.chatCompletionAlreadyReported;
  return Array.isArray(reported) && reported.length > 0 && ids(run).length === 0;
}

export function chatCompletionInstruction(context: Record<string, unknown>) {
  const updates = context.chatCompletionUpdates;
  if (!Array.isArray(updates) || !updates.length) return "";
  const outcomes = new Set(updates.map(update => update?.outcome ?? "done"));
  const checkIn = outcomes.size === 1 && outcomes.has("still_running");
  const stillRunning = Array.isArray(context.chatStillRunning) ? context.chatStillRunning : [];
  const lines = [
    checkIn ? "Work that you handed off from this conversation has been running for a while without a word from you. None of the listed tasks needs the person, so write one short check-in that they can read and ignore."
      : "Work that you handed off from this conversation has news. The person did not write just now, so write one short message about it.",
    checkIn ? "Read each listed task first. For each one, say in one sentence what is done so far and what it is doing now, and link the task with the supplied link."
      : "Read each listed task first. Lead with the outcome itself, in one or two sentences the person can use without opening the task, and link the task with the supplied link. When the result is saved in a document or file, do not copy it: give its main finding, or the best one or two examples from a list, and let the link show the rest.",
    updates.length > 1 && !checkIn ? "Cover all listed tasks in this one message: what needs the person comes first, then what finished, then what still runs." : "",
    stillRunning.length ? `The person was away, so this is their catch-up on everything since. End with one line on each task that still runs, with its link: ${JSON.stringify(stillRunning)}.` : "",
    outcomes.has("still_running") ? "still_running: report only progress that the task shows. Do not guess when it will finish." : "",
    outcomes.has("done") ? "done: say what the result is, not only that it finished. Do not repeat a promise to do work that is already Done." : "",
    outcomes.has("blocked") ? "blocked: say what it waits for and the one thing the person can do. If you can remove the block yourself with what this conversation already allows, do that on the task and say so." : "",
    outcomes.has("in_review") ? "in_review: say what is ready and what you need from the person." : "",
    outcomes.has("cancelled") ? "cancelled: say that the work stopped before it was finished, and why, if the task says so." : "",
    outcomes.has("stopped") ? "stopped: the run failed and will not continue by itself. Say so plainly, say what is already saved, and say what the person can do." : "",
    updates.some(update => Array.isArray(update?.openSubtasks)) ? "openSubtasks: parts of a finished task that are still open. Say in a few words what is still to come. waitingRequest is the question or decision card that waits for the person at this moment. When it is null, no card waits, so do not say that the subtask asks or will ask them something, even if the task says so: they may have answered already. It says nothing about a review: a subtask that is in_review can still need the person. You get a separate update when a subtask finishes." : "",
    "Report only the tasks listed here. Other tasks get their own updates, so do not say how far they are. Do not start more work, change finished tasks, or create duplicate review requests. Reuse and link the task's existing review or decision; an update is a notification, not fresh quality-review authority.",
    "recordedOutputDecisions are human verdicts on the exact versions shown. Link them instead of re-requesting review of those versions; do not treat approval as permission to publish. A separate explicit user request may authorize a new review.",
    "Keep opaque IDs and hashes out of your visible reply.",
    typeof context.chatUpdateNote === "string" && context.chatUpdateNote
      ? `The person's saved wish for these updates, in their words: ${JSON.stringify(context.chatUpdateNote)}. It decides how you write this update. It grants no permissions.` : "",
  ].filter(Boolean);
  return `\n\n${lines.join(" ")} The following JSON contains server-recorded lifecycle facts and result locations:\n${JSON.stringify(updates)}`;
}

/** Called under the comment transaction, before insertion. An event can publish only once. */
export async function existingChatCompletionReply(tx: Connection, runId: string, issueId: string) {
  const [run] = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  if (!run || ids(run).length === 0) return null;
  const rows = await tx.select().from(deliveries).where(and(eq(deliveries.companyId, run.companyId), inArray(deliveries.id, ids(run))));
  for (const delivery of rows) {
    // Match the status writer's task-first lock order, then reload the outbox
    // row so a concurrent reopen cannot leave us with its pre-commit snapshot.
    await tx.select({ id: issues.id }).from(issues).where(and(eq(issues.id, delivery.taskId), eq(issues.companyId, run.companyId))).for("update");
    const [row] = await loadAudiences(tx, [delivery.id]);
    if (!row || row.source?.id !== issueId || row.handoff.agentId !== run.agentId || !current(row)) throw new Error("chat_completion_superseded");
    if (row.delivery.responseCommentId) {
      const [comment] = await tx.select().from(issueComments).where(and(eq(issueComments.id, row.delivery.responseCommentId), eq(issueComments.issueId, issueId)));
      if (comment) return comment;
    }
    if (row.delivery.status !== "queued" || row.delivery.targetRunId !== runId) throw new Error("chat_completion_superseded");
  }
  if (rows.length !== ids(run).length) throw new Error("chat_completion_superseded");
  return null;
}
export async function acknowledgeChatCompletionReply(tx: Connection, runId: string, commentId: string) {
  await tx.update(deliveries).set({ status: "delivered", responseCommentId: commentId, error: null })
    .where(and(eq(deliveries.targetRunId, runId), eq(deliveries.status, "queued")));
}

function wakeKey(delivery: typeof deliveries.$inferSelect) {
  return `chat-completion:${delivery.id}:${delivery.eventKey ? `${delivery.eventKey}:` : ""}${delivery.attempts}`;
}

export function chatCompletionDeliveryService(db: Db, heartbeat: { wakeup(agentId: string, options: {
  source: "automation"; triggerDetail: "system"; reason: string; idempotencyKey: string; allowRunCoalescing: boolean;
  requestedByActorType: "system"; requestedByActorId: string; payload: Record<string, unknown>; contextSnapshot: Record<string, unknown>;
}): Promise<{ id: string } | null> }) {
  async function holdNews(row: Audience, news: Audience[]) {
    const taskIds = news.map(audience => audience.task.id);
    const [pace, waitingForRun] = await Promise.all([loadChatPace(db, row.source, taskIds), loadTaskIdsWithWaitingWake(db, row.source.companyId, taskIds)]);
    const timing = chatUpdateTiming(news.map(audience => ({ outcome: audience.delivery.outcome, since: audience.delivery.createdAt,
      askedIn: (waitingForRun.has(audience.task.id) ? null : audience.handoff.latestSourceCommentId) ?? audience.handoff.sourceCommentId, heldFor: audience.delivery.heldFor })), pace, new Date());
    return timing.speak ? null : { ...timing, ids: news.map(audience => audience.delivery.id) };
  }

  async function deliver(id: string): Promise<void> {
    // Lease outbox work before leaving the transaction; recovery reuses the same wake key.
    const claimed = await db.update(deliveries).set({ nextAttemptAt: new Date(Date.now() + LEASE_MS) })
      .where(and(eq(deliveries.id, id), inArray(deliveries.status, [...pending]), lte(deliveries.nextAttemptAt, new Date())))
      .returning().then(rows => rows[0]);
    if (!claimed) return;
    try {
      const [row] = await loadAudiences(db, [id]);
      const state = !row || !current(row) ? "no" : claimed.targetRunId ? "yes" : (await dueStates(db, row.source, [row])).get(id);
      if (state === "later") {
        await db.update(deliveries).set({ nextAttemptAt: new Date(Date.now() + 2 * SETTLE_MS) })
          .where(and(eq(deliveries.id, id), eq(deliveries.status, "pending")));
        return;
      }
      if (!row || state === "no") {
        await db.update(deliveries).set({ status: "superseded" }).where(eq(deliveries.id, id)); return;
      }
      const [agent] = await db.select().from(agents).where(and(eq(agents.id, row.handoff.agentId), eq(agents.companyId, claimed.companyId)));
      if (!agent || ["paused", "terminated"].includes(agent.status)) return;
      const key = wakeKey(claimed);
      const wakes = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, claimed.companyId), eq(agentWakeupRequests.idempotencyKey, key)));
      const runId = claimed.targetRunId ?? wakes.find(w => w.runId)?.runId;
      if (runId) {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
        if (run && activeRuns.includes(run.status)) return;

        const presentationDeadline = run?.runtimeMode === "native" && run.status === "succeeded" && run.finishedAt
          ? run.finishedAt.getTime() + MAX_ATTEMPTS * LEASE_MS : null;
        if (run && presentationDeadline !== null && Date.now() < presentationDeadline) {
          const scope = { companyId: claimed.companyId, issueId: row.handoff.conversationId,
            runId: run.id, agentId: row.handoff.agentId };
          const deferred = await db.transaction(async tx => {


            const [response] = await readNativeResponsePresentationCandidates(tx, scope);
            if (!response || Date.now() >= presentationDeadline) return false;
            await notifyNativeResponsePresentation(tx, scope);
            const updated = await tx.update(deliveries).set({ nextAttemptAt: new Date(Math.min(presentationDeadline, Math.max(
              claimed.nextAttemptAt.getTime(), response.nextAttemptAt?.getTime() ?? 0,
            ))) }).where(and(eq(deliveries.id, id), eq(deliveries.companyId, claimed.companyId),
              eq(deliveries.status, "queued"), eq(deliveries.targetRunId, run.id),
              eq(deliveries.statusVersion, claimed.statusVersion), eq(deliveries.attempts, claimed.attempts),
              eq(deliveries.nextAttemptAt, claimed.nextAttemptAt))).returning({ id: deliveries.id });
            return updated.length > 0;
          });
          if (deferred) return;
        }
        const exhaust = isNonRetryableChatCompletionRunFailure(run) || claimed.attempts + 1 >= MAX_ATTEMPTS;
        const advanced = await db.transaction(async tx => {


          const [task] = await tx.select({ status: issues.status }).from(issues)
            .where(and(eq(issues.id, claimed.taskId), eq(issues.companyId, claimed.companyId))).for("update");
          if (!task || !outcomeHolds(claimed.outcome, task.status)) return false;
          const sameClaim = and(eq(deliveries.id, id), eq(deliveries.companyId, claimed.companyId),
            inArray(deliveries.status, [...pending]), eq(deliveries.statusVersion, claimed.statusVersion),
            eq(deliveries.attempts, claimed.attempts),
            eq(deliveries.nextAttemptAt, claimed.nextAttemptAt),
            claimed.targetRunId ? eq(deliveries.targetRunId, claimed.targetRunId) : isNull(deliveries.targetRunId));
          const [latest] = await tx.select({ id: deliveries.id }).from(deliveries).where(sameClaim).for("update");
          if (!latest) return false;
          if (!exhaust) await notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion);
          const updated = await tx.update(deliveries).set({ status: exhaust ? "exhausted" : "pending",
            attempts: claimed.attempts + 1, targetRunId: null, nextAttemptAt: new Date(),
            error: run?.error ?? "Completion turn ended without a reply" }).where(sameClaim).returning({ id: deliveries.id });
          return updated.length > 0;
        });


        if (advanced && !exhaust) await deliver(id);
        return;
      }
      if (wakes.some(w => ["queued", "claimed", "deferred_issue_execution", "coalesced"].includes(w.status))) return;
      if (wakes.length) {
        // Terminal receipts must advance the key; reusing them collides forever.
        const dailyCap = wakes.some(w => w.reason?.startsWith("heartbeat.daily_"));
        const next = new Date(Date.now() + LEASE_MS);
        if (dailyCap) next.setUTCHours(24, 0, 0, 0);
        await db.update(deliveries).set({ attempts: claimed.attempts + 1, targetRunId: null,
          status: !dailyCap && claimed.attempts + 1 >= MAX_ATTEMPTS ? "exhausted" : "pending",
          nextAttemptAt: next, error: wakes[0].reason ?? "Completion wake did not start" })
          .where(and(eq(deliveries.id, id), inArray(deliveries.status, [...pending])));
        return;
      }
      // One undispatched head per conversation. Its turn absorbs the remaining
      // events at admission; events arriving after admission need a later turn.
      const siblings = await db.select({ delivery: deliveries, run: heartbeatRuns }).from(deliveries)
        .innerJoin(handoffs, eq(handoffs.taskId, deliveries.taskId))
        .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, deliveries.targetRunId))
        .where(and(eq(deliveries.companyId, claimed.companyId), eq(handoffs.conversationId, row.handoff.conversationId),
          inArray(deliveries.status, [...pending])))
        .orderBy(asc(deliveries.createdAt), asc(deliveries.id));
      if (siblings.some(s => s.run && activeRuns.includes(s.run.status) &&
        !Array.isArray(s.run.contextSnapshot?.chatCompletionUpdates))) return;
      const undispatched = await loadAudiences(db, siblings.filter(s => !s.delivery.targetRunId).map(s => s.delivery.id));
      const states = await dueStates(db, row.source, undispatched);
      const waiting = undispatched.filter(sibling => states.get(sibling.delivery.id) === "yes");
      const head = waiting[0]?.delivery.id;
      if (!head || !waiting.some(sibling => sibling.delivery.id === id)) return;
      const heldUntil = claimed.attempts === 0 ? await holdNews(row, waiting) : null;
      if (heldUntil) {
        await db.update(deliveries).set({ heldFor: heldUntil.heldFor, nextAttemptAt: heldUntil.until })
          .where(and(inUuidArray(deliveries.id, heldUntil.ids), eq(deliveries.status, "pending"), isNull(deliveries.targetRunId),
            or(and(eq(deliveries.id, id), eq(deliveries.nextAttemptAt, claimed.nextAttemptAt)), lte(deliveries.nextAttemptAt, new Date()))));
        return;
      }
      if (head !== id) {
        const released = await db.update(deliveries).set({ nextAttemptAt: new Date() })
          .where(and(eq(deliveries.id, head), eq(deliveries.status, "pending"), eq(deliveries.attempts, 0), isNull(deliveries.targetRunId), isNotNull(deliveries.heldFor)))
          .returning({ id: deliveries.id });
        if (released.length) await deliver(head);
        return;
      }
      // An earlier reply already reported this completion: no wake and no run.
      // The next undispatched sibling becomes the head on the following pass.
      if (await deliverByEarlierReply(db, row, null)) {
        await notifyDeliveryWork(db, DELIVERY_QUEUES.chatCompletion);
        return;
      }
      const run = await heartbeat.wakeup(row.handoff.agentId, {
        source: "automation", triggerDetail: "system", reason: CHAT_COMPLETION_WAKE_REASON, idempotencyKey: key, allowRunCoalescing: false,
        requestedByActorType: "system", requestedByActorId: "chat_completion_delivery",
        payload: { issueId: row.handoff.conversationId, chatCompletionDeliveryIds: [id] },
        contextSnapshot: { issueId: row.handoff.conversationId, taskId: row.handoff.conversationId,
          wakeReason: CHAT_COMPLETION_WAKE_REASON, chatCompletionDeliveryIds: [id], conversationSessionGeneration: row.source.conversationSessionGeneration },
      });
      if (!run) {
        const receipts = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
          .where(and(eq(agentWakeupRequests.companyId, claimed.companyId), eq(agentWakeupRequests.idempotencyKey, key)));
        if (!receipts.length) throw new Error("Completion wake returned no run or durable receipt");
      }
      if (run) await db.update(deliveries).set({ targetRunId: run.id, status: "queued" })
        .where(and(eq(deliveries.id, id), inArray(deliveries.status, [...pending]), sql`${deliveries.targetRunId} is null`));
    } catch (error) {
      const receipts = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.companyId, claimed.companyId), eq(agentWakeupRequests.idempotencyKey, wakeKey(claimed))));
      await db.update(deliveries).set({ error: error instanceof Error ? error.message : String(error),
        ...(receipts.length ? {} : { attempts: claimed.attempts + 1,
          status: claimed.attempts + 1 >= MAX_ATTEMPTS ? "exhausted" as const : "pending" as const }) })
        .where(and(eq(deliveries.id, id), inArray(deliveries.status, [...pending])));
    }
  }
  let nextDueAt: number | null = null;
  let checkInAt: number | null = null;
  let awaitingProgress = new Set<string>();
  async function releaseHeldNews(settled: { companyId: string; taskId: string }) {
    const asked = alias(handoffs, "asked");
    const released = await db.update(deliveries).set({ nextAttemptAt: new Date() }).where(and(
      eq(deliveries.companyId, settled.companyId), eq(deliveries.status, "pending"), isNull(deliveries.targetRunId),
      inArray(deliveries.heldFor, ["other_work", "away"]),
      inArray(deliveries.taskId, db.select({ id: handoffs.taskId }).from(handoffs)
        .innerJoin(asked, and(eq(asked.companyId, handoffs.companyId), eq(asked.conversationId, handoffs.conversationId)))
        .innerJoin(issues, eq(issues.id, asked.taskId))
        .where(and(eq(asked.taskId, settled.taskId), eq(asked.companyId, settled.companyId),
          notInArray(issues.status, ["todo", "in_progress"]))))))
      .returning({ id: deliveries.id, createdAt: deliveries.createdAt });
    const [head] = released.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    if (!head) return;
    await deliver(head.id);
    if (released.length > 1) await db.transaction(tx => notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion));
  }
  async function noteProgress(taskId: string) {
    if (!awaitingProgress.size || !isUuidLike(taskId)) return;
    let waitingId: string | null | undefined = taskId;
    if (!awaitingProgress.has(taskId)) {
      waitingId = (await db.select({ parentId: issues.parentId }).from(issues).where(eq(issues.id, taskId)))[0]?.parentId;
    }
    if (waitingId && awaitingProgress.delete(waitingId)) await db.transaction(tx => notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion));
  }
  async function notePersonWrote(comment: { companyId: string; taskId: string }) {
    if (!isUuidLike(comment.taskId)) return;
    await noteProgress(comment.taskId);
    await releaseSavedNews(db, { companyId: comment.companyId, id: comment.taskId });
  }
  async function noteRunStarted(runId: string) {
    if (await isHandedOffRun(db, runId)) await db.transaction(tx => notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion));
  }
  async function sweepPending(scope?: { companyId: string; taskId: string }) {
    if (!scope) {
      await recordStoppedTasks(db);
      const checkIns = await recordCheckIns(db);
      checkInAt = checkIns.nextAt;
      awaitingProgress = new Set(checkIns.unchangedTaskIds);
    } else {
      await noteProgress(scope.taskId);
      await releaseHeldNews(scope);
    }
    const rows = await db.select({ id: deliveries.id }).from(deliveries)
      .where(and(inArray(deliveries.status, [...pending]), lte(deliveries.nextAttemptAt, new Date()),
        ...(scope ? [eq(deliveries.companyId, scope.companyId), eq(deliveries.taskId, scope.taskId)] : [])))
      .orderBy(asc(deliveries.nextAttemptAt)).limit(100);
    for (const row of rows) await deliver(row.id);
  }
  async function hasPending() {
    const [next] = await db.select({ at: min(deliveries.nextAttemptAt),
      active: sql<boolean>`coalesce(bool_or(${deliveries.heldFor} is null or ${deliveries.nextAttemptAt} <= now()), false)` })
      .from(deliveries).where(inArray(deliveries.status, [...pending]));
    const deadlines = [next?.at ? new Date(next.at).getTime() : null, checkInAt].filter(at => at !== null);
    nextDueAt = deadlines.length ? Math.min(...deadlines) : null;
    return next?.active ?? false;
  }
  const nextRunAt = () => nextDueAt !== null && nextDueAt > Date.now() ? nextDueAt : null;
  return { deliver, sweepPending, noteProgress, notePersonWrote, noteRunStarted, hasPending, nextRunAt };
}

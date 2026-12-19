import { and, eq, inArray, sql } from "drizzle-orm";
import { issues, toolConnections, toolInvocations, type Db } from "@paperclipai/db";
import { isGoogleWorkspaceSourceTemplateKey } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { googleConnectionIdsSql } from "./tool-access/connections/google-technical-information.js";
import { runsThatUsedGoogleWorkspace } from "./tool-access/connections/google-content-retention.js";

/**
 * A Paperclip staff member can enter a Cloud workspace as its owner through
 * Cloud's audited admin support login. Cloud marks that session, and while it
 * is marked the server keeps the owner's Google Workspace data out of reach:
 * no Google connector calls, no Google connection details or grants, and no
 * Google-derived content (tool previews, run transcripts and logs). Everything
 * else stays available, so support can still diagnose the workspace.
 */
export const SUPPORT_SESSION_GOOGLE_DATA_CODE = "support_session_google_data_restricted";

export type SupportSessionActor = { type?: string; source?: string; supportSession?: boolean } | null | undefined;

export function isCloudSupportSession(actor: SupportSessionActor): boolean {
  return actor?.type === "board" && actor.source === "cloud_tenant" && actor.supportSession === true;
}

export function supportSessionGoogleDataRestricted() {
  return forbidden(
    "Paperclip support sessions can't open or use this workspace's Google data. The workspace owner can.",
    { code: SUPPORT_SESSION_GOOGLE_DATA_CODE },
  );
}

export const SUPPORT_SESSION_RESTRICTED_CODE = "support_session_restricted";

/**
 * Refuses a support session an output that carries what agents wrote but does
 * not say which run wrote it: live streams and skill test results.
 */
export function assertNotSupportSession(actor: SupportSessionActor) {
  if (!isCloudSupportSession(actor)) return;
  throw forbidden("Paperclip support sessions can't open this. The workspace owner can.", { code: SUPPORT_SESSION_RESTRICTED_CODE });
}

/** The task that ran a skill test holds the test's whole output, so a support session does not open it. */
export function isSkillTestTaskHiddenFrom(actor: SupportSessionActor, task: { originKind?: string | null }): boolean {
  return task.originKind === "skill_test" && isCloudSupportSession(actor);
}

export const SUPPORT_SESSION_CREDENTIALS_CODE = "support_session_credentials_restricted";

export const SUPPORT_SESSION_CREDENTIALS_MESSAGE =
  "Paperclip support sessions can't create or approve keys, sign-ins, invites or other lasting access in this workspace. The workspace owner can.";

/**
 * A support session must not create or approve access that outlives it or
 * drops its marker: keys, invites, assistant sign-ins, gateway tokens, webhook
 * secrets and linked chat accounts would all act without the support
 * restrictions. `support-session-lasting-credentials.test.ts` lists every place
 * that creates one, and fails when a new place is missing from that list.
 */
export function assertSupportSessionMayMintCredentials(actor: SupportSessionActor) {
  if (!isCloudSupportSession(actor)) return;
  throw forbidden(SUPPORT_SESSION_CREDENTIALS_MESSAGE, { code: SUPPORT_SESSION_CREDENTIALS_CODE });
}

/** The subset of `connectionIds` (in one company) that are Google Workspace connections. */
export async function googleConnectionIdsAmong(
  db: Pick<Db, "select">,
  companyId: string,
  connectionIds: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const ids = [...new Set(connectionIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: toolConnections.id })
    .from(toolConnections)
    .where(and(
      eq(toolConnections.companyId, companyId),
      inArray(toolConnections.id, ids),
      sql`${toolConnections.id} in ${googleConnectionIdsSql()}`,
    ));
  return new Set(rows.map((row) => row.id));
}

/**
 * Refuses a support session any connection resource that is, or names, a
 * Google Workspace connection or app. A no-op for every other actor.
 */
export async function assertSupportSessionMayUseConnections(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  companyId: string | null | undefined,
  resources: readonly { connectionId?: string | null; provider?: string | null }[],
): Promise<void> {
  if (!isCloudSupportSession(actor)) return;
  if (resources.some((resource) => isGoogleWorkspaceSourceTemplateKey(resource.provider))) {
    throw supportSessionGoogleDataRestricted();
  }
  if (!companyId) return;
  const google = await googleConnectionIdsAmong(db, companyId, resources.map((resource) => resource.connectionId));
  if (google.size > 0) throw supportSessionGoogleDataRestricted();
}

/** Drops rows tied to a Google Workspace connection when the actor is a support session. */
export async function withoutGoogleRowsForSupportSession<T>(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  companyId: string,
  rows: T[],
  connectionIdOf: (row: T) => string | null | undefined,
): Promise<T[]> {
  if (!isCloudSupportSession(actor) || rows.length === 0) return rows;
  const google = await googleConnectionIdsAmong(db, companyId, rows.map(connectionIdOf));
  if (google.size === 0) return rows;
  return rows.filter((row) => {
    const id = connectionIdOf(row);
    return !(id && google.has(id));
  });
}

/** Refuses a support session a run's transcript, log or events when the run used Google Workspace. */
export async function assertSupportSessionMayReadRun(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  run: { id: string; companyId: string },
): Promise<void> {
  if (!isCloudSupportSession(actor)) return;
  const hidden = await runsHiddenFromSupportSession(db, actor, run.companyId, [run.id]);
  if (hidden.has(run.id)) throw supportSessionGoogleDataRestricted();
}

/** The runs in `runIds` whose content a support session must not see. Empty for every other actor, without a query. */
export async function runsHiddenFromSupportSession(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  companyId: string,
  runIds: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  if (!isCloudSupportSession(actor)) return new Set();
  return runsThatUsedGoogleWorkspace(db, companyId, [...new Set(runIds.filter((id): id is string => Boolean(id)))]);
}

/**
 * The only fields that a support session sees of a run that used Google
 * Workspace, and of the session and state rows that the run left behind:
 * identity, status, timing and size. Everything else is left out, so a new
 * field stays hidden until someone adds it here.
 */
export const SHOWN_RUN_FIELDS: ReadonlySet<string> = new Set([
  // Identity
  "id", "runId", "companyId", "issueId", "agentId", "agentName", "agentAppearance", "avatarUrl", "adapterType", "runtimeMode",
  "responsibleUserId", "lastRunId", "taskKey", "environment",
  // Where the run belongs in the conversation
  "wakeupRequestId", "wakeCommentId", "wakeCommentIds", "firstTurnCommentIds", "queuedCommentSourceWakeIds", "triggeringChatInputId",
  "contextCommentId", "contextWakeCommentId", "contextIssueId", "taskRetryRequestId", "retryOfRunId",
  // Status
  "status", "lastRunStatus", "invocationSource", "errorCode", "livenessState", "startupStage", "startupSessionResumed",
  "continuationAttempt", "scheduledRetryAttempt", "outputSilence", "systemCancellationWithoutExecution",
  // Timing
  "createdAt", "updatedAt", "startedAt", "finishedAt", "processStartedAt", "lastUsefulActionAt", "lastOutputAt", "lastEventAt",
  "currentStatusUpdatedAt", "scheduledRetryAt",
  // Size and cost
  "logBytes", "lastOutputBytes", "lastOutputSeq", "lastOutputStream", "totalInputTokens", "totalOutputTokens",
  "totalCachedInputTokens", "totalCostCents",
]);

/** The same for the live progress that a run row carries in `execution`. */
export const SHOWN_EXECUTION_FIELDS: ReadonlySet<string> = new Set(["canStop", "phase", "label", "cause", "lastConfirmedActivityAt",
  "retryAt", "attempt", "maxAttempts", "recoveryOwner", "permittedActions", "predecessorRunId", "successorRunId", "agentQueue"]);

/** The same for an activity or audit entry. */
export const SHOWN_ACTIVITY_FIELDS: ReadonlySet<string> = new Set(["id", "companyId", "actorType", "actorId", "actorName", "action",
  "entityType", "entityId", "agentId", "runId", "responsibleUserId", "createdAt"]);

function onlyFields<T extends object>(row: T, shown: ReadonlySet<string>): Partial<T> {
  return Object.fromEntries(Object.entries(row).filter(([field]) => shown.has(field))) as Partial<T>;
}

function withoutRunContent<T extends object>(row: T): T {
  const execution = (row as { execution?: object | null }).execution;
  return {
    ...onlyFields(row, SHOWN_RUN_FIELDS),
    ...(execution === undefined ? {} : { execution: execution && { ...onlyFields(execution, SHOWN_EXECUTION_FIELDS), nextAction: null } }),
  } as T;
}

/** Leaves only the safe fields of runs that used Google Workspace, and keeps the rows. */
export async function withoutGoogleRunContentForSupportSession<T extends object>(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  companyId: string,
  rows: T[],
  runIdOf: (row: T) => string | null | undefined,
): Promise<T[]> {
  const hidden = await runsHiddenFromSupportSession(db, actor, companyId, rows.map(runIdOf));
  if (hidden.size === 0) return rows;
  return rows.map((row) => hidden.has(runIdOf(row) ?? "") ? withoutRunContent(row) : row);
}

/** The same for the active run that each row of a task list carries. */
export async function withoutGoogleActiveRunsForSupportSession<T extends { activeRun?: { id: string } | null }>(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  companyId: string,
  tasks: T[],
): Promise<T[]> {
  const hidden = await runsHiddenFromSupportSession(db, actor, companyId, tasks.map((task) => task.activeRun?.id));
  if (hidden.size === 0) return tasks;
  return tasks.map((task) => task.activeRun && hidden.has(task.activeRun.id) ? { ...task, activeRun: withoutRunContent(task.activeRun) } : task);
}

/**
 * Session and state rows outlive the run that they point to: a goal, a saved
 * error or a session can come from an earlier run, or be saved before any run
 * is named. No pointer proves where their text came from, so a support session
 * only ever sees the safe fields. The text of a readable run is on the run.
 */
export function withoutSavedRunTextForSupportSession<T extends object>(actor: SupportSessionActor, row: T): T {
  return isCloudSupportSession(actor) ? withoutRunContent(row) : row;
}

/** The same for an agent's own error text, which names no run. The status stays. */
export function withoutAgentErrorForSupportSession<T extends { errorReason?: string | null }>(actor: SupportSessionActor, agent: T): T {
  return isCloudSupportSession(actor) && agent.errorReason ? { ...agent, errorReason: null } : agent;
}

const HIDDEN_TEXT = "Not shown in a Paperclip support session.";

/** A session goal's own words, which a run writes before and after any run is named. Its status and usage stay. */
export function withoutGoalTextForSupportSession<T extends { goal: { objective: string; lastReason: string | null } | null }>(actor: SupportSessionActor, projection: T): T {
  if (!isCloudSupportSession(actor) || !projection.goal) return projection;
  return { ...projection, goal: { ...projection.goal, objective: HIDDEN_TEXT, lastReason: null } };
}

/** The free text of a recovery action, which can quote the failed run. Its cause, status and owner stay. */
export function withoutRecoveryTextForSupportSession<T extends { nextAction: string; resolutionNote?: string | null; evidence: unknown } | null | undefined>(actor: SupportSessionActor, action: T): T {
  return isCloudSupportSession(actor) && action ? { ...action, nextAction: HIDDEN_TEXT, resolutionNote: null, evidence: {} } : action;
}

/** The progress that a finished run reported, which can quote its work. */
export function withoutHandoffTextForSupportSession<T extends { detectedProgressSummary: string | null }>(actor: SupportSessionActor, states: Map<string, T>): Map<string, T> {
  if (!isCloudSupportSession(actor)) return states;
  return new Map([...states].map(([id, state]) => [id, { ...state, detectedProgressSummary: null }]));
}

/** Why a lease failed, which is often the error of the run that held it. */
export function withoutLeaseErrorForSupportSession<T extends { failureReason?: string | null }>(actor: SupportSessionActor, lease: T): T {
  return isCloudSupportSession(actor) && lease.failureReason ? { ...lease, failureReason: null } : lease;
}

/** The words of a commentary entry that a run which used Google Workspace wrote. The entry stays. */
export async function withoutGoogleCommentaryForSupportSession<T extends { runId: string; preview: string; body?: string }>(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  companyId: string,
  entries: T[],
): Promise<T[]> {
  const hidden = await runsHiddenFromSupportSession(db, actor, companyId, entries.map((entry) => entry.runId));
  if (hidden.size === 0) return entries;
  return entries.map((entry) => hidden.has(entry.runId)
    ? { ...entry, preview: HIDDEN_TEXT, ...(entry.body === undefined ? {} : { body: HIDDEN_TEXT }) } : entry);
}

/** Removes the app views and call progress of Google Workspace connections, and of the runs that used them. */
export async function withoutGoogleToolRowsForSupportSession<T extends { runId: string | null; connectionId?: string | null }>(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  companyId: string,
  rows: T[],
): Promise<T[]> {
  if (!isCloudSupportSession(actor) || rows.length === 0) return rows;
  const [runs, google] = await Promise.all([
    runsHiddenFromSupportSession(db, actor, companyId, rows.map((row) => row.runId)),
    googleConnectionIdsAmong(db, companyId, rows.map((row) => row.connectionId)),
  ]);
  return rows.filter((row) => !runs.has(row.runId ?? "") && !google.has(row.connectionId ?? ""));
}

/** The only fields that a support session sees of a workspace operation that it may not read. */
export const SHOWN_OPERATION_FIELDS: ReadonlySet<string> = new Set(["id", "companyId", "executionWorkspaceId", "heartbeatRunId", "issueId",
  "phase", "status", "exitCode", "logBytes", "logCompressed", "startedAt", "finishedAt", "createdAt", "updatedAt"]);

type OperationSource = { id: string; heartbeatRunId: string | null; metadata: Record<string, unknown> | null };

/** The operations that carry the work of a run that used Google Workspace, or that name no run at all. */
export async function operationsHiddenFromSupportSession(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  companyId: string,
  operations: readonly OperationSource[],
): Promise<Set<string>> {
  if (!isCloudSupportSession(actor)) return new Set();
  // A shared operation also names the other runs whose work it carries.
  const runIds = (operation: OperationSource) => [...(operation.heartbeatRunId ? [operation.heartbeatRunId] : []),
    ...Object.keys((operation.metadata?._runPrivacySources as Record<string, unknown> | null | undefined) ?? {})];
  const hidden = await runsHiddenFromSupportSession(db, actor, companyId, operations.flatMap(runIds));
  return new Set(operations.filter((operation) => {
    const sources = runIds(operation);
    return sources.length === 0 || sources.some((id) => hidden.has(id));
  }).map((operation) => operation.id));
}

/** Leaves only the safe fields of those operations, and keeps the rows. */
export async function withoutGoogleOperationsForSupportSession<T extends OperationSource>(
  db: Pick<Db, "select">,
  actor: SupportSessionActor,
  companyId: string,
  operations: T[],
): Promise<T[]> {
  const hidden = await operationsHiddenFromSupportSession(db, actor, companyId, operations);
  if (hidden.size === 0) return operations;
  return operations.map((operation) => hidden.has(operation.id) ? onlyFields(operation, SHOWN_OPERATION_FIELDS) as T : operation);
}

/**
 * Leaves only who did what and when of an activity entry that can quote a
 * Google Workspace call: its details can hold the call's arguments and result,
 * and an audit entry can quote the comment it is about. An entry is shown in
 * full only when its source is known: a run that did not use Google, a
 * connection that is not Google, or a person's own action. Anything in it that
 * names a hidden run, a skill test's task, or a Google connection or call, hides it.
 */
export async function withoutGoogleActivityDetailsForSupportSession<T extends {
  runId: string | null;
  actorType: string;
  entityId: string;
  action: string;
  details?: unknown;
}>(db: Pick<Db, "select">, actor: SupportSessionActor, companyId: string, rows: T[]): Promise<T[]> {
  if (!isCloudSupportSession(actor) || rows.length === 0) return rows;
  const named = rows.map((row) => [...new Set([row.runId, row.entityId, JSON.stringify([row.details, (row as { entity?: unknown }).entity])]
    .flatMap((value) => value?.toLowerCase().match(UUID_PATTERN) ?? []))]);
  const ids = [...new Set(named.flat())];
  const calls = ids.length ? await db.select({ id: toolInvocations.id, connectionId: toolInvocations.connectionId })
    .from(toolInvocations).where(and(eq(toolInvocations.companyId, companyId), inArray(toolInvocations.id, ids))) : [];
  const connectionByCall = new Map(calls.map((call) => [call.id, call.connectionId]));
  const [google, runs, connections, skillTests] = await Promise.all([
    googleConnectionIdsAmong(db, companyId, [...ids, ...connectionByCall.values()]),
    runsHiddenFromSupportSession(db, actor, companyId, ids),
    ids.length ? db.select({ id: toolConnections.id }).from(toolConnections)
      .where(and(eq(toolConnections.companyId, companyId), inArray(toolConnections.id, ids))) : [],
    ids.length ? db.select({ id: issues.id }).from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, ids), eq(issues.originKind, "skill_test"))) : [],
  ]);
  const hiddenTasks = new Set(skillTests.map((task) => task.id));
  const known = new Set(connections.map((connection) => connection.id));
  return rows.map((row, index) => {
    const sources = named[index]!;
    const isHidden = sources.some((id) => runs.has(id) || hiddenTasks.has(id) || google.has(id) || google.has(connectionByCall.get(id) ?? ""));
    const hasKnownSource = Boolean(row.runId) || sources.some((id) => known.has(id) || connectionByCall.get(id))
      || (row.actorType === "user" && !row.action.startsWith("tool"));
    return isHidden || !hasKnownSource ? withoutActivityContent(row) : row;
  });
}

function withoutActivityContent<T extends object>(row: T): T {
  const entity = (row as { entity?: { issue?: unknown; document?: unknown } | null }).entity;
  return {
    ...onlyFields(row, SHOWN_ACTIVITY_FIELDS),
    details: null,
    ...(entity === undefined ? {} : { entity: entity && { issue: entity.issue ?? null, comment: null, document: entity.document ?? null } }),
  } as T;
}

const UUID_PATTERN = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** The parts of a run that hold what it read or wrote. */
const RUN_CONTENT_FIELDS = ["resultJson", "stdoutExcerpt", "stderrExcerpt", "contextSnapshot"];

/**
 * The backstop behind the masking of each read. It finds the known shapes that
 * hold saved run text anywhere in an answer, so a copy nested in another
 * record is hidden too. It knows records by their fields, so it cannot see run
 * text that was copied into an unrelated string.
 */
export async function withoutNestedRunText(
  db: Pick<Db, "select">,
  actor: SupportSessionActor & { companyIds?: string[] },
  answer: unknown,
): Promise<unknown> {
  if (!isCloudSupportSession(actor) || !answer || typeof answer !== "object") return answer;
  const copy: unknown = JSON.parse(JSON.stringify(answer));
  const runs: { row: Record<string, unknown>; runId: string | null }[] = [];
  const clear = (row: Record<string, unknown>, fields: string[]) => {
    for (const field of fields) if (row[field] != null) row[field] = null;
  };
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    // A recovery action, what blocks an execution, or an execution, which repeats its recovery action.
    if (typeof row.nextAction === "string" && ["cause", "evidence", "phase"].some((field) => field in row)) {
      row.nextAction = "phase" in row ? null : HIDDEN_TEXT;
      clear(row, ["resolutionNote", "runError"]);
      if (row.evidence) row.evidence = {};
    }
    if (typeof row.objective === "string" && "lastReason" in row) Object.assign(row, { objective: HIDDEN_TEXT, lastReason: null });
    if ("sessionParamsJson" in row || "stateJson" in row || "goalJson" in row) clear(row, ["sessionParamsJson", "stateJson", "goalJson", "lastError"]);
    if ("errorReason" in row && "adapterType" in row) clear(row, ["errorReason"]);
    clear(row, ["detectedProgressSummary"]);
    if ("outputSnapshot" in row) clear(row, ["outputSnapshot", "outputBody", "error"]);
    if (RUN_CONTENT_FIELDS.some((field) => row[field] != null)) {
      const runId = "heartbeatRunId" in row ? row.heartbeatRunId : row.runId ?? row.id;
      runs.push({ row, runId: typeof runId === "string" ? runId : null });
    }
    Object.values(row).forEach(visit);
  };
  visit(copy);
  const hidden = new Set<string>();
  for (const companyId of runs.length ? actor.companyIds ?? [] : []) {
    for (const id of await runsHiddenFromSupportSession(db, actor, companyId, runs.map((run) => run.runId))) hidden.add(id);
  }
  for (const { row, runId } of runs) {
    if (!runId || !actor.companyIds?.length || hidden.has(runId)) clear(row, [...RUN_CONTENT_FIELDS, "error", "nextAction", "livenessReason"]);
  }
  return copy;
}

import { and, eq, inArray, sql } from "drizzle-orm";
import { agentRuntimeState, toolConnections, toolInvocations, type Db } from "@paperclipai/db";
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

type ActorLike = { type?: string; source?: string; supportSession?: boolean } | undefined;

export function isCloudSupportSession(actor: ActorLike): boolean {
  return actor?.type === "board" && actor.source === "cloud_tenant" && actor.supportSession === true;
}

export function supportSessionGoogleDataRestricted() {
  return forbidden(
    "Paperclip support sessions can't open or use this workspace's Google data. The workspace owner can.",
    { code: SUPPORT_SESSION_GOOGLE_DATA_CODE },
  );
}

export const SUPPORT_SESSION_CREDENTIALS_CODE = "support_session_credentials_restricted";

/**
 * A support session must not mint credentials that outlive it or drop its
 * marker: API keys, CLI access, agent keys and invites would all act as the
 * owner without the support restrictions.
 */
export function assertSupportSessionMayMintCredentials(actor: ActorLike) {
  if (!isCloudSupportSession(actor)) return;
  throw forbidden(
    "Paperclip support sessions can't create keys, CLI access or invites in this workspace. The workspace owner can.",
    { code: SUPPORT_SESSION_CREDENTIALS_CODE },
  );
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
  actor: ActorLike,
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
  actor: ActorLike,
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
  actor: ActorLike,
  run: { id: string; companyId: string },
): Promise<void> {
  if (!isCloudSupportSession(actor)) return;
  const hidden = await runsHiddenFromSupportSession(db, actor, run.companyId, [run.id]);
  if (hidden.has(run.id)) throw supportSessionGoogleDataRestricted();
}

/** The runs in `runIds` whose content a support session must not see. Empty for every other actor, without a query. */
export async function runsHiddenFromSupportSession(
  db: Pick<Db, "select">,
  actor: ActorLike,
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
  "continuationAttempt", "scheduledRetryAttempt", "outputSilence",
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
  actor: ActorLike,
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
  actor: ActorLike,
  companyId: string,
  tasks: T[],
): Promise<T[]> {
  const hidden = await runsHiddenFromSupportSession(db, actor, companyId, tasks.map((task) => task.activeRun?.id));
  if (hidden.size === 0) return tasks;
  return tasks.map((task) => task.activeRun && hidden.has(task.activeRun.id) ? { ...task, activeRun: withoutRunContent(task.activeRun) } : task);
}

/** Clears an agent's error text when it quotes a run that a support session may not read. */
export async function withoutGoogleAgentErrorsForSupportSession<T extends { id: string; errorReason?: string | null }>(
  db: Pick<Db, "select">,
  actor: ActorLike,
  companyId: string,
  rows: T[],
): Promise<T[]> {
  const failed = isCloudSupportSession(actor) ? rows.filter((row) => row.errorReason) : [];
  if (failed.length === 0) return rows;
  const states = await db.select({ agentId: agentRuntimeState.agentId, runId: agentRuntimeState.lastRunId }).from(agentRuntimeState)
    .where(and(eq(agentRuntimeState.companyId, companyId), inArray(agentRuntimeState.agentId, failed.map((row) => row.id))));
  const hidden = await runsHiddenFromSupportSession(db, actor, companyId, states.map((state) => state.runId));
  const quoting = new Set(states.flatMap((state) => state.runId && hidden.has(state.runId) ? [state.agentId] : []));
  return rows.map((row) => quoting.has(row.id) ? { ...row, errorReason: null } : row);
}

/** Drops workspace operations that belong to a run that used Google Workspace. */
export async function withoutGoogleOperationsForSupportSession<T extends {
  heartbeatRunId: string | null;
  metadata: Record<string, unknown> | null;
}>(db: Pick<Db, "select">, actor: ActorLike, companyId: string, operations: T[]): Promise<T[]> {
  if (!isCloudSupportSession(actor)) return operations;
  // A shared operation also names the other runs whose work it carries.
  const runIds = (operation: T) => [operation.heartbeatRunId,
    ...Object.keys((operation.metadata?._runPrivacySources as Record<string, unknown> | null | undefined) ?? {})];
  const hidden = await runsHiddenFromSupportSession(db, actor, companyId, operations.flatMap(runIds));
  return operations.filter((operation) => !runIds(operation).some((id) => id && hidden.has(id)));
}

/**
 * Leaves only who did what and when of an activity entry that a Google
 * Workspace call or its run recorded. Its details can quote the call's
 * arguments and result, and an audit entry can quote the comment it is about.
 */
export async function withoutGoogleActivityDetailsForSupportSession<T extends {
  runId: string | null;
  action: string;
  details?: unknown;
}>(db: Pick<Db, "select">, actor: ActorLike, companyId: string, rows: T[]): Promise<T[]> {
  if (!isCloudSupportSession(actor) || rows.length === 0) return rows;
  const detail = (row: T, key: string) => {
    const value = (row.details as Record<string, unknown> | null | undefined)?.[key];
    return typeof value === "string" && UUID_PATTERN.test(value) ? value : null;
  };
  const invocationIds = [...new Set(rows.flatMap((row) => detail(row, "invocationId") ?? []))];
  const calls = invocationIds.length ? await db.select({ id: toolInvocations.id, connectionId: toolInvocations.connectionId })
    .from(toolInvocations).where(and(eq(toolInvocations.companyId, companyId), inArray(toolInvocations.id, invocationIds))) : [];
  const connectionByCall = new Map(calls.map((call) => [call.id, call.connectionId]));
  const connectionOf = (row: T) => detail(row, "connectionId") ?? connectionByCall.get(detail(row, "invocationId") ?? "");
  const [google, runs] = await Promise.all([
    googleConnectionIdsAmong(db, companyId, rows.map(connectionOf)),
    runsHiddenFromSupportSession(db, actor, companyId, rows.map((row) => row.runId)),
  ]);
  return rows.map((row) => google.has(connectionOf(row) ?? "") || (row.runId && runs.has(row.runId)) ? withoutActivityContent(row) : row);
}

function withoutActivityContent<T extends object>(row: T): T {
  const entity = (row as { entity?: { issue?: unknown; document?: unknown } | null }).entity;
  return {
    ...onlyFields(row, SHOWN_ACTIVITY_FIELDS),
    details: null,
    ...(entity === undefined ? {} : { entity: entity && { issue: entity.issue ?? null, comment: null, document: entity.document ?? null } }),
  } as T;
}

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { agentRuntimeState, heartbeatRuns, runIdentityContexts, toolConnections, toolInvocations, type Db } from "@paperclipai/db";
import { isGoogleWorkspaceSourceTemplateKey } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { googleConnectionIdsSql } from "./tool-access/connections/google-technical-information.js";
import { runsSharingGoogleSession, runsThatUsedGoogleWorkspace, sessionRunsThatUsedGoogleWorkspace } from "./tool-access/connections/google-content-retention.js";

/**
 * A Paperclip staff member can enter a Cloud workspace as its owner through
 * Cloud's audited admin support login. Cloud marks that session, and while it
 * is marked the server keeps the owner's Google Workspace data out of reach:
 * no Google connector calls, no Google connection details or grants, and no
 * Google-derived content (tool previews, run transcripts and logs). The same
 * limits follow every run the session starts. Everything else stays available,
 * so support can still diagnose the workspace.
 */
export const SUPPORT_SESSION_GOOGLE_DATA_CODE = "support_session_google_data_restricted";

type ActorLike = { type?: string; source?: string; supportSession?: boolean } | undefined;

export function isCloudSupportSession(actor: ActorLike): boolean {
  if (actor?.supportSession !== true) return false;
  // An agent acts for the support session that its run came from.
  return (actor.type === "board" && actor.source === "cloud_tenant") || actor.type === "agent";
}

export function supportSessionGoogleDataRestricted() {
  return forbidden(
    "Paperclip support sessions can't open or use this workspace's Google data. The workspace owner can.",
    { code: SUPPORT_SESSION_GOOGLE_DATA_CODE },
  );
}

/** The same refusal inside a run that a support session started. */
export function supportRunGoogleDataRestricted() {
  return forbidden(
    "This work was started from a Paperclip support session, so it can't use this workspace's Google data. "
      + "The workspace owner can send a message on the task to continue with Google.",
    { code: SUPPORT_SESSION_GOOGLE_DATA_CODE },
  );
}

/**
 * Whether a run may use a connection. Only a run that came from a support
 * session is limited, and only for Google Workspace. `supportSession` is the
 * origin of an identity the caller already captured; without one the run's
 * saved identities answer. A run saved before origins were recorded has no
 * marker and keeps its access.
 */
export async function runMayUseConnection(
  db: Pick<Db, "select">,
  run: { companyId: string; runId: string | null; supportSession?: boolean },
  connection: Pick<typeof toolConnections.$inferSelect, "id" | "config" | "transportConfig">,
): Promise<boolean> {
  if (!run.runId || run.supportSession === false) return true;
  const key = connection.config?.sourceTemplateKey ?? connection.transportConfig?.sourceTemplateKey;
  if (typeof key === "string" && key && !isGoogleWorkspaceSourceTemplateKey(key)
    && !(connection.config?.oauth as { connectorProfile?: unknown } | undefined)?.connectorProfile) return true;
  if (run.supportSession !== true) {
    const [marked] = await db.select({ id: runIdentityContexts.id }).from(runIdentityContexts).where(and(
      eq(runIdentityContexts.companyId, run.companyId), eq(runIdentityContexts.runId, run.runId),
      eq(runIdentityContexts.supportSession, true),
    )).limit(1);
    if (!marked) return true;
  }
  return (await googleConnectionIdsAmong(db, run.companyId, [connection.id])).size === 0;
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

/**
 * Support can see that Google is connected, never Google's own words about the
 * owner's account. An agent in support work reads the same limited rows.
 */
export async function withoutGoogleConnectionErrorsForSupportSession<T extends { id: string; healthMessage?: string | null; lastError?: string | null }>(
  db: Pick<Db, "select">,
  actor: ActorLike,
  companyId: string,
  connections: T[],
): Promise<T[]> {
  if (!isCloudSupportSession(actor)) return connections;
  const google = await googleConnectionIdsAmong(db, companyId, connections.map(connection => connection.id));
  return connections.map(connection => google.has(connection.id) ? { ...connection, healthMessage: null, lastError: null } : connection);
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

/** The runs in `runIds` whose content a support session must not see. Empty for every other actor. */
export async function runsHiddenFromSupportSession(
  db: Pick<Db, "select">,
  actor: ActorLike,
  companyId: string,
  runIds: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  if (!isCloudSupportSession(actor)) return new Set();
  return runsHoldingGoogleData(db, companyId, runIds);
}

/** The runs whose content can hold Google data. */
export async function runsHoldingGoogleData(
  db: Pick<Db, "select">,
  companyId: string,
  runIds: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const used = [...await runsThatUsedGoogleWorkspace(db, companyId, [...new Set(runIds.filter((id): id is string => Boolean(id)))])];
  const refused = await refusedRuns(db, companyId, used);
  const held = new Set(used.filter((id) => !refused.has(id)));
  // A run that was refused Google itself can still continue a provider session in which another run read it.
  for (const id of await runsSharingGoogleSession(db, companyId, [...refused], (run) => sql`not ${wasRefusedGoogle(run)}`)) held.add(id);
  return held;
}

/** Whether a provider session can remember Google data. */
export async function sessionHoldsGoogleData(...args: Parameters<typeof sessionRunsThatUsedGoogleWorkspace>): Promise<boolean> {
  const [db, input] = args;
  const used = [...await sessionRunsThatUsedGoogleWorkspace(db, input)];
  return (await refusedRuns(db, input.companyId, used)).size < used.length;
}

/**
 * A run that asked for Google data and never got any. Refused calls are
 * recorded too, so a call alone does not mean that the run holds data. All of
 * these must be true: the run was support work for its whole life, it was not
 * handed the result of a reviewed call, and each of its calls was refused.
 */
const wasRefusedGoogle = (run: SQL) => sql`(${run}.context_snapshot -> 'toolActionRequestIds' is null
  and exists (select 1 from run_identity_contexts c where c.run_id = ${run}.id)
  and not exists (select 1 from run_identity_contexts c where c.run_id = ${run}.id and not c.support_session)
  and not exists (select 1 from tool_invocations i where i.company_id = ${run}.company_id and i.run_id = ${run}.id
    and i.connection_id in ${googleConnectionIdsSql()} and i.status <> 'denied'
    and i.error_code is distinct from ${SUPPORT_SESSION_GOOGLE_DATA_CODE}))`;

async function refusedRuns(db: Pick<Db, "select">, companyId: string, runIds: string[]): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const rows = await db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, runIds), wasRefusedGoogle(sql.raw("heartbeat_runs"))));
  return new Set(rows.map((row) => row.runId));
}

/** Run fields that quote what the run did. Status, timing and usage stay, so support can still diagnose. */
const RUN_CONTENT_FIELDS = ["workPreview", "resultJson", "error", "failureCause", "livenessReason", "nextAction",
  "currentStatusMessage", "lastAssistantSnippet", "retryExhaustedReason", "lastError", "contextSnapshot", "stdoutExcerpt", "stderrExcerpt"] as const;

function withoutRunContent<T extends object>(row: T): T {
  const hidden = { ...row } as Record<string, unknown>;
  for (const field of RUN_CONTENT_FIELDS) if (field in hidden) hidden[field] = null;
  const execution = hidden.execution;
  if (execution && typeof execution === "object") hidden.execution = { ...execution, nextAction: null };
  return hidden as T;
}

/** Clears the content of runs that used Google Workspace, and keeps the rows. */
export async function withoutGoogleRunContentForSupportSession<T extends object>(
  db: Pick<Db, "select">,
  actor: ActorLike,
  companyId: string,
  rows: T[],
  runIdOf: (row: T) => string | null | undefined,
): Promise<T[]> {
  const hidden = await runsHiddenFromSupportSession(db, actor, companyId, rows.map(runIdOf));
  if (hidden.size === 0) return rows;
  return rows.map(row => hidden.has(runIdOf(row) ?? "") ? withoutRunContent(row) : row);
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
  return operations.filter(operation => !runIds(operation).some(id => id && hidden.has(id)));
}

/**
 * Clears activity details that quote a Google Workspace call: its arguments,
 * its result, and anything else its run recorded. The entry itself stays.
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
  const invocationIds = [...new Set(rows.flatMap(row => detail(row, "invocationId") ?? []))];
  const calls = invocationIds.length ? await db.select({ id: toolInvocations.id, connectionId: toolInvocations.connectionId })
    .from(toolInvocations).where(and(eq(toolInvocations.companyId, companyId), inArray(toolInvocations.id, invocationIds))) : [];
  const connectionByCall = new Map(calls.map(call => [call.id, call.connectionId]));
  const connectionOf = (row: T) => detail(row, "connectionId") ?? connectionByCall.get(detail(row, "invocationId") ?? "");
  const [google, runs] = await Promise.all([
    googleConnectionIdsAmong(db, companyId, rows.map(connectionOf)),
    runsHiddenFromSupportSession(db, actor, companyId, rows.map(row => row.runId)),
  ]);
  return rows.map(row => google.has(connectionOf(row) ?? "") || (row.runId && runs.has(row.runId)) ? { ...row, details: null } : row);
}

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

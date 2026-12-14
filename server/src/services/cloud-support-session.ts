import { and, eq, inArray, sql } from "drizzle-orm";
import { toolConnections, type Db } from "@paperclipai/db";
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
  const used = await runsThatUsedGoogleWorkspace(db, run.companyId, [run.id]);
  if (used.has(run.id)) throw supportSessionGoogleDataRestricted();
}

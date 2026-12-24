import { and, asc, eq, inArray, isNull, lte, ne, sql, type SQL } from "drizzle-orm";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import {
  companies,
  companySecrets,
  companySecretVersions,
  connectionGrants,
  googlePendingRevocations,
  toolAccessAuditEvents,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import type { ManagedGoogleRevocationOutcome } from "@paperclipai/shared";
import { isGoogleWorkspaceConnectionConfig, isGoogleWorkspaceSourceTemplateKey } from "@paperclipai/shared";
import { badRequest } from "../../../errors.js";
import { inUuidArray } from "../../../database-id-filter.js";
import { logger } from "../../../middleware/logger.js";
import { createLocalEncryptedCipher } from "../../../secrets/local-encrypted-provider.js";
import { logActivity } from "../../activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../delivery-work-notifications.js";
import { isPaperclipCloudConnectorStrategy, LEGACY_OAUTH_BROKER_ID, PaperclipCloudConnectorError, type PaperclipCloudConnector } from "../../oauth-broker-types.js";
import * as remoteHttpFetch from "../../remote-http-fetch.js";
import { managedConnectorConsentSubject, managedConnectorProfile } from "../oauth/client-settings.js";
import { oauthConfig } from "../oauth/metadata.js";
import { deleteGoogleContentWhenAccessEnds, isGoogleWorkspaceConnection } from "./google-content-retention.js";

export const GOOGLE_REVOCATION_FIRST_RETRY_MS = 60_000;
export const GOOGLE_REVOCATION_MAX_RETRY_MS = 6 * 60 * 60_000;
export const GOOGLE_REVOCATION_LIFETIME_MS = 30 * 24 * 60 * 60_000;
export const GOOGLE_REVOCATION_LEASE_MS = 2 * 60_000;
export const DIRECT_GOOGLE_REVOCATION_PROFILE = "direct_oauth";
export const GOOGLE_OAUTH_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const GOOGLE_REVOCATION_TIMEOUT_MS = 15_000;
const GOOGLE_REVOCATION_BATCH = 20;
const GOOGLE_OAUTH_HOSTS = new Set(["oauth2.googleapis.com", "accounts.google.com"]);

export type GoogleConnectionRevocationTarget =
  | { mode: "managed"; profile: string }
  | { mode: "direct"; profile: typeof DIRECT_GOOGLE_REVOCATION_PROFILE };

export function isDirectGoogleRevocationProfile(profile: string): boolean {
  return profile === DIRECT_GOOGLE_REVOCATION_PROFILE;
}

function hasGoogleOAuthEndpoint(oauth: Record<string, unknown>): boolean {
  for (const field of ["tokenUrl", "authorizationUrl", "issuer", "revocationUrl", "metadataUrl"] as const) {
    const raw = oauth[field];
    if (typeof raw !== "string" || !raw.trim()) continue;
    try {
      if (GOOGLE_OAUTH_HOSTS.has(new URL(raw).hostname.toLowerCase())) return true;
    } catch {}
  }
  return false;
}

export async function resolveGoogleConnectionRevocationTarget(
  db: Pick<Db, "select">,
  connection: Pick<typeof toolConnections.$inferSelect, "id" | "companyId" | "authKind" | "config"> & {
    connectionPurpose?: string;
    transportConfig?: Record<string, unknown>;
    applicationId?: string;
  },
): Promise<GoogleConnectionRevocationTarget | null> {
  if (connection.authKind !== "oauth" || connection.connectionPurpose === "ai") {
    return null;
  }
  const oauth = oauthConfig(connection);
  if (isPaperclipCloudConnectorStrategy(oauth.strategy)) {
    const profile = managedConnectorProfile(typeof oauth.connectorProfile === "string" ? oauth.connectorProfile : undefined);
    return profile?.provider === "google" ? { mode: "managed", profile: profile.id } : null;
  }
  const provider = typeof oauth.provider === "string" ? oauth.provider.trim() : "";
  if (
    isGoogleWorkspaceConnectionConfig(connection.config, connection.transportConfig)
    || provider.toLowerCase() === "google"
    || isGoogleWorkspaceSourceTemplateKey(provider)
    || hasGoogleOAuthEndpoint(oauth)
  ) {
    return { mode: "direct", profile: DIRECT_GOOGLE_REVOCATION_PROFILE };
  }
  if (typeof connection.applicationId === "string" && connection.applicationId.length > 0) {
    try {
      if (await isGoogleWorkspaceConnection(db, connection)) {
        return { mode: "direct", profile: DIRECT_GOOGLE_REVOCATION_PROFILE };
      }
    } catch {}
  }
  return null;
}

export function selectGoogleGrantRevocationSecretRef<
  Ref extends { secretId: string; configPath: string; versionSelector?: unknown },
>(
  grant: { credentialSecretRefs?: readonly Ref[] | null },
  mode: "managed" | "direct",
): Ref | null {
  const refs = grant.credentialSecretRefs ?? [];
  const refreshRef = refs.find((ref) => ref.configPath === "oauth.refresh_token");
  if (refreshRef) return refreshRef;
  return mode === "direct" ? (refs.find((ref) => ref.configPath === "oauth.access_token") ?? null) : null;
}

export function resolveGoogleGrantRevocationSubject(
  grant: {
    kind: string;
    subjectUserId: string | null;
    subjectAgentId: string | null;
    providerTenant?: { externalId?: unknown; oauth?: { brokerId?: unknown } | null } | null;
  },
  oauth: Record<string, unknown>,
  companyId: string,
  mode: "managed" | "direct",
): string | null {
  const subject = managedConnectorConsentSubject(grant, oauth);
  if (subject) return subject;
  if (mode === "managed") return null;
  return grant.subjectUserId || (grant.subjectAgentId ? `agent:${grant.subjectAgentId}` : null) || companyId;
}

function isGoogleInvalidTokenBody(bodyText: string): boolean {
  const trimmed = bodyText.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown };
    if (typeof parsed?.error === "string") {
      return parsed.error.toLowerCase() === "invalid_token";
    }
  } catch {}
  return /\binvalid_token\b/i.test(trimmed);
}

export async function revokeDirectGoogleToken(
  token: string,
  timeoutMs: number,
): Promise<ManagedGoogleRevocationOutcome> {
  if (timeoutMs <= 0) return "provider_revocation_failed";
  const boundedTimeoutMs = Math.max(1, timeoutMs);
  try {
    const response = await remoteHttpFetch.guardedRemoteHttpFetch(
      GOOGLE_OAUTH_REVOKE_URL,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ token }).toString(),
        signal: AbortSignal.timeout(boundedTimeoutMs),
      },
      {
        allowPrivateNetwork: false,
        connectTimeoutMs: Math.min(boundedTimeoutMs, 10_000),
        responseTimeoutMs: boundedTimeoutMs,
        error: (message, code) => badRequest(message, { code }),
      },
    );
    if (response.status === 200) return "revoked";
    if (response.status === 400) {
      const bodyText = await response.text().catch(() => "");
      return isGoogleInvalidTokenBody(bodyText) ? "revoked" : "revocation_not_available";
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      return "provider_revocation_failed";
    }
    return "revocation_not_available";
  } catch {
    return "provider_revocation_failed";
  }
}

export type GoogleRevocationReason = typeof googlePendingRevocations.$inferSelect["reason"];
type PendingRow = typeof googlePendingRevocations.$inferSelect;
type RetryResult = "ended" | "other_connections_remain" | "not_ended" | "gave_up";

const RETRYABLE_OUTCOMES: ReadonlySet<ManagedGoogleRevocationOutcome> = new Set([
  "provider_revocation_failed",
  "revocation_in_progress",
  "broker_unavailable",
  "broker_error",
  "unexpected_error",
]);

export function isRetryableGoogleRevocationOutcome(outcome: ManagedGoogleRevocationOutcome): boolean {
  return RETRYABLE_OUTCOMES.has(outcome);
}

export function googleRevocationRetryDelayMs(attempts: number): number {
  return Math.min(GOOGLE_REVOCATION_FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), GOOGLE_REVOCATION_MAX_RETRY_MS);
}

export function googleRevocationOutcomeForError(error: unknown): ManagedGoogleRevocationOutcome {
  if (!(error instanceof PaperclipCloudConnectorError)) return "broker_error";
  if (error.code === "CONNECTOR_UNAVAILABLE") return "broker_unavailable";
  if (error.status === 409 && error.brokerReason === "REVOCATION_NOT_AVAILABLE") return "revocation_not_available";
  return "broker_error";
}

async function insertFromSecret(tx: Db, input: {
  companyId: string;
  connectionId: string | null;
  grantId: string | null;
  subject: string;
  profile: string;
  secretId: string;
  version: number;
  reason: GoogleRevocationReason;
  brokerId?: string;
  nextAttemptAt: Date;
  now: Date;
}): Promise<string | null> {
  const giveUpAt = new Date(input.now.getTime() + GOOGLE_REVOCATION_LIFETIME_MS);
  const persistedBrokerId = isDirectGoogleRevocationProfile(input.profile)
    ? undefined
    : (typeof input.brokerId === "string" && input.brokerId.length > 0
        ? input.brokerId
        : LEGACY_OAUTH_BROKER_ID);
  const tokenMaterialSql = persistedBrokerId
    ? sql`version.material || ${JSON.stringify({ brokerId: persistedBrokerId })}::jsonb`
    : sql`version.material`;
  const [row] = await tx.execute<{ id: string }>(sql`
    insert into ${googlePendingRevocations} as pending
      (company_id, connection_id, grant_id, source_secret_id, subject, profile, token_material, token_sha256, reason, next_attempt_at, give_up_at, created_at, updated_at)
    select secret.company_id, ${input.connectionId}::uuid, ${input.grantId}::uuid, secret.id, ${input.subject}::text, ${input.profile}::text,
      ${tokenMaterialSql}, version.value_sha256, ${input.reason}::text, ${input.nextAttemptAt.toISOString()}::timestamptz,
      ${giveUpAt.toISOString()}::timestamptz, ${input.now.toISOString()}::timestamptz, ${input.now.toISOString()}::timestamptz
    from ${companySecrets} secret
    join ${companySecretVersions} version on version.secret_id = secret.id and version.version = ${input.version}::integer
    where secret.id = ${input.secretId}::uuid and secret.company_id = ${input.companyId}::uuid
      and secret.provider = 'local_encrypted' and secret.deleted_at is null
    on conflict (company_id, token_sha256) do update set updated_at = excluded.updated_at,
      reason = case when excluded.reason = 'instance_removed' then excluded.reason else pending.reason end
    returning id`);
  return row?.id ?? null;
}

export async function queueGoogleRevocationFromSecret(db: Db, input: {
  companyId: string;
  connectionId: string;
  grantId: string;
  subject: string;
  profile: string;
  secretId: string;
  version: number;
  reason: GoogleRevocationReason;
  brokerId?: string;
  now?: Date;
}): Promise<string | null> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.googlePendingRevocation);
    return insertFromSecret(tx as unknown as Db, {
      ...input, nextAttemptAt: new Date(now.getTime() + GOOGLE_REVOCATION_LEASE_MS), now,
    });
  });
}

export async function tokenInLiveUse(db: Db, companyId: string, tokenSha256: string): Promise<boolean> {
  const selectedVersion = sql`case when ref.value->>'versionSelector' ~ '^[0-9]+$' then (ref.value->>'versionSelector')::integer else secret.latest_version end`;
  const usesToken = (refs: SQL) => sql`exists (
    select 1 from jsonb_array_elements(${refs}) ref
    join ${companySecrets} secret on secret.id::text = ref.value->>'secretId'
      and secret.company_id = ${companyId}::uuid and secret.deleted_at is null and secret.status <> 'deleted'
    join ${companySecretVersions} version on version.secret_id = secret.id and version.version = ${selectedVersion}
    where version.value_sha256 = ${tokenSha256})`;
  const rows = await db.execute<{ held: boolean }>(sql`select (
    exists (select 1 from ${connectionGrants} live_grant
      where live_grant.company_id = ${companyId}::uuid and live_grant.status <> 'revoked'
        and ${usesToken(sql`live_grant.credential_secret_refs`)})
    or exists (select 1 from ${toolConnections} live_connection
      where live_connection.company_id = ${companyId}::uuid and live_connection.status <> 'archived'
        and (${usesToken(sql`live_connection.credential_secret_refs`)} or ${usesToken(sql`live_connection.credential_refs`)}))
  ) as held`);
  return Boolean(rows[0]?.held);
}

export async function settleQueuedGoogleRevocation(db: Db, companyId: string, id: string, outcome: ManagedGoogleRevocationOutcome, now = new Date()) {
  const own = and(eq(googlePendingRevocations.id, id), eq(googlePendingRevocations.companyId, companyId));
  if (!isRetryableGoogleRevocationOutcome(outcome)) {
    await db.delete(googlePendingRevocations).where(own);
    return false;
  }
  await db.transaction(async (tx) => {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.googlePendingRevocation);
    await tx.update(googlePendingRevocations).set({
      attempts: sql`${googlePendingRevocations.attempts} + 1`,
      lastOutcome: outcome,
      nextAttemptAt: new Date(now.getTime() + GOOGLE_REVOCATION_FIRST_RETRY_MS),
      updatedAt: now,
    }).where(own);
  });
  return true;
}

export async function dropQueuedGoogleRevocation(db: Db, companyId: string, id: string) {
  await db.delete(googlePendingRevocations)
    .where(and(eq(googlePendingRevocations.id, id), eq(googlePendingRevocations.companyId, companyId)));
}

export interface RemovedInstanceRevocationScope {
  /** When set, restrict cleanup to this company (used for company-scoped third-party broker plugins). */
  companyId?: string;
  /** When set, restrict revocation and content cleanup to grants owned by these broker IDs. */
  brokerIds?: readonly string[];
}

/**
 * Queue pending Google token revocations for a company inside an open transaction.
 *
 * Callers MUST acquire `withAccountHomeSecretMutationLock(undefined, companyId)`
 * before opening `tx` so this helper's `FOR SHARE` locks on `connection_grants`
 * and `company_secrets` plus its `google_pending_revocations` upsert serialize
 * cleanly with `deleteCompany`, OAuth reconnects, and token refreshes instead of
 * deadlocking on `company_secrets` vs `google_pending_revocations`.
 */
export async function queueCompanyGoogleRevocations(
  tx: Db,
  companyId: string,
  reason: GoogleRevocationReason,
  now = new Date(),
  options: { brokerIds?: readonly string[] } = {},
) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.googlePendingRevocation);
  const connections = await tx.select().from(toolConnections)
    .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.authKind, "oauth")))
    .orderBy(asc(toolConnections.id));
  const targetsByConnectionId = new Map<string, {
    connection: typeof toolConnections.$inferSelect;
    target: GoogleConnectionRevocationTarget;
    oauth: Record<string, unknown>;
  }>();
  for (const connection of connections) {
    const target = await resolveGoogleConnectionRevocationTarget(tx, connection);
    if (!target) continue;
    if (reason === "instance_removed" && target.mode !== "managed") continue;
    targetsByConnectionId.set(connection.id, { connection, target, oauth: oauthConfig(connection) });
  }
  const queued: Array<{ secretId: string; version: number }> = [];
  if (targetsByConnectionId.size === 0) return queued;
  const seen = new Set<string>();
  // Lock matching grant rows FOR SHARE in deterministic id order before reading
  // broker bindings and secret versions. Reconnect (cloud-callback) and token
  // refresh (grant-refresh) take FOR UPDATE on the grant row before rotating the
  // refresh secret and updating providerTenant.oauth.brokerId, so holding FOR
  // SHARE on the grant (and then FOR SHARE on company_secrets) prevents cleanup
  // for a removed broker from capturing or deleting a token rotated for another
  // broker between those reads.
  const grants = await tx.select().from(connectionGrants)
    .where(and(
      eq(connectionGrants.companyId, companyId),
      inUuidArray(connectionGrants.connectionId, [...targetsByConnectionId.keys()]),
    ))
    .orderBy(asc(connectionGrants.id))
    .for("share");
  for (const grant of grants) {
    const entry = targetsByConnectionId.get(grant.connectionId);
    if (!entry) continue;
    const { connection, target, oauth } = entry;
    const rawBrokerId = grant.providerTenant?.oauth?.brokerId;
    const brokerId = target.mode === "managed"
      ? (typeof rawBrokerId === "string" && rawBrokerId.length > 0 ? rawBrokerId : LEGACY_OAUTH_BROKER_ID)
      : undefined;
    if (
      reason === "instance_removed"
      && options.brokerIds
      && (!brokerId || !options.brokerIds.includes(brokerId))
    ) {
      continue;
    }
    const tokenRef = selectGoogleGrantRevocationSecretRef(grant, target.mode);
    if (!tokenRef) continue;
    const secretId = tokenRef.secretId;
    const subject = resolveGoogleGrantRevocationSubject(grant, oauth, companyId, target.mode);
    if (!subject) continue;
    const [secret] = await tx.select({ latestVersion: companySecrets.latestVersion }).from(companySecrets)
      .where(and(eq(companySecrets.id, secretId), eq(companySecrets.companyId, companyId), isNull(companySecrets.deletedAt), ne(companySecrets.status, "deleted")))
      .for("share");
    if (!secret) continue;
    const version = typeof tokenRef.versionSelector === "number" ? tokenRef.versionSelector : secret.latestVersion;
    if (seen.has(`${secretId}:${version}`)) continue;
    seen.add(`${secretId}:${version}`);
    const id = await insertFromSecret(tx, {
      companyId, connectionId: connection.id, grantId: grant.id, subject, profile: target.profile,
      secretId, version, reason, ...(brokerId ? { brokerId } : {}), nextAttemptAt: now, now,
    });
    if (id && !queued.some((queuedEntry) => queuedEntry.secretId === secretId)) {
      queued.push({ secretId, version: secret.latestVersion });
    }
  }
  return queued;
}

export async function queueMemberGoogleRevocations(tx: Db, input: {
  companyId: string;
  grants: Array<{
    id: string;
    connectionId: string;
    kind: string;
    status: string;
    subjectUserId: string | null;
    subjectAgentId: string | null;
    providerTenant?: { externalId?: unknown; oauth?: { brokerId?: unknown } | null } | null;
    credentialSecretRefs: Array<{ secretId: string; configPath: string; versionSelector?: unknown }>;
  }>;
  deletableSecretIds: ReadonlySet<string>;
  now?: Date;
}): Promise<number> {
  if (input.grants.length === 0 || input.deletableSecretIds.size === 0) return 0;
  const now = input.now ?? new Date();
  const connectionIds = [...new Set(input.grants.map((grant) => grant.connectionId))];
  const connections = await tx.select().from(toolConnections)
    .where(and(
      eq(toolConnections.companyId, input.companyId),
      eq(toolConnections.authKind, "oauth"),
      inArray(toolConnections.id, connectionIds),
    ));
  if (connections.length === 0) return 0;

  const targetByConnectionId = new Map<string, {
    connection: typeof toolConnections.$inferSelect;
    target: GoogleConnectionRevocationTarget;
    oauth: Record<string, unknown>;
  }>();
  for (const connection of connections) {
    const target = await resolveGoogleConnectionRevocationTarget(tx, connection);
    if (!target) continue;
    targetByConnectionId.set(connection.id, { connection, target, oauth: oauthConfig(connection) });
  }
  if (targetByConnectionId.size === 0) return 0;

  const candidates: Array<{
    connectionId: string;
    grantId: string;
    subject: string;
    profile: string;
    secretId: string;
    version: number;
    brokerId?: string;
  }> = [];
  const seen = new Set<string>();
  for (const grant of input.grants) {
    const entry = targetByConnectionId.get(grant.connectionId);
    if (!entry) continue;
    const tokenRef = selectGoogleGrantRevocationSecretRef(grant, entry.target.mode);
    if (!tokenRef || !input.deletableSecretIds.has(tokenRef.secretId)) continue;
    const subject = resolveGoogleGrantRevocationSubject(grant, entry.oauth, input.companyId, entry.target.mode);
    if (!subject) continue;
    const [secret] = await tx.select({ latestVersion: companySecrets.latestVersion }).from(companySecrets)
      .where(and(
        eq(companySecrets.id, tokenRef.secretId),
        eq(companySecrets.companyId, input.companyId),
        isNull(companySecrets.deletedAt),
        ne(companySecrets.status, "deleted"),
      ));
    if (!secret) continue;
    const version = typeof tokenRef.versionSelector === "number" ? tokenRef.versionSelector : secret.latestVersion;
    const dedupeKey = `${tokenRef.secretId}:${version}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const rawBrokerId = grant.providerTenant?.oauth?.brokerId;
    const brokerId = entry.target.mode === "managed"
      ? (typeof rawBrokerId === "string" && rawBrokerId.length > 0 ? rawBrokerId : LEGACY_OAUTH_BROKER_ID)
      : undefined;
    candidates.push({
      connectionId: entry.connection.id,
      grantId: grant.id,
      subject,
      profile: entry.target.profile,
      secretId: tokenRef.secretId,
      version,
      ...(brokerId ? { brokerId } : {}),
    });
  }
  if (candidates.length === 0) return 0;

  await notifyDeliveryWork(tx, DELIVERY_QUEUES.googlePendingRevocation);
  let queuedCount = 0;
  for (const candidate of candidates) {
    const id = await insertFromSecret(tx, {
      companyId: input.companyId,
      connectionId: candidate.connectionId,
      grantId: candidate.grantId,
      subject: candidate.subject,
      profile: candidate.profile,
      secretId: candidate.secretId,
      version: candidate.version,
      reason: "grant_revoked",
      ...(candidate.brokerId ? { brokerId: candidate.brokerId } : {}),
      nextAttemptAt: now,
      now,
    });
    if (id) queuedCount += 1;
  }
  return queuedCount;
}

export function createGooglePendingRevocation(db: Db, deps: {
  currentCloudConnector: (companyId?: string, pinnedBrokerId?: string) => PaperclipCloudConnector | null | Promise<PaperclipCloudConnector | null>;
  now?: () => number;
  timeoutMs?: number;
}) {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? GOOGLE_REVOCATION_TIMEOUT_MS;

  async function heldByLiveSecret(row: PendingRow) {
    if (row.reason === "instance_removed") return false;
    return tokenInLiveUse(db, row.companyId, row.tokenSha256);
  }

  async function record(row: PendingRow, result: RetryResult, outcome: string | null) {
    const settled = result === "ended" || result === "other_connections_remain";
    const fields = { companyId: row.companyId, connectionId: row.connectionId, reason: row.reason, attempts: row.attempts, result, outcome };
    if (settled) logger.info(fields, "Finished ending Paperclip's Google access after a retry");
    else logger.warn(fields, "Gave up ending Paperclip's Google access after retries");
    try {
      if (!row.connectionId) return;
      const [company] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, row.companyId));
      if (!company) return;
      const [connection] = await db.select({ id: toolConnections.id }).from(toolConnections)
        .where(and(eq(toolConnections.id, row.connectionId), eq(toolConnections.companyId, row.companyId)));
      const details = {
        provider: "google", result, reason: row.reason, attempts: row.attempts,
        ...(outcome ? { outcome } : {}), ...(row.grantId ? { grantId: row.grantId } : {}),
      };
      await db.insert(toolAccessAuditEvents).values({
        companyId: row.companyId,
        connectionId: connection ? row.connectionId : null,
        actorType: "system",
        actorId: null,
        action: "connection.google_access_retry",
        outcome: settled ? "success" : "failure",
        reasonCode: result,
        details,
      });
      await logActivity(db, {
        companyId: row.companyId,
        actorType: "system",
        actorId: "paperclip",
        action: result === "ended" ? "tool_connection.google_access_ended" : "tool_connection.google_access_not_ended",
        entityType: "tool_connection",
        entityId: row.connectionId,
        details,
      });
    } catch (error) {
      logger.warn(
        { companyId: row.companyId, connectionId: row.connectionId, errorName: error instanceof Error ? error.name : typeof error },
        "Could not record the result of a retried Google access removal",
      );
    }
  }

  async function finish(row: PendingRow, result: RetryResult, outcome: string | null) {
    const removed = await db.delete(googlePendingRevocations)
      .where(and(eq(googlePendingRevocations.id, row.id), eq(googlePendingRevocations.nextAttemptAt, row.nextAttemptAt)))
      .returning({ id: googlePendingRevocations.id });
    if (removed.length > 0) await record(row, result, outcome);
  }

  async function reschedule(row: PendingRow, outcome: ManagedGoogleRevocationOutcome) {
    const at = Math.min(now() + googleRevocationRetryDelayMs(row.attempts), row.giveUpAt.getTime());
    await db.update(googlePendingRevocations).set({ lastOutcome: outcome, nextAttemptAt: new Date(at), updatedAt: new Date(now()) })
      .where(and(eq(googlePendingRevocations.id, row.id), eq(googlePendingRevocations.nextAttemptAt, row.nextAttemptAt)));
  }

  async function attempt(due: PendingRow) {
    const [row] = await db.update(googlePendingRevocations).set({
      attempts: sql`${googlePendingRevocations.attempts} + 1`,
      nextAttemptAt: new Date(now() + GOOGLE_REVOCATION_LEASE_MS),
      updatedAt: new Date(now()),
    }).where(and(eq(googlePendingRevocations.id, due.id), eq(googlePendingRevocations.nextAttemptAt, due.nextAttemptAt)))
      .returning();
    if (!row) return;
    if (now() >= row.giveUpAt.getTime()) return finish(row, "gave_up", row.lastOutcome);
    if (await heldByLiveSecret(row)) return finish(row, "other_connections_remain", null);
    let token: string;
    try {
      token = createLocalEncryptedCipher("read").decrypt(row.tokenMaterial);
    } catch {
      return reschedule(row, "credential_unavailable");
    }
    let outcome: ManagedGoogleRevocationOutcome;
    if (isDirectGoogleRevocationProfile(row.profile)) {
      outcome = await revokeDirectGoogleToken(token, timeoutMs);
    } else {
      // Pre-existing managed revocations without a persisted brokerId belong to
      // the legacy broker. Never consult the mutable `connection_grants` row
      // here: reauthorizing that grant under a different broker would otherwise
      // route an older queued revocation to the new broker.
      const effectiveBrokerId =
        typeof row.tokenMaterial?.brokerId === "string" && row.tokenMaterial.brokerId.length > 0
          ? row.tokenMaterial.brokerId
          : LEGACY_OAUTH_BROKER_ID;
      let connector: PaperclipCloudConnector | null = null;
      try {
        connector = await deps.currentCloudConnector(row.companyId, effectiveBrokerId);
      } catch {
        connector = null;
      }
      if (!connector) return reschedule(row, "broker_unavailable");
      try {
        outcome = (await connector.revoke({
          subject: row.subject,
          companyId: row.companyId,
          profile: row.profile as Parameters<PaperclipCloudConnector["revoke"]>[0]["profile"],
          token,
          timeoutMs,
        })).outcome ?? "broker_error";
      } catch (error) {
        outcome = googleRevocationOutcomeForError(error);
      }
    }
    if (isRetryableGoogleRevocationOutcome(outcome)) return reschedule(row, outcome);
    if (outcome === "revoked") return finish(row, "ended", outcome);
    if (outcome === "other_connections_remain") return finish(row, "other_connections_remain", outcome);
    return finish(row, "not_ended", outcome);
  }

  async function drain(signal: AbortSignal) {
    const due = await db.select().from(googlePendingRevocations)
      .where(lte(googlePendingRevocations.nextAttemptAt, new Date(now())))
      .orderBy(asc(googlePendingRevocations.nextAttemptAt), asc(googlePendingRevocations.id))
      .limit(GOOGLE_REVOCATION_BATCH);
    for (const row of due) {
      if (signal.aborted) break;
      try {
        await attempt(row);
      } catch (error) {
        logger.warn(
          { companyId: row.companyId, connectionId: row.connectionId, errorName: error instanceof Error ? error.name : typeof error },
          "Could not retry ending Paperclip's Google access",
        );
      }
    }
  }

  async function nextDeadline() {
    const [row] = await db
      .select({ at: sql<Date | null>`min(${googlePendingRevocations.nextAttemptAt})`.mapWith(googlePendingRevocations.nextAttemptAt) })
      .from(googlePendingRevocations);
    return row?.at ? row.at.getTime() : null;
  }

  return { drain, nextDeadline };
}

export interface RemovedInstanceRevocationResult {
  queued: number;
  failedSecretDeletions: number;
}

export async function revokeGoogleAccessForRemovedInstanceDetailed(
  db: Db,
  removeSecret: (secretId: string, expectedVersion: number) => Promise<unknown>,
  scope: RemovedInstanceRevocationScope = {},
): Promise<RemovedInstanceRevocationResult> {
  const companyIds = scope.companyId
    ? [scope.companyId]
    : (
        await db
          .selectDistinct({ companyId: toolConnections.companyId })
          .from(toolConnections)
          .where(eq(toolConnections.authKind, "oauth"))
          .orderBy(asc(toolConnections.companyId))
      ).map((row) => row.companyId);

  const queued: Array<{ companyId: string; secretId: string; version: number }> = [];
  for (const companyId of companyIds) {
    // Acquire the per-company secret-mutation lock before opening the
    // transaction so broker cleanup serializes with `deleteCompany` (and OAuth
    // reconnect/refresh), preventing a `company_secrets` FOR SHARE vs
    // `google_pending_revocations` insert deadlock (40P01).
    const companyQueued = await withAccountHomeSecretMutationLock(undefined, companyId, () =>
      db.transaction(async (tx) => {
        const connections = await tx
          .select({ id: toolConnections.id, companyId: toolConnections.companyId, config: toolConnections.config })
          .from(toolConnections)
          .where(and(eq(toolConnections.authKind, "oauth"), eq(toolConnections.companyId, companyId)))
          .orderBy(asc(toolConnections.id));
        if (connections.length === 0) return [];

        const entries = await queueCompanyGoogleRevocations(
          tx as unknown as Db,
          companyId,
          "instance_removed",
          new Date(),
          { brokerIds: scope.brokerIds },
        );
        const managedConnections = connections.filter((connection) =>
          isPaperclipCloudConnectorStrategy(oauthConfig(connection).strategy),
        );
        const grantsByConnection = new Map<
          string,
          Array<{
            status: string;
            providerTenant: (typeof connectionGrants.$inferSelect)["providerTenant"];
          }>
        >();
        if (scope.brokerIds && managedConnections.length > 0) {
          const connectionIds = managedConnections.map((connection) => connection.id);
          const grantRows = await tx
            .select({
              companyId: connectionGrants.companyId,
              connectionId: connectionGrants.connectionId,
              status: connectionGrants.status,
              providerTenant: connectionGrants.providerTenant,
            })
            .from(connectionGrants)
            .where(
              and(
                eq(connectionGrants.companyId, companyId),
                inUuidArray(connectionGrants.connectionId, connectionIds),
              ),
            )
            .orderBy(asc(connectionGrants.id))
            .for("share");
          for (const row of grantRows) {
            const key = `${row.companyId}:${row.connectionId}`;
            let list = grantsByConnection.get(key);
            if (!list) {
              list = [];
              grantsByConnection.set(key, list);
            }
            list.push({ status: row.status, providerTenant: row.providerTenant });
          }
        }
        for (const connection of managedConnections) {
          if (scope.brokerIds) {
            const grants = grantsByConnection.get(`${connection.companyId}:${connection.id}`) ?? [];
            const grantBrokerId = (grant: { providerTenant?: { oauth?: { brokerId?: unknown } | null } | null }) => {
              const raw = grant.providerTenant?.oauth?.brokerId;
              return typeof raw === "string" && raw.length > 0 ? raw : LEGACY_OAUTH_BROKER_ID;
            };
            const hasActiveOtherBrokerGrant = grants.some(
              (grant) => grant.status === "active" && !scope.brokerIds!.includes(grantBrokerId(grant)),
            );
            const hasMatchingBrokerGrant = grants.some(
              (grant) => scope.brokerIds!.includes(grantBrokerId(grant)),
            );
            const allowGrantlessManagedCleanup = grants.length === 0 && scope.brokerIds.includes(LEGACY_OAUTH_BROKER_ID);
            if (hasActiveOtherBrokerGrant || (!hasMatchingBrokerGrant && !allowGrantlessManagedCleanup)) {
              continue;
            }
          }
          await deleteGoogleContentWhenAccessEnds(tx as unknown as Db, connection, "instance_removed");
        }
        return entries.map((entry) => ({ companyId, ...entry }));
      }),
    );
    queued.push(...companyQueued);
  }
  let failedSecretDeletions = 0;
  for (const { companyId, secretId, version } of queued) {
    try {
      await removeSecret(secretId, version);
    } catch (error) {
      failedSecretDeletions += 1;
      logger.warn(
        { companyId, errorName: error instanceof Error ? error.name : typeof error },
        "Could not delete a Google refresh token after Paperclip Cloud removed this instance",
      );
    }
  }
  return { queued: queued.length, failedSecretDeletions };
}

export async function revokeGoogleAccessForRemovedInstance(
  db: Db,
  removeSecret: (secretId: string, expectedVersion: number) => Promise<unknown>,
  scope: RemovedInstanceRevocationScope = {},
) {
  const result = await revokeGoogleAccessForRemovedInstanceDetailed(db, removeSecret, scope);
  return result.queued;
}

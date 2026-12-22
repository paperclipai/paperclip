import type { Db } from "@paperclipai/db";
import { companySecrets, connectionGrants, googlePendingRevocations, toolAccessAuditEvents, toolConnections } from "@paperclipai/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { ManagedGoogleAccessRemoval, ManagedGoogleRevocationOutcome } from "@paperclipai/shared";
import { logger } from "../../../middleware/logger.js";
import { resolveConnectionGrantSecret } from "../../connection-credentials.js";
import { findSecretConsumers } from "../../connection-secret-consumers.js";
import type { PaperclipCloudConnector } from "../../paperclip-cloud-connector.js";
import { LEGACY_OAUTH_BROKER_ID } from "../../oauth-broker-plugin.js";
import { oauthConfig } from "../oauth/metadata.js";
import {
  dropQueuedGoogleRevocation,
  type GoogleConnectionRevocationTarget,
  googleRevocationOutcomeForError,
  isRetryableGoogleRevocationOutcome,
  queueGoogleRevocationFromSecret,
  resolveGoogleConnectionRevocationTarget,
  resolveGoogleGrantRevocationSubject,
  revokeDirectGoogleToken,
  selectGoogleGrantRevocationSecretRef,
  settleQueuedGoogleRevocation,
  tokenInLiveUse,
} from "./google-pending-revocation.js";
import type { ActorInfo } from "../types.js";
import { actorBinding } from "../actor.js";

export const MANAGED_GOOGLE_REVOKE_TIMEOUT_MS = 5_000;

type RemovedGrant = Pick<typeof connectionGrants.$inferSelect,
  "id" | "companyId" | "connectionId" | "status" | "kind" | "subjectUserId" | "subjectAgentId" | "credentialSecretRefs" | "providerTenant">;

type PreparedRevocation =
  | { kind: "call"; subject: string; token: string; grantId: string; secretId: string; version: number; brokerId?: string }
  | { kind: "skip"; outcome: ManagedGoogleRevocationOutcome };

export type PreparedGoogleAccessRemoval = {
  send(): Promise<ManagedGoogleAccessRemoval>;
};

export type GoogleAccessRemovalScope = {
  grantId?: string;
  removingConnection: boolean;
  canRemoveSecret?(secretId: string): Promise<boolean>;
  removeSecret(secretId: string, expectedVersion: number): Promise<unknown>;
};

function targetSecretId(grant: RemovedGrant, mode: "managed" | "direct"): string | null {
  return selectGoogleGrantRevocationSecretRef(grant, mode)?.secretId ?? null;
}

export function summarizeManagedGoogleAccess(outcomes: ManagedGoogleRevocationOutcome[], retrying = 0): ManagedGoogleAccessRemoval {
  const revoked = outcomes.filter((outcome) => outcome === "revoked").length;
  const remaining = outcomes.filter((outcome) => outcome === "other_connections_remain").length;
  const result: ManagedGoogleAccessRemoval["result"] = revoked + remaining + retrying < outcomes.length
    ? "not_ended"
    : retrying > 0
      ? "retrying"
      : revoked === outcomes.length
      ? "ended"
      : revoked === 0
        ? "other_connections_remain"
        : "ended_unconfirmed";
  return { provider: "google", result, outcomes };
}

export function createManagedGoogleAccessRemoval(db: Db, deps: {
  currentCloudConnector: (companyId?: string, pinnedBrokerId?: string) => PaperclipCloudConnector | null | Promise<PaperclipCloudConnector | null>;
  timeoutMs?: number;
  now?: () => number;
}) {
  const timeoutMs = deps.timeoutMs ?? MANAGED_GOOGLE_REVOKE_TIMEOUT_MS;
  const now = deps.now ?? Date.now;

  async function send(
    connection: typeof toolConnections.$inferSelect,
    target: GoogleConnectionRevocationTarget,
    revocations: PreparedRevocation[],
    reason: "connection_removed" | "grant_revoked",
  ): Promise<{ outcomes: ManagedGoogleRevocationOutcome[]; retrying: Array<{ id: string; secretId: string }> }> {
    const outcomes: ManagedGoogleRevocationOutcome[] = [];
    const retrying: Array<{ id: string; secretId: string }> = [];
    const connectorsByBroker = new Map<string, { connector: PaperclipCloudConnector | null; unavailable: boolean }>();
    async function resolveConnectorFor(brokerId: string | undefined, budgetMs: number) {
      const key = brokerId ?? "";
      const cached = connectorsByBroker.get(key);
      if (cached) return cached;
      if (budgetMs <= 0) {
        return { connector: null, unavailable: true };
      }
      try {
        const result = deps.currentCloudConnector(connection.companyId, brokerId);
        let connector: PaperclipCloudConnector | null;
        if (result && typeof (result as PromiseLike<PaperclipCloudConnector | null>).then === "function") {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let timedOut = false;
          const lookupPromise = Promise.resolve(result).then(
            (resolved) => ({ timedOut: false as const, connector: resolved }),
            () => ({ timedOut: false as const, connector: null, unavailable: true as const }),
          );
          const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve({ timedOut: true });
            }, Math.max(1, budgetMs));
          });
          let raced:
            | { timedOut: true }
            | { timedOut: false; connector: PaperclipCloudConnector | null; unavailable?: true };
          try {
            raced = await Promise.race([lookupPromise, timeoutPromise]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          if (raced.timedOut || timedOut) {
            return { connector: null, unavailable: true };
          }
          if (raced.unavailable) {
            const entry = { connector: null, unavailable: true };
            connectorsByBroker.set(key, entry);
            return entry;
          }
          connector = raced.connector;
        } else {
          connector = result as PaperclipCloudConnector | null;
        }
        const entry = { connector, unavailable: false };
        connectorsByBroker.set(key, entry);
        return entry;
      } catch {
        const entry = { connector: null, unavailable: true };
        connectorsByBroker.set(key, entry);
        return entry;
      }
    }
    const deadline = now() + timeoutMs;
    for (const revocation of revocations) {
      if (revocation.kind === "skip") {
        outcomes.push(revocation.outcome);
        continue;
      }
      let pendingId: string | null = null;
      try {
        pendingId = await queueGoogleRevocationFromSecret(db, {
          companyId: connection.companyId, connectionId: connection.id, grantId: revocation.grantId,
          subject: revocation.subject, profile: target.profile, secretId: revocation.secretId, version: revocation.version, reason,
          ...(revocation.brokerId ? { brokerId: revocation.brokerId } : {}),
        });
      } catch (error) {
        logger.warn(
          { companyId: connection.companyId, connectionId: connection.id, errorName: error instanceof Error ? error.name : typeof error },
          "Could not keep a Google refresh token for a retry",
        );
      }
      const beforeLookupRemaining = deadline - now();
      let outcome: ManagedGoogleRevocationOutcome;
      if (target.mode === "direct") {
        outcome = await revokeDirectGoogleToken(revocation.token, beforeLookupRemaining);
      } else if (beforeLookupRemaining <= 0) {
        outcome = "broker_unavailable";
      } else {
        const resolved = await resolveConnectorFor(revocation.brokerId ?? LEGACY_OAUTH_BROKER_ID, beforeLookupRemaining);
        const remaining = deadline - now();
        if (resolved.unavailable || !resolved.connector || remaining <= 0) {
          outcome = "broker_unavailable";
        } else {
          try {
            outcome = (await resolved.connector.revoke({
              subject: revocation.subject,
              companyId: connection.companyId,
              profile: target.profile as Parameters<PaperclipCloudConnector["revoke"]>[0]["profile"],
              token: revocation.token,
              timeoutMs: remaining,
            })).outcome ?? "broker_error";
          } catch (error) {
            outcome = googleRevocationOutcomeForError(error);
          }
        }
      }
      outcomes.push(outcome);
      if (!pendingId) continue;
      try {
        if (await settleQueuedGoogleRevocation(db, connection.companyId, pendingId, outcome)) retrying.push({ id: pendingId, secretId: revocation.secretId });
      } catch (error) {
        if (isRetryableGoogleRevocationOutcome(outcome)) retrying.push({ id: pendingId, secretId: revocation.secretId });
        logger.warn(
          { companyId: connection.companyId, connectionId: connection.id, errorName: error instanceof Error ? error.name : typeof error },
          "Could not record the first attempt to end Google access",
        );
      }
    }
    return { outcomes, retrying };
  }

  async function keepRetryingUnusedTokens(
    connection: typeof toolConnections.$inferSelect,
    retrying: Array<{ id: string; secretId: string }>,
  ): Promise<number> {
    let kept = 0;
    for (const entry of retrying) {
      const [row] = await db.select({ tokenSha256: googlePendingRevocations.tokenSha256, reason: googlePendingRevocations.reason })
        .from(googlePendingRevocations)
        .where(and(eq(googlePendingRevocations.id, entry.id), eq(googlePendingRevocations.companyId, connection.companyId)));
      if (row && (row.reason === "instance_removed" || !(await tokenInLiveUse(db, connection.companyId, row.tokenSha256)))) {
        kept += 1;
        continue;
      }
      if (row) await dropQueuedGoogleRevocation(db, connection.companyId, entry.id);
    }
    return kept;
  }


  function unexpectedFailure(connection: typeof toolConnections.$inferSelect, error: unknown): PreparedGoogleAccessRemoval {
    logger.warn(
      { companyId: connection.companyId, connectionId: connection.id, errorName: error instanceof Error ? error.name : typeof error },
      "Could not prepare ending Google access for a removed connection",
    );
    return { send: async () => summarizeManagedGoogleAccess(["unexpected_error"]) };
  }

  async function recordAudit(
    connection: typeof toolConnections.$inferSelect,
    actor: ActorInfo | undefined,
    scope: GoogleAccessRemovalScope,
    providerAccess: ManagedGoogleAccessRemoval,
  ) {
    try {
      const binding = actorBinding(actor);
      await db.insert(toolAccessAuditEvents).values({
        companyId: connection.companyId,
        connectionId: connection.id,
        actorType: binding.actorType ?? "system",
        actorId: binding.actorId,
        action: "connection.google_access_removal",
        outcome: providerAccess.result === "not_ended" || providerAccess.result === "retrying" ? "failure" : "success",
        reasonCode: providerAccess.result,
        details: { ...(scope.grantId ? { grantId: scope.grantId } : {}), providerAccess },
      });
    } catch (error) {
      logger.warn(
        { companyId: connection.companyId, connectionId: connection.id, errorName: error instanceof Error ? error.name : typeof error },
        "Could not record the Google access result for a removed connection",
      );
    }
  }

  async function secretsHeldElsewhere(
    connection: typeof toolConnections.$inferSelect,
    grants: RemovedGrant[],
    secretIds: string[],
    removingConnection: boolean,
  ): Promise<Set<string>> {
    return findSecretConsumers(db, {
      companyId: connection.companyId, connectionId: connection.id, secretIds,
      excludeGrantIds: grants.map((grant) => grant.id), removingConnection, liveOnly: true,
    });
  }

  async function deleteSentSecrets(
    connection: typeof toolConnections.$inferSelect,
    scope: GoogleAccessRemovalScope,
    sent: Array<{ secretId: string; version: number }>,
  ) {
    for (const { secretId, version } of sent) {
      try {
        if (scope.canRemoveSecret && !(await scope.canRemoveSecret(secretId))) continue;
        await scope.removeSecret(secretId, version);
      } catch (error) {
        logger.warn(
          { companyId: connection.companyId, connectionId: connection.id, errorName: error instanceof Error ? error.name : typeof error },
          "Could not delete a refresh token after ending Google access",
        );
      }
    }
  }

  async function prepare(
    connection: typeof toolConnections.$inferSelect,
    grants: RemovedGrant[],
    actor: ActorInfo | undefined,
    scope: GoogleAccessRemovalScope,
  ): Promise<PreparedGoogleAccessRemoval | null> {
    const target = await resolveGoogleConnectionRevocationTarget(db, connection);
    if (!target) return null;
    const oauth = oauthConfig(connection);
    try {
      const revokedSecretIds = grants.flatMap((grant) => {
        const secretId = grant.status === "revoked" ? targetSecretId(grant, target.mode) : null;
        return secretId ? [secretId] : [];
      });
      const stillStored = new Set(revokedSecretIds.length === 0 ? [] : (await db.select({ id: companySecrets.id }).from(companySecrets)
        .where(and(eq(companySecrets.companyId, connection.companyId), inArray(companySecrets.id, revokedSecretIds), isNull(companySecrets.deletedAt))))
        .map((row) => row.id));
      const candidateSecretIds = grants.flatMap((grant) => {
        const secretId = targetSecretId(grant, target.mode);
        return secretId ? [secretId] : [];
      });
      const held = await secretsHeldElsewhere(connection, grants, candidateSecretIds, scope.removingConnection);
      const seen = new Set<string>();
      const revocations: PreparedRevocation[] = [];
      const sentSecrets: Array<{ secretId: string; version: number }> = [];
      for (const grant of grants) {
        const tokenRef = selectGoogleGrantRevocationSecretRef(grant, target.mode);
        const secretId = tokenRef?.secretId ?? null;
        if (!secretId || !tokenRef || seen.has(secretId)) continue;
        if (grant.status === "revoked" && !stillStored.has(secretId)) continue;
        if (held.has(secretId)) continue;
        seen.add(secretId);
        const subject = resolveGoogleGrantRevocationSubject(grant, oauth, connection.companyId, target.mode);
        if (!subject) {
          revocations.push({ kind: "skip", outcome: "credential_unavailable" });
          continue;
        }
        try {
          const resolved = await db.transaction(async (tx) => {
            const [currentGrant] = await tx
              .select({
                providerTenant: connectionGrants.providerTenant,
                credentialSecretRefs: connectionGrants.credentialSecretRefs,
              })
              .from(connectionGrants)
              .where(
                and(
                  eq(connectionGrants.id, grant.id),
                  eq(connectionGrants.companyId, connection.companyId),
                  eq(connectionGrants.connectionId, connection.id),
                ),
              )
              .for("share");
            if (!currentGrant) return null;
            const effectiveGrant: RemovedGrant = {
              ...grant,
              providerTenant: currentGrant.providerTenant,
              credentialSecretRefs: currentGrant.credentialSecretRefs,
            };
            const effectiveTokenRef = selectGoogleGrantRevocationSecretRef(effectiveGrant, target.mode);
            if (!effectiveTokenRef || effectiveTokenRef.secretId !== secretId) return null;
            const effectiveSubject = resolveGoogleGrantRevocationSubject(
              effectiveGrant,
              oauth,
              connection.companyId,
              target.mode,
            );
            if (!effectiveSubject) return null;
            const secret = await resolveConnectionGrantSecret(tx, connection, effectiveGrant, effectiveTokenRef, {
              consumerType: "tool_connection",
              consumerId: connection.id,
              actorType: actor?.actorType ?? "system",
              actorId: actor?.actorId ?? null,
            }, "provider");
            return {
              ...secret,
              subject: effectiveSubject,
              tokenRef: effectiveTokenRef,
              providerTenant: effectiveGrant.providerTenant,
            };
          });
          if (!resolved) {
            revocations.push({ kind: "skip", outcome: "credential_unavailable" });
            continue;
          }
          const sentVersion = typeof resolved.tokenRef.versionSelector === "number"
            ? resolved.tokenRef.versionSelector
            : resolved.latestVersion;
          const rawBrokerId = resolved.providerTenant?.oauth?.brokerId;
          const brokerId = target.mode === "managed"
            ? (typeof rawBrokerId === "string" && rawBrokerId.length > 0 ? rawBrokerId : LEGACY_OAUTH_BROKER_ID)
            : undefined;
          revocations.push({
            kind: "call",
            subject: resolved.subject,
            token: resolved.value,
            grantId: grant.id,
            secretId,
            version: sentVersion,
            ...(brokerId ? { brokerId } : {}),
          });
          sentSecrets.push({ secretId, version: resolved.latestVersion });
        } catch {
          revocations.push({ kind: "skip", outcome: "credential_unavailable" });
        }
      }
      if (revocations.length === 0) return null;
      return {
        send: async () => {
          let sent: Awaited<ReturnType<typeof send>> | null = null;
          try {
            sent = await send(connection, target, revocations, scope.grantId ? "grant_revoked" : "connection_removed");
          } catch (error) {
            await unexpectedFailure(connection, error).send();
          }
          await deleteSentSecrets(connection, scope, sentSecrets);
          let retrying = 0;
          if (sent) {
            try {
              retrying = await keepRetryingUnusedTokens(connection, sent.retrying);
            } catch {
              retrying = sent.retrying.length;
            }
          }
          const summary = sent ? summarizeManagedGoogleAccess(sent.outcomes, retrying) : summarizeManagedGoogleAccess(["unexpected_error"]);
          if (summary.result === "not_ended" || summary.result === "retrying") {
            logger.warn(
              { companyId: connection.companyId, connectionId: connection.id, result: summary.result, outcomes: summary.outcomes },
              "Paperclip Cloud did not end Google access for a removed connection",
            );
          }
          await recordAudit(connection, actor, scope, summary);
          return summary;
        },
      };
    } catch (error) {
      const failed = unexpectedFailure(connection, error);
      return {
        send: async () => {
          const summary = await failed.send();
          await recordAudit(connection, actor, scope, summary);
          return summary;
        },
      };
    }
  }

  return { prepare };
}

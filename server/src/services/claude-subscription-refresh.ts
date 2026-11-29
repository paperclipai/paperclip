import { and, eq, ne, or, sql } from "drizzle-orm";
import { companySecrets, connectionGrants, heartbeatRuns, toolConnections, type Db } from "@paperclipai/db";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { unprocessable } from "../errors.js";
import { aiConnectionConfigurationFailure } from "./ai-connection-configuration-failure.js";
import { logActivity } from "./activity-log.js";
import { secretService } from "./secrets.js";
import { retryTransientLockContention, TRANSIENT_LOCK_CONTENTION_CODES } from "./transient-lock-contention.js";
import { CLAUDE_REFRESH_FORCE_MS, claudeAccessTokenOf, claudeRefreshDue, claudeScopesAllowRun, claudeSignInEndsAt, ClaudeOauthRefreshError, parseStoredClaudeOauth, refreshClaudeOauth } from "./claude-oauth-credential.js";

type Replacement = { value: string; base: string; secretId: string; epoch: number; version: number };
// One pending obligation per grant. No timer or secondary credential store.
// A temporary vault outage must not discard a single-use provider exchange.
const pendingExchanges = new Map<string, Replacement>();
const pendingKey = (companyId: string, grantId: string) => `${companyId}:${grantId}`;
export const claudeExchangePendingFor = (companyId: string, grantId: string, saved: string) => pendingExchanges.get(pendingKey(companyId, grantId))?.base === saved;

type Selection = { connection: typeof toolConnections.$inferSelect; grant: typeof connectionGrants.$inferSelect };
export const AI_CREDENTIAL_HOLDER_KEY = "aiCredentialHolder";
export type ClaudeRefreshOptions = { currentRunId?: string };
export const runRecordsAiGrant = (grantId: string) => sql`${heartbeatRuns.contextSnapshot}->'aiConnection'->>'grantId' = ${grantId}`;

/** Serialize exchanges with reconnect and other controllers. Only the vault holds refresh tokens. */
export async function refreshClaudeSubscription(
  db: Db,
  row: Selection,
  readRaw: (tx: Db, selection: Selection) => Promise<string>,
  options: ClaudeRefreshOptions = {},
): Promise<string> {
  const companyId = row.connection.companyId;
  return withAccountHomeSecretMutationLock(undefined, companyId, async () => {
    // Retain a successful exchange across a failed commit. Never exchange the
    // same single-use refresh token a second time during a save retry.
    const key = pendingKey(companyId, row.grant.id);
    let replacement = pendingExchanges.get(key);
    let recheckedRecovery = false;
    for (let attempt = 0; ; attempt++) {
      let committed = false;
      try {
        const result = await retryTransientLockContention(() => db.transaction(async tx => {
          const [grant] = await tx.select().from(connectionGrants).where(and(
            eq(connectionGrants.companyId, companyId), eq(connectionGrants.id, row.grant.id),
            eq(connectionGrants.connectionId, row.connection.id),
          )).for("update", { noWait: true });
          if (!grant || grant.status !== "active") {
            pendingExchanges.delete(key);
            throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Reconnect this AI account", { connectionId: row.connection.id });
          }
          const ref = grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
          if (!ref) throw unprocessable("Reconnect this AI account");
          const [secret] = await tx.select().from(companySecrets).where(and(
            eq(companySecrets.companyId, companyId), eq(companySecrets.id, ref.secretId),
          )).for("update", { noWait: true });
          if (!secret) throw unprocessable("Reconnect this AI account");
          const current = await readRaw(tx as unknown as Db, { connection: row.connection, grant });
          if (replacement && current === replacement.value) return { value: current, recovered: true };
          // A reconnect or an explicit rotation wins over an uncommitted exchange.
          if (replacement && (secret.id !== replacement.secretId || secret.aiSessionEpoch !== replacement.epoch
            || secret.latestVersion !== replacement.version || current !== replacement.base)) {
            pendingExchanges.delete(key);
            replacement = undefined;
          }
          const stored = parseStoredClaudeOauth(current);
          const saveSignInEnd = async (credential: string) => {
            const endsAt = claudeSignInEndsAt(credential);
            const signInEndsAt = endsAt === null ? null : new Date(endsAt).toISOString();
            await tx.update(toolConnections).set({ config: signInEndsAt
              ? sql`${toolConnections.config} || ${JSON.stringify({ aiSignInEndsAt: signInEndsAt })}::jsonb`
              : sql`${toolConnections.config} - 'aiSignInEndsAt'` })
              .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, row.connection.id),
                sql`${toolConnections.config}->>'aiSignInEndsAt' is distinct from ${signInEndsAt}`));
          };
          if (!stored || (!replacement && !claudeRefreshDue(stored))) {
            await saveSignInEnd(current);
            return { value: current };
          }
          if (!replacement && claudeScopesAllowRun(stored) && stored.expiresAt - CLAUDE_REFRESH_FORCE_MS > Date.now()) {
            const [held] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
              eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "running"),
              or(runRecordsAiGrant(grant.id), sql`${heartbeatRuns.contextSnapshot}->>${AI_CREDENTIAL_HOLDER_KEY} = ${grant.id}`),
              ...(options.currentRunId ? [ne(heartbeatRuns.id, options.currentRunId)] : []),
            )).limit(1);
            if (held) return { value: current };
          }
          const recovering = Boolean(replacement);
          let refreshed = replacement?.value;
          if (!refreshed) {
            try { refreshed = await refreshClaudeOauth(stored); }
            catch (error) {
              if (stored.expiresAt > Date.now()) {
                if (claudeScopesAllowRun(stored)) return { value: current };
                throw unprocessable("Claude sign-in could not supply an inference-only token. Retry or reconnect.", { code: "ai_connection_busy" });
              }
              if (!(error instanceof ClaudeOauthRefreshError) || !error.rejected) {
                throw unprocessable("Claude sign-in could not be renewed. Retry shortly.", { code: "ai_connection_busy" });
              }
              await tx.update(connectionGrants).set({ status: "needs_reauthorization", updatedAt: new Date() }).where(eq(connectionGrants.id, grant.id));
              await tx.update(toolConnections).set({ healthStatus: "error", healthMessage: "Sign in again to restore this AI connection.", updatedAt: new Date() }).where(eq(toolConnections.id, row.connection.id));
              await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: "claude_refresh",
                action: "ai_connection.authentication_failed", entityType: "tool_connection", entityId: row.connection.id,
                details: { provider: "anthropic", grantId: grant.id } });
              return { reauth: true };
            }
          }
          replacement ??= { value: refreshed, base: current, secretId: secret.id, epoch: secret.aiSessionEpoch, version: secret.latestVersion };
          pendingExchanges.set(key, replacement);
          await secretService(tx).rotate(secret.id, { value: refreshed, preserveAiSessionEpoch: true }, { userId: grant.subjectUserId });
          await saveSignInEnd(refreshed);
          await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: "claude_refresh",
            action: "ai_connection.credential_refreshed", entityType: "tool_connection", entityId: row.connection.id,
            details: { provider: "anthropic", grantId: grant.id } });
          return { value: refreshed, recovered: recovering };
        }));
        committed = true;
        // Only a confirmed commit or an explicit generation discard settles this obligation.
        pendingExchanges.delete(key);
        if (result.reauth) throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Sign in again to restore this AI connection.", { connectionId: row.connection.id });
        const credential = parseStoredClaudeOauth(result.value!);
        if (!credential && !/^[A-Za-z0-9._~+/=-]+$/.test(result.value!)) throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Reconnect this AI account", { connectionId: row.connection.id });
        if (result.recovered && credential && claudeRefreshDue(credential) && !recheckedRecovery) {
          // First commit the retained pair. It may have expired during a vault
          // outage; renew its saved refresh token before handing it to a run.
          // One recheck is enough: a newly issued but unusable token fails closed.
          recheckedRecovery = true;
          replacement = undefined;
          attempt = -1;
          continue;
        }
        if (credential && credential.expiresAt <= Date.now()) {
          throw unprocessable("Claude sign-in expired during preparation. Retry shortly.", { code: "ai_connection_busy" });
        }
        if (credential && !claudeScopesAllowRun(credential)) {
          // Keep the rotated pair in the vault, but never expose broad permissions.
          throw unprocessable("Claude sign-in could not supply an inference-only token. Retry or reconnect.", { code: "ai_connection_busy" });
        }
        if (options.currentRunId) {
          const [marked] = await db.update(heartbeatRuns)
            .set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ [AI_CREDENTIAL_HOLDER_KEY]: row.grant.id })}::jsonb` })
            .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, options.currentRunId)))
            .returning({ id: heartbeatRuns.id });
          if (!marked) throw unprocessable("The run that requested this AI credential no longer exists. Retry shortly.", { code: "ai_connection_busy" });
        }
        return claudeAccessTokenOf(result.value!);
      } catch (error) {
        if (committed || !replacement || attempt >= 2) throw error;
      }
    }
  }).catch(error => {
    // SQL row contention and the shared file-lock deadline are temporary waits.
    let cause: unknown = error;
    for (let depth = 0; depth < 4 && cause && typeof cause === "object"; depth++) {
      const entry = cause as { code?: unknown; cause?: unknown };
      if (TRANSIENT_LOCK_CONTENTION_CODES.has(String(entry.code)) || entry.code === WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE) {
        throw unprocessable("AI credentials are being updated. Retry shortly.", { code: "ai_connection_busy" });
      }
      cause = entry.cause;
    }
    throw error;
  });
}

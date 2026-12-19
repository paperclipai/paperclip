import { and, eq } from "drizzle-orm";
import { companySecrets, connectionGrants, toolConnections, type Db } from "@paperclipai/db";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { unprocessable } from "../errors.js";
import { aiConnectionConfigurationFailure } from "./ai-connection-configuration-failure.js";
import { logActivity } from "./activity-log.js";
import { secretService } from "./secrets.js";
import { registerIdleLocalWorkProbe } from "./idle-local-work.js";
import { anotherRunHoldsAiCredential } from "./run-prepared-context.js";
import { isTransientLockContention, retryTransientLockContention } from "./transient-lock-contention.js";
import { CLAUDE_REFRESH_FORCE_MS, claudeAccessTokenOf, claudeRefreshDue, claudeScopesAllowRun, ClaudeOauthRefreshError, parseStoredClaudeOauth, refreshClaudeOauth } from "./claude-oauth-credential.js";

type Replacement = { value: string; base: string; secretId: string; epoch: number; version: number };
const pendingExchanges = new Map<string, Replacement>();
registerIdleLocalWorkProbe(() => pendingExchanges.size ? "present" : "none");
const pendingKey = (companyId: string, grantId: string) => `${companyId}:${grantId}`;
export const claudeExchangePendingFor = (companyId: string, grantId: string, saved: string) => pendingExchanges.get(pendingKey(companyId, grantId))?.base === saved;

type Selection = { connection: typeof toolConnections.$inferSelect; grant: typeof connectionGrants.$inferSelect };
export type ClaudeRefreshOptions = { currentRunId?: string };

export async function refreshClaudeSubscription(
  db: Db,
  row: Selection,
  readRaw: (tx: Db, selection: Selection) => Promise<string>,
  options: ClaudeRefreshOptions = {},
): Promise<string> {
  const companyId = row.connection.companyId;
  return withAccountHomeSecretMutationLock(undefined, companyId, async () => {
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
          if (replacement && (secret.id !== replacement.secretId || secret.aiSessionEpoch !== replacement.epoch
            || secret.latestVersion !== replacement.version || current !== replacement.base)) {
            pendingExchanges.delete(key);
            replacement = undefined;
          }
          const stored = parseStoredClaudeOauth(current);
          if (!stored || (!replacement && !claudeRefreshDue(stored))) return { value: current };
          if (!replacement && claudeScopesAllowRun(stored) && stored.expiresAt - CLAUDE_REFRESH_FORCE_MS > Date.now()
            && await anotherRunHoldsAiCredential(tx as unknown as Db, { companyId, grantId: grant.id, exceptRunId: options.currentRunId })) return { value: current };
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
          await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: "claude_refresh",
            action: "ai_connection.credential_refreshed", entityType: "tool_connection", entityId: row.connection.id,
            details: { provider: "anthropic", grantId: grant.id } });
          return { value: refreshed, recovered: recovering };
        }));
        committed = true;
        pendingExchanges.delete(key);
        if (result.reauth) throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Sign in again to restore this AI connection.", { connectionId: row.connection.id });
        const credential = parseStoredClaudeOauth(result.value!);
        if (!credential && !/^[A-Za-z0-9._~+/=-]+$/.test(result.value!)) throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Reconnect this AI account", { connectionId: row.connection.id });
        if (result.recovered && credential && claudeRefreshDue(credential) && !recheckedRecovery) {
          recheckedRecovery = true;
          replacement = undefined;
          attempt = -1;
          continue;
        }
        if (credential && credential.expiresAt <= Date.now()) {
          throw unprocessable("Claude sign-in expired during preparation. Retry shortly.", { code: "ai_connection_busy" });
        }
        if (credential && !claudeScopesAllowRun(credential)) {
          throw unprocessable("Claude sign-in could not supply an inference-only token. Retry or reconnect.", { code: "ai_connection_busy" });
        }
        return claudeAccessTokenOf(result.value!);
      } catch (error) {
        if (committed || !replacement || attempt >= 2) throw error;
      }
    }
  }).catch(error => {
    if (isTransientLockContention(error) || (error as NodeJS.ErrnoException)?.code === WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE) {
      throw unprocessable("AI credentials are being updated. Retry shortly.", { code: "ai_connection_busy" });
    }
    throw error;
  });
}

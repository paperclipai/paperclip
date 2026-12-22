import { and, eq, isNull, ne, or } from "drizzle-orm";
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
import { CLAUDE_REFRESH_FORCE_MS, claudeAccessTokenOf, claudeRefreshDue, claudeScopesAllowRun, claudeScopesBroad, ClaudeOauthRefreshError, parseStoredClaudeOauth, refreshClaudeOauth, type StoredClaudeOauth } from "./claude-oauth-credential.js";

const SIGN_IN_AGAIN = "Sign in again to restore this AI connection.";
const inferenceOnlyFailure = () => unprocessable("Claude sign-in could not supply an inference-only token. Retry or reconnect.", { code: "ai_connection_busy" });
export const CLAUDE_SCOPE_STALL_MESSAGE = "Claude granted a permission that Paperclip does not pass to runs. Runs wait until the next renewal.";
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
  const key = pendingKey(companyId, row.grant.id);
  const deferToHolder = async (conn: Db, stored: StoredClaudeOauth) => claudeScopesAllowRun(stored)
    && stored.expiresAt - CLAUDE_REFRESH_FORCE_MS > Date.now()
    && anotherRunHoldsAiCredential(conn, { companyId, grantId: row.grant.id, exceptRunId: options.currentRunId });
  // Selection needs healthStatus "ok", so the stall is only a message: the next renewal must still run.
  const stall = async (): Promise<never> => {
    if (row.connection.healthMessage !== CLAUDE_SCOPE_STALL_MESSAGE) await db.update(toolConnections).set({ healthMessage: CLAUDE_SCOPE_STALL_MESSAGE, updatedAt: new Date() })
      .where(and(eq(toolConnections.id, row.connection.id), eq(toolConnections.healthStatus, "ok"),
        or(isNull(toolConnections.healthMessage), ne(toolConnections.healthMessage, CLAUDE_SCOPE_STALL_MESSAGE)))).catch(() => undefined);
    throw unprocessable(CLAUDE_SCOPE_STALL_MESSAGE, { code: "ai_connection_busy" });
  };
  const requireSignIn = async (tx: Db) => {
    await tx.update(connectionGrants).set({ status: "needs_reauthorization", updatedAt: new Date() }).where(eq(connectionGrants.id, row.grant.id));
    await tx.update(toolConnections).set({ healthStatus: "error", healthMessage: SIGN_IN_AGAIN, updatedAt: new Date() }).where(eq(toolConnections.id, row.connection.id));
    await logActivity(tx, { companyId, actorType: "system", actorId: "claude_refresh",
      action: "ai_connection.authentication_failed", entityType: "tool_connection", entityId: row.connection.id,
      details: { provider: "anthropic", grantId: row.grant.id } });
    return { reauth: true } as const;
  };
  // Most reads need no renewal: skip the company lock and row locks for a usable, unexpiring pair.
  if (!pendingExchanges.has(key)) {
    const fast = parseStoredClaudeOauth(await readRaw(db, row));
    // A due renewal also waits without locks while another run holds the token, outside the force window.
    if (fast && claudeScopesAllowRun(fast) && (!claudeRefreshDue(fast) || await deferToHolder(db, fast))) return fast.accessToken;
    if (fast && !claudeRefreshDue(fast) && !claudeScopesAllowRun(fast)) return stall();
  }
  return withAccountHomeSecretMutationLock(undefined, companyId, async () => {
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
          if (!replacement && await deferToHolder(tx as unknown as Db, stored)) return { value: current };
          const recovering = Boolean(replacement);
          let refreshed = replacement?.value;
          if (!refreshed) {
            try { refreshed = await refreshClaudeOauth(stored); }
            catch (error) {
              if (stored.expiresAt > Date.now()) {
                if (claudeScopesAllowRun(stored)) return { value: current };
                throw inferenceOnlyFailure();
              }
              if (!(error instanceof ClaudeOauthRefreshError) || !error.rejected) {
                throw unprocessable("Claude sign-in could not be renewed. Retry shortly.", { code: "ai_connection_busy" });
              }
              return requireSignIn(tx as unknown as Db);
            }
          }
          replacement ??= { value: refreshed, base: current, secretId: secret.id, epoch: secret.aiSessionEpoch, version: secret.latestVersion };
          pendingExchanges.set(key, replacement);
          await secretService(tx).rotate(secret.id, { value: refreshed, preserveAiSessionEpoch: true }, { userId: grant.subjectUserId });
          await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: "claude_refresh",
            action: "ai_connection.credential_refreshed", entityType: "tool_connection", entityId: row.connection.id,
            details: { provider: "anthropic", grantId: grant.id } });
          const renewed = parseStoredClaudeOauth(refreshed);
          if (!renewed || claudeScopesBroad(renewed)) {
            // Exchanging again would only revoke this pair too. Keep it saved and wait for repair.
            return requireSignIn(tx as unknown as Db);
          }
          if (claudeScopesAllowRun(renewed)) {
            await tx.update(toolConnections).set({ healthMessage: null, updatedAt: new Date() })
              .where(and(eq(toolConnections.id, row.connection.id), eq(toolConnections.healthMessage, CLAUDE_SCOPE_STALL_MESSAGE)));
          }
          return { value: refreshed, recovered: recovering };
        }));
        committed = true;
        pendingExchanges.delete(key);
        if ("reauth" in result) throw aiConnectionConfigurationFailure("ai_connection_unavailable", SIGN_IN_AGAIN, { connectionId: row.connection.id });
        const credential = parseStoredClaudeOauth(result.value);
        const token = claudeAccessTokenOf(result.value, credential);
        if (!credential && !/^[A-Za-z0-9._~+/=-]+$/.test(token)) throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Reconnect this AI account", { connectionId: row.connection.id });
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
          if (!claudeScopesBroad(credential)) return stall();
          throw inferenceOnlyFailure();
        }
        return token;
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

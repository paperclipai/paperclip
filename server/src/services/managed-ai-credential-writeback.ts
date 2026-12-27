import { z } from "zod";
import { aiConnectionMetadataSchema } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { companySecrets, connectionGrants, toolConnections, type Db } from "@paperclipai/db";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyBackCodexAuth, decideCodexAuthMerge, readSubscriptionAccountId, withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { copyBackGrokAuth, decideGrokAuthMerge, parseGrokAuthPayload, hasUsableGrokAuthValue } from "@paperclipai/adapter-grok-local/server";
import { WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { aiConnectionService } from "./ai-connections.js";
import { secretService } from "./secrets.js";
import { logActivity } from "./activity-log.js";
import { sanitizeAntigravityCredential } from "../vendor/paperclip-runner/index.js";
import { readLocalAiCredentialFile } from "./local-ai-credential-file.js";
import { reconcileRetainedGoogleCleanup, retainGoogleCredentialCleanup } from "./retained-google-credential-cleanup.js";
import { AntigravityAccountMismatchError, prepareAntigravityCredentialWriteback } from "./native-runtime/antigravity-runner-credentials.js";

export const managedAiCredentialWritebackBindingSchema = z.object({
  grantId: z.string().uuid(), secretId: z.string().uuid(), sessionEpoch: z.number().int().nonnegative(),
  versionSelector: z.union([z.literal("latest"), z.number().int().positive()]),
  google: z.object({ credentialSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
}).strict();
export type ManagedAiCredentialWritebackBinding = z.infer<typeof managedAiCredentialWritebackBindingSchema>;

type ReadAuth = () => Promise<Buffer>;

const authFileStrategies = {
  codex: {
    provider: "codex", connectionProvider: "openai", decideMerge: decideCodexAuthMerge,
    usable: (content: string) => readSubscriptionAccountId(Buffer.from(content)) !== null,
    copyBack: async (home: string, readSandboxAuth: ReadAuth) => {
      await copyBackCodexAuth({ hostAuthPath: join(home, "auth.json"), readSandboxAuth, log: () => {} });
    },
  },
  grok: {
    provider: "grok", connectionProvider: "xai", decideMerge: decideGrokAuthMerge,
    usable: (content: string) => {
      try {
        const parsed = parseGrokAuthPayload(JSON.parse(content));
        return parsed !== null && hasUsableGrokAuthValue(parsed.value);
      } catch { return false; }
    },
    copyBack: async (home: string, readSandboxAuth: ReadAuth) => {
      await copyBackGrokAuth({ hostHomeDir: home, readSandboxAuth, log: () => {} });
    },
  },
} as const;

export function managedAuthFileStrategy(harness: string) {
  return Object.hasOwn(authFileStrategies, harness) ? authFileStrategies[harness as keyof typeof authFileStrategies] : undefined;
}

/** Credential ownership survives the invocation home; reconnects and revocations win. */
export async function syncManagedAiCredentials(
  db: Db,
  companyId: string,
  binding: ManagedAiCredentialWritebackBinding,
  provider: keyof typeof authFileStrategies,
  fetchCredential: () => Promise<string | null>,
) {
  managedAiCredentialWritebackBindingSchema.parse(binding);
  const strategy = authFileStrategies[provider];
  const home = await mkdtemp(join(await realpath(tmpdir()), "paperclip-ai-credential-"));
  try {
    // Revocation or an explicit account replacement intentionally discards an old refresh.
    const account = async (database: Db) => {
      const [grant] = await database.select().from(connectionGrants).where(and(
        eq(connectionGrants.companyId, companyId), eq(connectionGrants.id, binding.grantId),
      )).for("update");
      if (!grant || grant.status !== "active") return null;
      const ref = grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
      if (!ref || ref.secretId !== binding.secretId ||
          (ref.versionSelector ?? "latest") !== binding.versionSelector) return null;
      const [secret] = await database.select().from(companySecrets).where(and(
        eq(companySecrets.companyId, companyId), eq(companySecrets.id, binding.secretId),
      )).for("update");
      if (!secret || secret.aiSessionEpoch !== binding.sessionEpoch) return null;
      const [connection] = await database.select().from(toolConnections).where(and(
        eq(toolConnections.companyId, companyId), eq(toolConnections.id, grant.connectionId),
      ));
      const ai = aiConnectionMetadataSchema.safeParse(connection?.config.ai);
      if (!connection || !ai.success || ai.data.provider !== strategy.connectionProvider || ai.data.method !== "subscription") return null;
      return { connection, grant };
    };
    const mutate = <T>(operation: (database: Db) => Promise<T>) => withAccountHomeSecretMutationLock(
      undefined, companyId, () => db.transaction(tx => operation(tx as unknown as Db)),
    );
    const current = await mutate(account);
    if (!current) return "binding_changed" as const;
    // Do not hold database or account locks while the provider exports its credential.
    const credential = await fetchCredential();
    if (credential === null) return "no_credentials" as const;
    // A partial provider write must replay, not be acknowledged as unchanged.
    if (!strategy.usable(credential)) {
      throw Object.assign(new Error("Managed credential snapshot invalid"), {
        credentialHandoffReason: "credential_snapshot_invalid" as const,
      });
    }
    const incoming = join(home, "incoming.json"), destination = join(home, "current.json");
    await writeFile(incoming, credential, { mode: 0o600 });
    const writeBack = () => mutate(async database => {
      const selected = await account(database);
      if (!selected) return "binding_changed" as const;
      const value = await aiConnectionService(database).credential(selected);
      await writeFile(destination, value, { mode: 0o600 });
      if (await strategy.decideMerge(incoming, destination, { errorLabel: "AI account refresh" }) !== 10) return "unchanged" as const;
      await secretService(database).rotate(binding.secretId, {
        value: credential, preserveAiSessionEpoch: true,
      }, { userId: selected.grant.subjectUserId });
      return "rotated" as const;
    });
    for (let attempt = 0; ; attempt++) {
      try {
        return await writeBack();
      } catch (error) {
        if (attempt >= 2 || (error as NodeJS.ErrnoException)?.code !== WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE) throw error;
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export function antigravityCredentialSha256(credential: string): string {
  return createHash("sha256").update(sanitizeAntigravityCredential(credential), "utf8").digest("hex");
}

type ManagedCredentialWritebackStage =
  | "retained_cleanup"
  | "mutation_lock"
  | "account_read"
  | "credential_rotate"
  | "handoff_advance"
  | "activity_log";

function hasWritebackStage(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if (typeof current === "object" && typeof (current as { credentialWritebackStage?: unknown }).credentialWritebackStage === "string") {
      return true;
    }
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

function attachWritebackStage(error: unknown, stage: ManagedCredentialWritebackStage): unknown {
  if (hasWritebackStage(error)) return error;
  if (error instanceof Error) {
    try {
      Object.assign(error, { credentialWritebackStage: stage });
      return error;
    } catch {
      return Object.assign(new Error(error.message, { cause: error }), { credentialWritebackStage: stage });
    }
  }
  return Object.assign(new Error("Managed credential writeback failed", { cause: error }), { credentialWritebackStage: stage });
}

async function withWritebackStage<T>(stage: ManagedCredentialWritebackStage, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw attachWritebackStage(error, stage);
  }
}

function isRetryableWritebackContentionError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    const code = typeof current === "object" ? (current as { code?: unknown }).code : undefined;
    if (code === WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE || code === "40P01" || code === "40001") {
      return true;
    }
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/** Only the selected Google generation may replace itself, and only with a proven same-account refresh. */
export async function syncManagedAntigravityCredential(
  db: Db,
  companyId: string,
  binding: ManagedAiCredentialWritebackBinding,
  fetchCredential: () => Promise<string | null>,
  seeded?: {
    expectedHash: string;
    advance: (database: Db, nextHash: string) => Promise<void>;
  },
) {
  const base = managedAiCredentialWritebackBindingSchema.parse(binding).google?.credentialSha256;
  if (!base) throw new Error("Managed credential binding is not a Google sign-in");
  const account = async (database: Db) => withWritebackStage("account_read", async () => {
    const [grant] = await database.select().from(connectionGrants).where(and(
      eq(connectionGrants.companyId, companyId), eq(connectionGrants.id, binding.grantId),
    )).for("update");
    if (!grant || grant.status !== "active") return null;
    const ref = grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
    if (!ref || ref.secretId !== binding.secretId || (ref.versionSelector ?? "latest") !== binding.versionSelector) return null;
    const [secret] = await database.select().from(companySecrets).where(and(
      eq(companySecrets.companyId, companyId), eq(companySecrets.id, binding.secretId),
    )).for("update");
    if (!secret || secret.aiSessionEpoch !== binding.sessionEpoch) return null;
    const [connection] = await database.select().from(toolConnections).where(and(
      eq(toolConnections.companyId, companyId), eq(toolConnections.id, grant.connectionId),
    ));
    const ai = aiConnectionMetadataSchema.safeParse(connection?.config.ai);
    if (!connection || !ai.success || ai.data.provider !== "google" || ai.data.method !== "subscription") return null;
    const saved = await aiConnectionService(database).credential({ connection, grant });
    let stored: string;
    try { stored = sanitizeAntigravityCredential(saved); }
    catch { return null; }
    if (createHash("sha256").update(stored, "utf8").digest("hex") !== (seeded?.expectedHash ?? base)) return null;
    return { connection, grant, stored };
  });
  const mutateOnce = async <T>(operation: (database: Db) => Promise<T>, defaultTxStage: ManagedCredentialWritebackStage) => {
    let enteredLock = false;
    try {
      return await withAccountHomeSecretMutationLock(
        undefined,
        companyId,
        async () => {
          enteredLock = true;
          return withWritebackStage(defaultTxStage, () =>
            db.transaction(tx => operation(tx as unknown as Db)),
          );
        },
      );
    } catch (error) {
      throw attachWritebackStage(error, enteredLock ? defaultTxStage : "mutation_lock");
    }
  };
  const mutate = async <T>(operation: (database: Db) => Promise<T>, defaultTxStage: ManagedCredentialWritebackStage = "account_read") => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await mutateOnce(operation, defaultTxStage);
      } catch (error) {
        if (attempt >= 2 || !isRetryableWritebackContentionError(error)) throw error;
      }
    }
  };
  const current = await mutate(account, "account_read");
  if (!current) return "binding_changed" as const;
  const credential = await fetchCredential();
  if (credential === null) return "no_credentials" as const;
  let incoming: string;
  try { incoming = sanitizeAntigravityCredential(credential); }
  catch {
    throw Object.assign(new Error("Managed credential snapshot invalid"), {
      credentialHandoffReason: "credential_snapshot_invalid" as const,
    });
  }
  if (incoming === current.stored) return "unchanged" as const;
  if (seeded) {
    const previous = JSON.parse(current.stored);
    const token = JSON.parse(incoming).refresh_token;
    if (token === previous.refresh_token) return "unchanged" as const;
    // Only settle prior local retained cleanup when this run actually rotated
    // the refresh token. Read-only / unchanged settlements never mutate the
    // saved grant and must not strand lease teardown behind an unrelated local cleanup.
    await withWritebackStage("retained_cleanup", () =>
      reconcileRetainedGoogleCleanup({ companyId, accountKey: binding.grantId }),
    );
    const rotated = sanitizeAntigravityCredential(JSON.stringify({ ...previous, refresh_token: token }));
    return mutate(async database => {
      const selected = await account(database);
      if (!selected) return "binding_changed" as const;
      await withWritebackStage("credential_rotate", () =>
        secretService(database).rotate(binding.secretId, { value: rotated, preserveAiSessionEpoch: true },
          { userId: selected.grant.subjectUserId }),
      );
      await withWritebackStage("handoff_advance", () =>
        seeded.advance(database, antigravityCredentialSha256(rotated)),
      );
      await withWritebackStage("activity_log", () =>
        logActivity(database, { companyId, actorType: "system", actorId: "credential_refresh",
          action: "ai_connection.credential_refreshed", entityType: "tool_connection", entityId: selected.connection.id,
          details: { provider: "google", grantId: selected.grant.id } }),
      );
      return "rotated" as const;
    }, "credential_rotate");
  }
  await withWritebackStage("retained_cleanup", () =>
    reconcileRetainedGoogleCleanup({ companyId, accountKey: binding.grantId }),
  );
  const accountEmail = current.grant.providerTenant?.name;
  const refuse = async (reason: string) => {
    await mutate(database => withWritebackStage("activity_log", () =>
      logActivity(database, { companyId, actorType: "system", actorId: "credential_refresh",
        action: "ai_connection.credential_refresh_refused", entityType: "tool_connection", entityId: current.connection.id,
        details: { provider: "google", grantId: current.grant.id, reason } }),
    ), "activity_log");
    return "account_refused" as const;
  };
  if (!accountEmail) return refuse("This Google connection has no saved account to compare the refreshed sign-in with, so it was not saved. Reconnect the Google account.");
  const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-google-writeback-")));
  const tokenPath = join(home, "antigravity-acp", "acp_token.json");
  try {
    await mkdir(join(home, "antigravity-acp"), { mode: 0o700 });
    await writeFile(tokenPath, incoming, { flag: "wx", mode: 0o600 });
  } catch (error) {
    await rm(home, { recursive: true, force: true });
    throw error;
  }
  const persistVerified = async (verified: string) => {
    const writeBack = () => mutate(async database => {
      const selected = await account(database);
      if (!selected || selected.grant.providerTenant?.name?.toLowerCase() !== accountEmail.toLowerCase()) return "binding_changed" as const;
      if (verified === selected.stored) return "unchanged" as const;
      await withWritebackStage("credential_rotate", () =>
        secretService(database).rotate(binding.secretId, { value: verified, preserveAiSessionEpoch: true }, { userId: selected.grant.subjectUserId }),
      );
      await withWritebackStage("activity_log", () =>
        logActivity(database, { companyId, actorType: "system", actorId: "credential_refresh",
          action: "ai_connection.credential_refreshed", entityType: "tool_connection", entityId: selected.connection.id,
          details: { provider: "google", grantId: selected.grant.id } }),
      );
      return "rotated" as const;
    }, "credential_rotate");
    return writeBack();
  };
  let settledOutcome: "rotated" | "unchanged" | "binding_changed" | "account_refused" | undefined;
  let accountMismatched = false;
  const verifyAndPersist = async (): Promise<"rotated" | "unchanged" | "binding_changed" | "account_refused"> => {
    if (settledOutcome === undefined) {
      if (accountMismatched) {
        settledOutcome = await refuse("The refreshed Google sign-in belongs to a different Google account than this connection, so it was not saved.");
      } else {
        // Re-read the private home's current credential on every retry: a failed
        // verification may have rotated the refresh token inside `home` before
        // throwing (e.g., transient userinfo failure).
        const latest = await readLocalAiCredentialFile(tokenPath);
        let verified: string | undefined;
        try {
          verified = await prepareAntigravityCredentialWriteback({
            originalCredential: current.stored,
            refreshedCredential: latest,
            managedHome: home,
            accountEmail,
          });
        } catch (error) {
          if (error instanceof AntigravityAccountMismatchError) {
            accountMismatched = true;
            settledOutcome = await refuse("The refreshed Google sign-in belongs to a different Google account than this connection, so it was not saved.");
          } else {
            throw error;
          }
        }
        if (settledOutcome === undefined) {
          settledOutcome = await persistVerified(verified!);
        }
      }
    }
    await rm(home, { recursive: true, force: true });
    return settledOutcome;
  };
  try {
    return await verifyAndPersist();
  } catch (error) {
    retainGoogleCredentialCleanup({
      scope: { companyId, accountKey: current.grant.id },
      home,
      cleanup: async () => { await verifyAndPersist(); },
    });
    throw error;
  }
}

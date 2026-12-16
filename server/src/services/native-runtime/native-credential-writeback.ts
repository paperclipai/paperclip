import { join, posix, resolve } from "node:path";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { acpxRuntimeSessionDirectoryName, type NativeExecutionInput, type NativeSession } from "../../vendor/paperclip-runner/index.js";
import { managedAuthFileStrategy, syncManagedAiCredentials, syncManagedAntigravityCredential, type ManagedAiCredentialWritebackBinding } from "../managed-ai-credential-writeback.js";
import { bindAntigravityCredentialTurn } from "./antigravity-runner-credentials.js";
import { bindManagedNativeCredentialTurn } from "./managed-native-credentials.js";
import { createNativeCredentialStore } from "./native-credential-store.js";
import type { LiveCredentialWriteback } from "./native-credential-updates.js";

type NativeCredentialWriteback = {
  liveWriteback?: LiveCredentialWriteback;
  bindTurn?: (session: NativeSession) => NativeSession;
};

export function prepareNativeCredentialWriteback(input: {
  db: Db;
  companyId: string;
  runId: string;
  binding?: ManagedAiCredentialWritebackBinding;
  provider: NativeExecutionInput["provider"];
  root: string;
  sessionId: string;
  preconfiguredHome: boolean;
  destinationHome?: string | null;
  antigravityCredential?: { home: string | null; credential?: string } | null;
  remote?: { root: string; runner: Pick<CommandManagedRuntimeRunner, "execute"> };
}): NativeCredentialWriteback | undefined {
  const { provider, binding, destinationHome, remote, antigravityCredential } = input;
  const harness = provider.kind === "acpx" ? provider.agent : provider.kind;
  const strategy = managedAuthFileStrategy(harness);
  if (!strategy && !antigravityCredential?.credential) return;
  if (strategy && input.preconfiguredHome) return {};
  const relativeHome = provider.kind === "acpx"
    ? `acpx/acpx/${acpxRuntimeSessionDirectoryName(input.sessionId)}/${harness}-home` : "codex-home";
  const runtimeHome = provider.kind === "acpx"
    ? resolve(resolvePaperclipInstanceRoot(), "runtime", "paperclip-runner", relativeHome) : join(input.root, relativeHome);

  if (antigravityCredential?.home && antigravityCredential.credential) {
    const { home: managedHome, credential } = antigravityCredential;
    const runtimeStore = createNativeCredentialStore({
      filename: "acp_token.json", localHome: join(runtimeHome, "antigravity-acp"),
      ...(remote && { remoteHome: posix.join(remote.root, relativeHome, "antigravity-acp"), runner: remote.runner }),
    });
    const google = binding?.google;
    if (!google || !binding) return { bindTurn: session => bindAntigravityCredentialTurn(session, {
      managedHome, credential, runtimeHome, runtimeStore: remote ? runtimeStore : undefined,
    }) };
    const cli = createNativeCredentialStore({
      filename: "antigravity-oauth-token", localHome: join(runtimeHome, "antigravity-cli"),
      ...(remote && { remoteHome: posix.join(remote.root, relativeHome, "antigravity-cli"), runner: remote.runner }),
    });
    const read = async () => {
      let token: string;
      try { token = await cli.read(); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return runtimeStore.read();
      }
      const refresh: unknown = JSON.parse(token)?.token?.refresh_token;
      if (typeof refresh !== "string" || !refresh) throw new Error("Invalid AGY refresh token");
      return JSON.stringify({ ...JSON.parse(credential), refresh_token: refresh });
    };
    const synchronize = async (retiring = false) => {
      const run = and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId));
      const [owner] = await input.db.select({ hash: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'runnerGoogleCredentialHash'` })
        .from(heartbeatRuns).where(run);
      if (!owner) throw new Error("Google credential run unavailable");
      const outcome = await syncManagedAntigravityCredential(input.db, input.companyId, binding, async () => {
        try { return await read(); }
        catch (error) { if (retiring && (error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
      }, {
        expectedHash: owner.hash ?? google.credentialSha256,
        advance: async (database, hash) => {
          const updated = await database.update(heartbeatRuns).set({
            contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ runnerGoogleCredentialHash: hash })}::jsonb`,
          }).where(and(run, sql`${heartbeatRuns.contextSnapshot}->>'runnerGoogleCredentialHash' is not distinct from ${owner.hash}`))
            .returning({ id: heartbeatRuns.id });
          if (!updated.length) throw new Error("Google credential run changed");
        },
      });
      if (!retiring && outcome === "no_credentials") throw new Error("Native credential snapshot unavailable");
    };
    return {
      liveWriteback: { provider: harness, synchronize },
      bindTurn: session => bindAntigravityCredentialTurn(session, {
        managedHome, credential, runtimeHome, runtimeStore, saveRotation: () => synchronize(true),
        cleanupScope: { companyId: input.companyId, accountKey: binding.grantId },
        deferHandoffToClose: true,
      }),
    };
  }

  if (!strategy) return;
  const store = createNativeCredentialStore({ filename: "auth.json", localHome: runtimeHome,
    ...(remote ? { remoteHome: posix.join(remote.root, relativeHome), runner: remote.runner } : {}) });
  const synchronize = binding ? async () => {
    const outcome = await syncManagedAiCredentials(input.db, input.companyId, binding, strategy.provider, store.read);
    if (outcome === "no_credentials") throw new Error("Native credential snapshot unavailable");
  } : undefined;
  return {
    liveWriteback: synchronize ? { provider: harness, synchronize } : undefined,
    bindTurn: destinationHome ? session => bindManagedNativeCredentialTurn(session, {
      copyBack: synchronize ? async () => {} : async () => {
        await strategy.copyBack(destinationHome, async () => Buffer.from(await store.read()));
      },
      retire: synchronize, remove: store.remove,
    }) : undefined,
  };
}

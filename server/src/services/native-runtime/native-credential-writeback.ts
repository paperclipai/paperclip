import { join, posix, resolve } from "node:path";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import type { Db } from "@paperclipai/db";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { acpxRuntimeSessionDirectoryName, type NativeExecutionInput, type NativeSession } from "../../vendor/paperclip-runner/index.js";
import { managedAuthFileStrategy, syncManagedAiCredentials, type ManagedAiCredentialWritebackBinding } from "../managed-ai-credential-writeback.js";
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
  // Operator-owned auth files still report updates without granting tenant writeback.
  if (strategy && input.preconfiguredHome) return {};
  const relativeHome = provider.kind === "acpx"
    ? `acpx/acpx/${acpxRuntimeSessionDirectoryName(input.sessionId)}/${harness}-home` : "codex-home";
  const runtimeHome = provider.kind === "acpx"
    ? resolve(resolvePaperclipInstanceRoot(), "runtime", "paperclip-runner", relativeHome) : join(input.root, relativeHome);

  if (antigravityCredential?.home && antigravityCredential.credential) {
    const { home: managedHome, credential } = antigravityCredential;
    // Google account verification can rotate the token. Export only after the process stops.
    const runtimeStore = remote ? createNativeCredentialStore({
      filename: "acp_token.json", localHome: join(runtimeHome, "antigravity-acp"),
      remoteHome: posix.join(remote.root, relativeHome, "antigravity-acp"), runner: remote.runner,
    }) : undefined;
    return { bindTurn: session => bindAntigravityCredentialTurn(session, { managedHome, credential, runtimeHome, runtimeStore }) };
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

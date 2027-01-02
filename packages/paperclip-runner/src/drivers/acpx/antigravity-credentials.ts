import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ANTIGRAVITY_CLI_TOKEN_DIR, ANTIGRAVITY_CLI_TOKEN_FILE,
  antigravityCliStoredTokenFromCanonical, canonicalAntigravityCredentialFromCliToken, sanitizeAntigravityCredential,
} from "./antigravity-auth.js";
import { stageManagedCodexCredential, type AcpxProviderLifetimeLease } from "./codex-credentials.js";

export const ANTIGRAVITY_AUTH_ENV = "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET";

async function settleAllOrThrow<T>(operations: readonly Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(operations);
  const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (rejected !== undefined) throw rejected.reason;
  return results.map((result) => (result as PromiseFulfilledResult<T>).value);
}

async function ensurePrivateSubdir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const metadata = await lstat(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0
    || metadata.uid !== process.getuid?.() || await realpath(path) !== path) {
    throw new Error("Antigravity credential home is unsafe");
  }
}

/** The controller's selected credential crosses stdio admission once, then lives
 * only in a private, fenced native home. It never enters provider environment.
 */
export async function stageManagedAntigravityCredential(input: {
  agentHomeDirectory: string;
  environment?: NodeJS.ProcessEnv;
  /** Unchanged copies may be omitted; consumed refresh rotations always survive. */
  retainRefresh?: () => boolean;
}): Promise<AcpxProviderLifetimeLease> {
  const source = input.environment ?? {};
  const rawInline = source[ANTIGRAVITY_AUTH_ENV];
  const inline = typeof rawInline === "string" && rawInline.trim().length > 0 ? rawInline : undefined;
  const key = source.GEMINI_API_KEY?.trim();
  if (Boolean(inline) === Boolean(key)) throw new Error("Antigravity requires exactly one selected runtime credential");
  const canonical = inline ? sanitizeAntigravityCredential(inline) : undefined;
  const acpDirectory = join(input.agentHomeDirectory, "antigravity-acp");
  const cliDirectory = join(input.agentHomeDirectory, ANTIGRAVITY_CLI_TOKEN_DIR);
  const cliToken = join(cliDirectory, ANTIGRAVITY_CLI_TOKEN_FILE);
  const legacyToken = join(acpDirectory, "acp_token.json");
  const cliLog = join(input.agentHomeDirectory, "cli.log");
  const refresh = join(acpDirectory, "auth-refresh.json");
  await settleAllOrThrow([
    ensurePrivateSubdir(acpDirectory),
    ensurePrivateSubdir(cliDirectory),
  ]);
  // Reuse the established crash scrub, durable cleanup intent, crash quarantine,
  // and inherited quorum, extending them to cover the CLI token and log paths.
  const lease = await stageManagedCodexCredential({
    agentHomeDirectory: acpDirectory,
    environment: canonical ? { PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET: canonical } : { OPENAI_API_KEY: key },
    additionalCleanupPaths: [cliToken, legacyToken, cliLog],
  });
  try {
    // cliToken, legacyToken, and cliLog were already scrubbed durably above;
    // overlap clearing stale refresh handoffs with writing the new CLI token.
    await settleAllOrThrow([
      rm(refresh, { force: true }),
      rm(`${refresh}.tmp`, { force: true }),
      ...(canonical
        ? [writeFile(cliToken, antigravityCliStoredTokenFromCanonical(canonical), { flag: "wx", mode: 0o600 })]
        : []),
    ]);
  } catch (error) {
    await rm(cliToken, { force: true });
    await lease.close();
    throw error;
  }
  let closed = false;
  let tokenProcessed = false;
  let closing: Promise<void> | undefined;
  return {
    lifetimeFenceCandidates: lease.lifetimeFenceCandidates,
    lifetimeFenceFds: lease.lifetimeFenceFds,
    activateLifetimeOwner: pid => lease.activateLifetimeOwner(pid),
    close() {
      if (closed) return Promise.resolve();
      return closing ??= (async () => {
        if (canonical && !tokenProcessed) {
          const handle = await open(cliToken, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()
              || (stat.mode & 0o777) !== 0o600 || stat.size > 65_536) throw new Error("Antigravity refreshed credential is unsafe");
            const buffer = Buffer.alloc(65_537);
            try {
              let size = 0;
              while (size < buffer.length) {
                const read = await handle.read(buffer, size, buffer.length - size, size);
                if (!read.bytesRead) break;
                size += read.bytesRead;
              }
              if (size > 65_536) throw new Error("Antigravity refreshed credential exceeds its bound");
              const raw = buffer.subarray(0, size).toString("utf8");
              const refreshed = canonicalAntigravityCredentialFromCliToken(raw, canonical).credential;
              // Failed/cancelled startup can still consume a refresh token.
              // Admission controls retaining an unchanged copy, never rotation.
              if (refreshed !== canonical || (input.retainRefresh?.() ?? true)) {
                await rm(`${refresh}.tmp`, { force: true });
                const handoff = await open(`${refresh}.tmp`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
                try { await handoff.writeFile(refreshed); await handoff.sync(); } finally { await handoff.close(); }
                await rename(`${refresh}.tmp`, refresh);
                const parent = await open(acpDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
                try { await parent.sync(); } finally { await parent.close(); }
              }
            } finally { buffer.fill(0); await rm(`${refresh}.tmp`, { force: true }); }
          } finally { await handle.close(); }
          // A failed underlying lease close must retry that same lease without
          // reopening the token removed only after this durable handoff.
          tokenProcessed = true;
        }
        await settleAllOrThrow([
          rm(cliToken, { force: true }),
          rm(legacyToken, { force: true }),
          rm(cliLog, { force: true }),
          rm(join(acpDirectory, "logs"), { recursive: true, force: true }),
        ]);
        await lease.close();
        closed = true;
      })().finally(() => { closing = undefined; });
    },
  };
}

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolvePaperclipInstanceRootForAdapter } from "@paperclipai/adapter-utils/server-utils";

// `GROK_HOME` replaces `~/.grok` and holds `auth.json` plus session history.
// Unlike Codex, a Grok `auth.json` has no fixed top-level key: it
// holds exactly one key, and that key is a composite `<issuer>::<uuid>` value.
// This module resolves the company-scoped home path and reads its usable-auth
// shape. It never writes to the managed home itself; {@link
// promoteGrokDeviceLoginCredential} in `adapter-auth-promotion.ts` owns that
// write. {@link stageGrokHomeForSync} writes only to a fresh, private staging
// directory it creates for a sandbox run.

const AUTH_FILE_NAME = "auth.json";

/** Inspect only the selected private home, never Grok's remote registry. */
export async function grokHomeHasSession(home: string, sessionId: string): Promise<boolean> {
  if (!home || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) return false;
  let remaining = 5000;
  async function inspect(directory: string, depth: number): Promise<boolean> {
    let entries;
    try { entries = await fs.opendir(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    for await (const entry of entries) {
      if (--remaining < 0) return false;
      if (entry.isSymbolicLink()) continue;
      if ((entry.isFile() || entry.isDirectory()) &&
          (entry.name === sessionId || entry.name.startsWith(`${sessionId}.`))) return true;
      if (entry.isDirectory() && depth > 0 && await inspect(path.join(directory, entry.name), depth - 1)) return true;
    }
    return false;
  }
  return inspect(path.join(home, "sessions"), 2);
}

/**
 * The allowlist of managed `GROK_HOME` entries that the grok-local adapter
 * stages into the sandbox `home` asset (see {@link stageGrokHomeForSync}).
 * Paperclip writes instructions and skills under the workspace, not under the
 * Grok home, so the credential file is the only entry a sandbox run needs.
 */
export const GROK_SYNC_ALLOWLIST = ["auth.json"] as const;

// Matches the composite `<issuer>::<uuid>` top-level key. The issuer is a
// non-empty string — an OIDC issuer URL such as `https://issuer.x.ai` holds
// colons of its own — so this anchors on the LAST `::` before a standard
// 8-4-4-4-12 hex UUID at the end of the string (the greedy `.+` backtracks
// to that last separator).
const GROK_UUID_IDENTITY_KEY_RE =
  /^.+::[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const GROK_CURSOR_IDENTITY_KEY_RE = /^cursor::[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GROK_IDENTITY_KEY_RE =
  /^(?:.+::[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|cursor::[A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

const ALLOWED_CURSOR_OIDC_ISSUERS = new Set(["https://cursor.com"]);
const ALLOWED_CURSOR_API_ORIGINS = new Set([
  "https://api2.cursor.sh",
  "https://api2direct.cursor.sh",
]);
const ALLOWED_XAI_API_ORIGINS = new Set(["https://api.x.ai"]);
const DEFAULT_CURSOR_API_ORIGIN = "https://api2.cursor.sh";
const DEFAULT_XAI_API_ORIGIN = "https://api.x.ai";
const VERIFY_GROK_TIMEOUT_MS = 15_000;

function nonEmpty(value: string | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseStrictHttpsOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  return parsed.origin;
}

export function isGrokUuidIdentityKey(identityKey: string): boolean {
  return GROK_UUID_IDENTITY_KEY_RE.test(identityKey);
}

export function isSameGrokAuthAccount(left: GrokAuthPayload, right: GrokAuthPayload): boolean {
  if (left.identityKey !== right.identityKey) return false;
  if (GROK_UUID_IDENTITY_KEY_RE.test(left.identityKey)) return true;
  const leftRefresh = typeof left.value.refresh_token === "string" ? left.value.refresh_token.trim() : "";
  const rightRefresh = typeof right.value.refresh_token === "string" ? right.value.refresh_token.trim() : "";
  return leftRefresh.length > 0 && leftRefresh === rightRefresh;
}

export interface GrokAuthOrigin {
  kind: "xai" | "cursor";
  apiOrigin: string;
}

export function resolveGrokAuthOrigin(payload: GrokAuthPayload): GrokAuthOrigin | null {
  const isCursorKey = GROK_CURSOR_IDENTITY_KEY_RE.test(payload.identityKey);
  const oidcIssuerRaw = payload.value.oidc_issuer;
  let issuerOrigin: string | null = null;
  if (oidcIssuerRaw !== undefined && oidcIssuerRaw !== null) {
    if (typeof oidcIssuerRaw !== "string") return null;
    issuerOrigin = parseStrictHttpsOrigin(oidcIssuerRaw);
    if (isCursorKey && (!issuerOrigin || !ALLOWED_CURSOR_OIDC_ISSUERS.has(issuerOrigin))) {
      return null;
    }
  }
  const isCursor = isCursorKey || (issuerOrigin !== null && ALLOWED_CURSOR_OIDC_ISSUERS.has(issuerOrigin));
  const apiOriginRaw = payload.value.api_origin;
  if (apiOriginRaw === undefined || apiOriginRaw === null) {
    return {
      kind: isCursor ? "cursor" : "xai",
      apiOrigin: isCursor ? DEFAULT_CURSOR_API_ORIGIN : DEFAULT_XAI_API_ORIGIN,
    };
  }
  const parsedOrigin = parseStrictHttpsOrigin(apiOriginRaw);
  if (!parsedOrigin) return null;
  if (isCursor) {
    return ALLOWED_CURSOR_API_ORIGINS.has(parsedOrigin) ? { kind: "cursor", apiOrigin: parsedOrigin } : null;
  }
  return ALLOWED_XAI_API_ORIGINS.has(parsedOrigin) ? { kind: "xai", apiOrigin: parsedOrigin } : null;
}

export async function verifyGrokAuthPayload(
  payload: GrokAuthPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!hasUsableGrokAuthValue(payload.value)) return false;
  const origin = resolveGrokAuthOrigin(payload);
  if (!origin) return false;
  const token = payload.value.key;
  if (typeof token !== "string") return false;
  try {
    const response = origin.kind === "cursor"
      ? await fetchImpl(`${origin.apiOrigin}/aiserver.v1.DashboardService/GetMe`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
          redirect: "error",
          signal: AbortSignal.timeout(VERIFY_GROK_TIMEOUT_MS),
        })
      : await fetchImpl(`${origin.apiOrigin}/v1/models`, {
          headers: { Authorization: `Bearer ${token}` },
          redirect: "error",
          signal: AbortSignal.timeout(VERIFY_GROK_TIMEOUT_MS),
        });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** One parsed Grok auth payload: the composite identity key and its value object. */
export interface GrokAuthPayload {
  identityKey: string;
  value: Record<string, unknown>;
}

/**
 * Parses a decoded JSON value into a {@link GrokAuthPayload}. Returns null when
 * the value is not an object, holds zero or more than one top-level key, or the
 * single key does not match the `<issuer>::<uuid>` shape, or its value is not an
 * object. Never assumes a fixed key name.
 */
export function parseGrokAuthPayload(raw: unknown): GrokAuthPayload | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const keys = Object.keys(raw as Record<string, unknown>);
  if (keys.length !== 1) return null;
  const [identityKey] = keys as [string];
  if (!GROK_IDENTITY_KEY_RE.test(identityKey)) return null;
  const value = (raw as Record<string, unknown>)[identityKey];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return { identityKey, value: value as Record<string, unknown> };
}

/** True when the payload value holds the two fields a run needs to authenticate. */
export function hasUsableGrokAuthValue(value: Record<string, unknown>): boolean {
  const key = value.key;
  const refreshToken = value.refresh_token;
  return (
    typeof key === "string" &&
    key.trim().length > 0 &&
    typeof refreshToken === "string" &&
    refreshToken.trim().length > 0
  );
}

/**
 * True when `home` has a usable `auth.json`: a single `<issuer>::<uuid>`
 * top-level key whose value holds a non-empty `key` and `refresh_token`. A
 * missing file, invalid JSON, or an unusable shape all resolve false.
 */
export async function grokHomeHasUsableAuth(home: string): Promise<boolean> {
  const authPath = path.join(home, AUTH_FILE_NAME);
  try {
    const raw = await fs.readFile(authPath, "utf8");
    const parsed = parseGrokAuthPayload(JSON.parse(raw));
    return parsed !== null && hasUsableGrokAuthValue(parsed.value);
  } catch {
    return false;
  }
}

/**
 * Resolves the managed Grok home directory. With a `companyId`, it resolves the
 * company-scoped home under the Paperclip instance tree, the same isolation
 * boundary `resolveManagedCodexHomeDir` uses. Without one, it resolves the
 * instance-global home, which a promotion must never write.
 */
export function resolveManagedGrokHomeDir(
  env: NodeJS.ProcessEnv,
  companyId?: string,
): string {
  const instanceRoot = resolvePaperclipInstanceRootForAdapter({
    homeDir: nonEmpty(env.PAPERCLIP_HOME) ?? undefined,
    instanceId: nonEmpty(env.PAPERCLIP_INSTANCE_ID) ?? undefined,
    env,
  });
  return companyId
    ? path.resolve(instanceRoot, "companies", companyId, "grok-home")
    : path.resolve(instanceRoot, "grok-home");
}

export interface StageGrokHomeForSyncOptions {
  /** Run id, used only to make the staged temp-dir name traceable in logs. */
  runId?: string;
}

/**
 * Reads `candidate` and dereferences a symlink to its target bytes. Returns
 * null for a missing file or a dangling symlink (both resolve to `ENOENT`);
 * any other read error propagates to the caller.
 */
async function readFileBytesIfPresent(candidate: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Stages exactly {@link GROK_SYNC_ALLOWLIST} from `effectiveGrokHome` into a
 * fresh private temp dir and returns its path, for registration as the sandbox
 * `home` asset. Mirrors `stageCodexHomeForSync` in the codex-local adapter.
 *
 * - **The symlink is dereferenced to bytes** — the single-use `auth.json`
 *   credential (a symlink into the shared source home) lands as a real file,
 *   never a dangling link.
 * - **A missing `auth.json` is not an error** — a company with no completed
 *   device login yet stages an empty directory.
 * - **`mkdtemp` guarantees the staged dir is `0700`** on POSIX, and the staged
 *   `auth.json` is written `0600` (least privilege).
 * - **Fail-closed** — any *unexpected* I/O error removes the partial temp dir
 *   and re-throws, so a run never proceeds with a partial staged home.
 *
 * The caller owns removing the returned dir on run teardown.
 */
export async function stageGrokHomeForSync(
  effectiveGrokHome: string,
  options: StageGrokHomeForSyncOptions = {},
): Promise<string> {
  const runIdPart = nonEmpty(options.runId ?? undefined);
  const stagedHome = await fs.mkdtemp(
    path.join(os.tmpdir(), `paperclip-grok-home-sync-${runIdPart ? `${runIdPart}-` : ""}`),
  );
  try {
    for (const entry of GROK_SYNC_ALLOWLIST) {
      const bytes = await readFileBytesIfPresent(path.join(effectiveGrokHome, entry));
      if (bytes === null) continue;
      const target = path.join(stagedHome, entry);
      await fs.writeFile(target, bytes, { mode: 0o600 });
      // Explicit chmod so the mode is 0600 regardless of the process umask.
      await fs.chmod(target, 0o600);
    }
    return stagedHome;
  } catch (error) {
    // Fail-closed: never hand back a partial staged home. Remove the temp dir
    // we created before propagating the failure.
    await fs.rm(stagedHome, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readlink, rename, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { antigravityPrivateEnvironment, checkAntigravityPrivateHome, retireAntigravityProcess } from "./antigravity-process.js";
import { antigravityNativeDistributionSpec } from "./antigravity-installation.js";
import { AntigravityRuntimeUnavailableError } from "./antigravity-runtime-unavailable.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { verifyNativeAcpxInstallation, type VerifiedAcpxCommandLease } from "./installation-integrity.js";

const CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const TOKEN_URI = "https://oauth2.googleapis.com/token";
const SCOPES = ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/aicode"];
const EXTRA_ALLOWED_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];
const ALL_ALLOWED_SCOPES = [...SCOPES, ...EXTRA_ALLOWED_SCOPES];
const CLI_CALLBACK_ORIGIN = "https://antigravity.google";
const CLI_CALLBACK_PATHNAME = "/oauth-callback";
export const ANTIGRAVITY_CLI_TOKEN_DIR = "antigravity-cli";
export const ANTIGRAVITY_CLI_TOKEN_FILE = "antigravity-oauth-token";
const MAX_BYTES = 64 * 1024;
const MAX_REDIRECT_URL_LENGTH = 4096;
const MAX_REDIRECT_CODE_LENGTH = 2048;
const MAX_BAD_REDIRECT_ATTEMPTS = 5;
const MAX_USED_CODE_DIGESTS = 1024;
const DISALLOWED_PRINTABLE_ASCII = /[^\x21-\x7E]/;
const LOGIN_ERROR = "Google sign-in did not complete. Start sign-in again.";
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const verifiedCredentials = new Map<string, { credential: string; accountEmail: string }>();
const activeBrowserHomes = new Set<string>();
const usedRedirectCodeDigests = new Set<string>();
const activeConsumerRefreshes = new Map<string, Promise<void>>();
const retainedConsumerRefreshCleanups = new Map<string, Promise<void>>();

function recordUsedRedirectCodeDigest(digest: string): void {
  usedRedirectCodeDigests.add(digest);
  while (usedRedirectCodeDigests.size > MAX_USED_CODE_DIGESTS) {
    const oldest = usedRedirectCodeDigests.values().next().value;
    if (oldest === undefined) break;
    usedRedirectCodeDigests.delete(oldest);
  }
}

export type AntigravityBrowserLoginFailureReason = "runtime_unavailable" | "start_failed" | "login_incomplete" | "aborted";

const FAILURE_MESSAGES: Readonly<Record<AntigravityBrowserLoginFailureReason, string>> = {
  runtime_unavailable: "This server does not have the current Google Antigravity runtime, so Google sign-in cannot start. Use a Google API key instead, or update Paperclip on this server.",
  start_failed: "Google sign-in could not start on this server. Start sign-in again.",
  login_incomplete: LOGIN_ERROR,
  aborted: LOGIN_ERROR,
};

export type AntigravityBrowserLoginState = {
  authorizationUrl?: string;
  outcome?: "success" | "failure";
  error?: string;
  /** Relay a user-pasted callback URL or authorization code to `agy acp --login`. */
  submitRedirect?: (rawRedirectUrl: string) => Promise<void>;
  /** Resolves only after physical process retirement and lease release. */
  abort(): Promise<void>;
};

const safeTokenText = (entry: unknown, max: number): entry is string =>
  typeof entry === "string" && entry.length > 0 && entry.length <= max && !/[\x00-\x20\x7f]/.test(entry);

/** Pure validation for the native credential projection and refresh writeback.
 * Accepts both legacy `acp_token.json` credentials (with `client_secret`) and
 * `agy` CLI credentials (`auth_method: "consumer"`, optional `client_secret`).
 */
export function sanitizeAntigravityCredential(serialized: string): string {
  if (Buffer.byteLength(serialized) > MAX_BYTES) throw new Error("Invalid Antigravity credential");
  let value: Record<string, unknown>;
  try { value = record(JSON.parse(serialized)); } catch { throw new Error("Invalid Antigravity credential"); }
  const authMethod = value.auth_method === undefined ? undefined : value.auth_method;
  if (authMethod !== undefined && authMethod !== "consumer") throw new Error("Invalid Antigravity credential");
  const hasClientSecret = value.client_secret !== undefined;
  if (hasClientSecret ? !safeTokenText(value.client_secret, 1024) : authMethod !== "consumer") {
    throw new Error("Invalid Antigravity credential");
  }
  if (value.client_id !== CLIENT_ID || value.token_uri !== TOKEN_URI
    || !safeTokenText(value.refresh_token, 16_384)
    || !Array.isArray(value.scopes) || value.scopes.length > ALL_ALLOWED_SCOPES.length
    || !value.scopes.every(scope => typeof scope === "string" && ALL_ALLOWED_SCOPES.includes(scope))
    || !SCOPES.every(scope => (value.scopes as unknown[]).includes(scope))
    || new Set(value.scopes).size !== value.scopes.length
    || (value.project_id !== undefined && !safeTokenText(value.project_id, 1024))) {
    throw new Error("Invalid Antigravity credential");
  }
  const canonicalScopes = ALL_ALLOWED_SCOPES.filter(scope => (value.scopes as unknown[]).includes(scope));
  return JSON.stringify({
    client_id: CLIENT_ID,
    ...(hasClientSecret ? { client_secret: value.client_secret } : {}),
    refresh_token: value.refresh_token,
    token_uri: TOKEN_URI,
    scopes: canonicalScopes,
    ...(value.project_id !== undefined ? { project_id: value.project_id } : {}),
    ...(authMethod !== undefined ? { auth_method: authMethod } : {}),
  });
}

/** Project Paperclip's canonical Google credential into `agy`'s file-backed `antigravity-oauth-token`. */
export function antigravityCliStoredTokenFromCanonical(canonicalCredential: string): string {
  const canonical = sanitizeAntigravityCredential(canonicalCredential);
  const parsed = record(JSON.parse(canonical));
  return JSON.stringify({
    token: {
      access_token: "expired",
      token_type: "Bearer",
      refresh_token: parsed.refresh_token,
      expiry: "2000-01-01T00:00:00Z",
    },
    auth_method: "consumer",
  });
}

/** Extract a canonical Paperclip Google credential from `agy`'s `antigravity-oauth-token`. */
export function canonicalAntigravityCredentialFromCliToken(
  cliTokenSerialized: string,
  baseCanonical?: string,
): { credential: string; accessToken?: string; idTokenEmail?: string } {
  if (Buffer.byteLength(cliTokenSerialized) > MAX_BYTES) throw new Error("Invalid Antigravity credential");
  let parsed: Record<string, unknown>;
  try { parsed = record(JSON.parse(cliTokenSerialized)); } catch { throw new Error("Invalid Antigravity credential"); }
  const token = record(parsed.token);
  const refreshToken = token.refresh_token;
  if (!safeTokenText(refreshToken, 16_384)) throw new Error("Invalid Antigravity credential");
  const accessToken = safeTokenText(token.access_token, 16_384) ? token.access_token : undefined;
  const idTokenEmail = typeof parsed.id_token_email === "string" && parsed.id_token_email.includes("@")
    ? parsed.id_token_email.trim() : undefined;
  if (baseCanonical) {
    const base = record(JSON.parse(sanitizeAntigravityCredential(baseCanonical)));
    const credential = sanitizeAntigravityCredential(JSON.stringify({ ...base, refresh_token: refreshToken }));
    return { credential, ...(accessToken ? { accessToken } : {}), ...(idTokenEmail ? { idTokenEmail } : {}) };
  }
  const credential = sanitizeAntigravityCredential(JSON.stringify({
    client_id: CLIENT_ID,
    refresh_token: refreshToken,
    token_uri: TOKEN_URI,
    scopes: [...SCOPES, "openid"],
    auth_method: "consumer",
  }));
  return { credential, ...(accessToken ? { accessToken } : {}), ...(idTokenEmail ? { idTokenEmail } : {}) };
}

/** Only Google's official PKCE authorization URL may reach the browser. */
export function validateAntigravityAuthorizationUrl(raw: string): string {
  if (raw.length > 16_384 || /[\x00-\x20\x7f]/.test(raw)) throw new Error(LOGIN_ERROR);
  const url = new URL(raw), query = url.searchParams;
  const keys = ["client_id", "response_type", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method", "access_type", "prompt"];
  if (url.origin !== "https://accounts.google.com"
    || (url.pathname !== "/o/oauth2/v2/auth" && url.pathname !== "/o/oauth2/auth")
    || url.hash || url.username || url.password
    || [...query.keys()].some(key => !keys.includes(key) || query.getAll(key).length !== 1)
    || query.get("client_id") !== CLIENT_ID || query.get("response_type") !== "code"
    || query.get("access_type") !== "offline" || query.get("prompt") !== "consent"
    || query.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(query.get("code_challenge") ?? "")
    || !/^[A-Za-z0-9._~-]{16,1024}$/.test(query.get("state") ?? "")) throw new Error(LOGIN_ERROR);
  const redirect = new URL(query.get("redirect_uri") ?? "");
  const isCliCallback = redirect.origin === CLI_CALLBACK_ORIGIN && redirect.pathname === CLI_CALLBACK_PATHNAME
    && !redirect.username && !redirect.password && !redirect.search && !redirect.hash;
  const isLoopback = redirect.protocol === "http:" && redirect.hostname === "127.0.0.1" && Boolean(redirect.port)
    && redirect.pathname === "/" && !redirect.username && !redirect.password && !redirect.search && !redirect.hash;
  if (!isCliCallback && !isLoopback) throw new Error(LOGIN_ERROR);
  const scopes = (query.get("scope") ?? "").split(" ");
  if (scopes.length > ALL_ALLOWED_SCOPES.length || !SCOPES.every(scope => scopes.includes(scope))
    || scopes.some(scope => !ALL_ALLOWED_SCOPES.includes(scope))) throw new Error(LOGIN_ERROR);
  return url.href;
}

async function readPrivateTokenFile(parent: string, filename: string): Promise<string> {
  const stat = await lstat(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new Error("Invalid Antigravity credential");
  }
  const noFollow = process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;
  const path = join(parent, filename);
  const file = await open(path, constants.O_RDONLY | noFollow | constants.O_NONBLOCK);
  try {
    if (process.platform === "linux" && await readlink(`/proc/self/fd/${file.fd}`) !== path) {
      throw new Error("Invalid Antigravity credential");
    }
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600 || info.size > MAX_BYTES) {
      throw new Error("Invalid Antigravity credential");
    }
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_BYTES) throw new Error("Invalid Antigravity credential");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  } finally { await file.close(); }
}

async function credentialFile(home: string): Promise<string> {
  await checkAntigravityPrivateHome(home);
  return sanitizeAntigravityCredential(await readPrivateTokenFile(join(home, "antigravity-acp"), "acp_token.json"));
}

async function writeCanonicalCredentialFile(home: string, credential: string): Promise<void> {
  await checkAntigravityPrivateHome(home);
  const parent = join(home, "antigravity-acp");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const parentStat = await lstat(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || parentStat.uid !== process.getuid?.() || (parentStat.mode & 0o077) !== 0) {
    throw new Error("Invalid Antigravity credential");
  }
  const tmp = join(parent, `acp_token.json.${randomUUID()}.tmp`);
  const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(credential); await handle.sync(); }
  catch (error) { await handle.close(); await rm(tmp, { force: true }); throw error; }
  await handle.close();
  await rename(tmp, join(parent, "acp_token.json"));
  if (process.platform !== "win32") {
    const dirHandle = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await dirHandle.sync(); } finally { await dirHandle.close(); }
  }
}

async function googleJson(url: string, options: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, { ...options, redirect: "error", signal: options.signal ?? AbortSignal.timeout(10_000) });
  if (!response.ok || !response.body) throw new Error(LOGIN_ERROR);
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > MAX_BYTES) throw new Error(LOGIN_ERROR);
      parts.push(next.value);
    }
    return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts))));
  } finally { await reader.cancel().catch(() => undefined); }
}

async function fetchGoogleAccountEmail(accessToken: string, signal?: AbortSignal): Promise<string> {
  const identity = await googleJson("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  });
  const email = typeof identity.email === "string" ? identity.email.trim() : "";
  if (identity.email_verified !== true || !email || !email.includes("@") || email.length > 320 || /[\x00-\x20\x7f]/.test(email)) {
    throw new Error(LOGIN_ERROR);
  }
  return email;
}

function awaitAbortable(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error(LOGIN_ERROR));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error(LOGIN_ERROR));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => { signal.removeEventListener("abort", onAbort); resolve(); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

async function waitForConsumerHomeIdle(home: string, signal?: AbortSignal): Promise<void> {
  while (true) {
    const pending = retainedConsumerRefreshCleanups.get(home) ?? activeConsumerRefreshes.get(home);
    if (!pending) return;
    await awaitAbortable(pending, signal);
  }
}

async function syncAndCleanConsumerCliToken(
  home: string,
  staged: { cliDir: string; cliTokenPath: string; credential: string; rotationSaved: boolean } | null,
): Promise<void> {
  if (!staged) return;
  try {
    const rawCli = await readPrivateTokenFile(staged.cliDir, ANTIGRAVITY_CLI_TOKEN_FILE);
    const parsedCli = canonicalAntigravityCredentialFromCliToken(rawCli, staged.credential);
    if (parsedCli.credential !== staged.credential && !staged.rotationSaved) {
      await writeCanonicalCredentialFile(home, parsedCli.credential);
    }
    await rm(staged.cliTokenPath, { force: true }).catch(() => undefined);
  } catch (cleanupError) {
    if ((cleanupError as NodeJS.ErrnoException).code === "ENOENT") {
      // Already absent.
    } else if (staged.rotationSaved) {
      await rm(staged.cliTokenPath, { force: true }).catch(() => undefined);
    }
  }
}

function retainConsumerRefreshCleanup(
  home: string,
  child: ChildProcessWithoutNullStreams | undefined,
  closed: Promise<void> | undefined,
  lease: VerifiedAcpxCommandLease | undefined,
  staged: { cliDir: string; cliTokenPath: string; credential: string; rotationSaved: boolean } | null,
): Promise<void> {
  let observedClose = child === undefined;
  let retired = !child || !closed;
  let leaseClosed = !lease;
  void closed?.then(() => { observedClose = true; });
  const cleanup = (async () => {
    while (!retired || !leaseClosed) {
      try {
        if (!retired) { await retireAntigravityProcess(child!, closed!); retired = true; }
        if (!leaseClosed) { await lease!.close(); leaseClosed = true; }
      } catch {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const retry = new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); });
        try { await (observedClose || !closed ? retry : Promise.race([closed, retry])); }
        finally { if (timer) clearTimeout(timer); }
      }
    }
    await syncAndCleanConsumerCliToken(home, staged);
  })();
  retainedConsumerRefreshCleanups.set(home, cleanup);
  void cleanup.finally(() => {
    if (retainedConsumerRefreshCleanups.get(home) === cleanup) retainedConsumerRefreshCleanups.delete(home);
  });
  return cleanup;
}

/** Refresh a client-secret-less consumer credential via the pinned `agy acp` binary
 * without calling any model API (`initialize` + `session/new` only), verify Google
 * account identity via userinfo, persist any rotated refresh token durably to
 * `acp_token.json`, and scrub the temporary CLI token file. */
async function refreshConsumerCredentialWithAgy(
  home: string,
  credential: string,
  outerSignal?: AbortSignal,
): Promise<{ credential: string; accountEmail: string }> {
  await waitForConsumerHomeIdle(home, outerSignal);
  let releaseActive!: () => void;
  const activePromise = new Promise<void>(resolve => { releaseActive = resolve; });
  activeConsumerRefreshes.set(home, activePromise);

  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), 30_000);
  const signal = outerSignal ? AbortSignal.any([outerSignal, deadline.signal]) : deadline.signal;
  const cliDir = join(home, ANTIGRAVITY_CLI_TOKEN_DIR);
  const cliTokenPath = join(cliDir, ANTIGRAVITY_CLI_TOKEN_FILE);
  let lease: VerifiedAcpxCommandLease | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed: Promise<void> | undefined;
  let stagedTemporary = false;
  let rotationSaved = false;
  let retireFailedInTry = false;
  let primaryError: unknown;
  let result: { credential: string; accountEmail: string } | undefined;
  try {
    signal.throwIfAborted();
    await mkdir(cliDir, { recursive: true, mode: 0o700 });
    const dirStat = await lstat(cliDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== process.getuid?.() || (dirStat.mode & 0o077) !== 0) {
      throw new Error("Invalid Antigravity credential");
    }
    await rm(cliTokenPath, { force: true });
    await writeFile(cliTokenPath, antigravityCliStoredTokenFromCanonical(credential), { flag: "wx", mode: 0o600 });
    stagedTemporary = true;
    signal.throwIfAborted();
    let installation;
    try {
      installation = await verifyNativeAcpxInstallation(
        antigravityNativeDistributionSpec(process.platform, process.arch, ["--gemini-dir", home, "--disable-telemetry"]),
      );
    } catch {
      throw new AntigravityRuntimeUnavailableError();
    }
    signal.throwIfAborted();
    lease = await installation.openCommand({ signal });
    const environment = await antigravityPrivateEnvironment(home);
    const workspace = join(home, "tmp");
    signal.throwIfAborted();
    child = lease.spawn([], { cwd: workspace, stdio: "pipe", detached: process.platform !== "win32", env: environment }) as ChildProcessWithoutNullStreams;
    const peer = child;
    closed = new Promise(resolve => peer.once("close", () => resolve()));
    await new Promise<void>((resolve, reject) => {
      let phase = 1, stdout = "", outputBytes = 0, errorBytes = 0, settled = false;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const fail = () => { if (!settled) { settled = true; reject(new Error(LOGIN_ERROR)); } };
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const onAbort = () => fail();
      signal.addEventListener("abort", onAbort, { once: true });
      const send = (id: 1 | 2) => peer.stdin.write(`${JSON.stringify(id === 1
        ? { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "paperclip-runner", version: "1" }, clientCapabilities: {} } }
        : { jsonrpc: "2.0", id, method: "session/new", params: { cwd: workspace, mcpServers: [] } })}\n`);
      peer.stdout.on("data", (chunk: Buffer) => {
        outputBytes += chunk.length;
        if (outputBytes > 2 * 1024 * 1024) { fail(); return; }
        try { stdout += decoder.decode(chunk, { stream: true }); } catch { fail(); return; }
        while (stdout.includes("\n") && !settled) {
          const end = stdout.indexOf("\n"), line = stdout.slice(0, end); stdout = stdout.slice(end + 1);
          if (!line.trim()) continue;
          let message: Record<string, unknown>;
          try { message = record(JSON.parse(line)); } catch { fail(); return; }
          if ("method" in message) {
            if ("id" in message && message.id !== undefined) {
              peer.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported" } })}\n`);
            }
            continue;
          }
          if (phase > 2 || message.jsonrpc !== "2.0" || message.id !== phase || "error" in message || !Object.hasOwn(message, "result")) { fail(); return; }
          if (phase === 1) {
            const initialized = record(message.result), info = record(initialized.agentInfo);
            if (initialized.protocolVersion !== 1 || info.name !== "Antigravity ACP Server" || info.version !== ANTIGRAVITY_RUNTIME_VERSION) {
              fail();
              return;
            }
            phase = 2;
            send(2);
          } else {
            phase = 3;
            signal.removeEventListener("abort", onAbort);
            done();
          }
        }
      });
      peer.stderr.on("data", (chunk: Buffer) => { errorBytes += chunk.length; if (errorBytes > 2 * 1024 * 1024) fail(); });
      peer.once("error", fail);
      peer.once("close", () => { signal.removeEventListener("abort", onAbort); if (phase !== 3) fail(); });
      peer.stdin.on("error", () => { if (phase !== 3) fail(); });
      if (signal.aborted) fail(); else send(1);
    });
    try {
      await retireAntigravityProcess(peer, closed); child = undefined;
    } catch (error) {
      retireFailedInTry = true;
      throw error;
    }
    await lease.close(); lease = undefined;
    const rawCli = await readPrivateTokenFile(cliDir, ANTIGRAVITY_CLI_TOKEN_FILE);
    const parsedCli = canonicalAntigravityCredentialFromCliToken(rawCli, credential);
    if (parsedCli.credential !== credential) {
      await writeCanonicalCredentialFile(home, parsedCli.credential);
    }
    rotationSaved = true;
    await rm(cliTokenPath, { force: true });
    stagedTemporary = false;
    if (!parsedCli.accessToken || parsedCli.accessToken === "expired") throw new Error(LOGIN_ERROR);
    const accountEmail = await fetchGoogleAccountEmail(parsedCli.accessToken, outerSignal);
    result = { credential: parsedCli.credential, accountEmail };
  } catch (error) {
    primaryError = error;
  } finally {
    clearTimeout(deadlineTimer);
    let cleanupFailure: unknown;
    try {
      if (retireFailedInTry) throw primaryError;
      if (child && closed) { await retireAntigravityProcess(child, closed); child = undefined; }
      if (lease) { await lease.close(); lease = undefined; }
      if (stagedTemporary) {
        await syncAndCleanConsumerCliToken(home, { cliDir, cliTokenPath, credential, rotationSaved });
        stagedTemporary = false;
      }
    } catch (error) {
      cleanupFailure = error;
      if ((child && closed) || lease) {
        retainConsumerRefreshCleanup(
          home,
          child,
          closed,
          lease,
          stagedTemporary ? { cliDir, cliTokenPath, credential, rotationSaved } : null,
        );
      }
    }
    if (activeConsumerRefreshes.get(home) === activePromise) activeConsumerRefreshes.delete(home);
    releaseActive();
    if (cleanupFailure !== undefined) {
      primaryError = primaryError ?? cleanupFailure;
    }
  }
  if (primaryError !== undefined) throw primaryError;
  return result!;
}

/** Refresh and check Google identity privately; this never calls a model API. */
export async function verifyAntigravityCredential(home: string, options: { signal?: AbortSignal } = {}): Promise<{ credential: string; accountEmail: string }> {
  options.signal?.throwIfAborted();
  await waitForConsumerHomeIdle(home, options.signal);
  const credential = await credentialFile(home), cached = verifiedCredentials.get(home);
  if (cached?.credential === credential) return { ...cached };
  const value = record(JSON.parse(credential));
  if (typeof value.client_secret !== "string" || !value.client_secret) {
    // `agy acp --login` writes a consumer token without exposing client_secret.
    // Fast path: verify directly if a live CLI token is still staged in this home.
    let effectiveCredential = credential;
    let rawCli: string | null = null;
    try {
      rawCli = await readPrivateTokenFile(join(home, ANTIGRAVITY_CLI_TOKEN_DIR), ANTIGRAVITY_CLI_TOKEN_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (rawCli !== null) {
      const parsedCli = canonicalAntigravityCredentialFromCliToken(rawCli, credential);
      if (parsedCli.credential !== credential) {
        // Persist any refresh token already rotated in the CLI file before trying
        // userinfo or falling back to `agy`, so a retry never stages the stale copy.
        await writeCanonicalCredentialFile(home, parsedCli.credential);
        effectiveCredential = parsedCli.credential;
      }
      if (parsedCli.accessToken && parsedCli.accessToken !== "expired") {
        try {
          const accountEmail = await fetchGoogleAccountEmail(parsedCli.accessToken, options.signal);
          const verified = { credential: effectiveCredential, accountEmail };
          if (activeBrowserHomes.has(home)) verifiedCredentials.set(home, verified);
          return { ...verified };
        } catch {
          // Fall through to prompt-free `agy` refresh when the cached access token expired.
        }
      }
    }
    const verified = await refreshConsumerCredentialWithAgy(home, effectiveCredential, options.signal);
    if (activeBrowserHomes.has(home)) verifiedCredentials.set(home, verified);
    return { ...verified };
  }
  const token = await googleJson(TOKEN_URI, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: value.refresh_token as string, client_id: CLIENT_ID, client_secret: value.client_secret }),
  });
  if (typeof token.access_token !== "string" || token.access_token.length > 16_384 || /[\x00-\x20\x7f]/.test(token.access_token) || !token.access_token
    || (token.token_type !== undefined && String(token.token_type).toLowerCase() !== "bearer")) throw new Error(LOGIN_ERROR);
  let next = credential;
  if (token.refresh_token !== undefined && token.refresh_token !== value.refresh_token) {
    next = sanitizeAntigravityCredential(JSON.stringify({ ...value, refresh_token: token.refresh_token }));
    await writeCanonicalCredentialFile(home, next);
  }
  const accountEmail = await fetchGoogleAccountEmail(token.access_token, options.signal);
  const verified = { credential: next, accountEmail };
  if (activeBrowserHomes.has(home)) verifiedCredentials.set(home, verified);
  return { ...verified };
}

function extractAuthorizationUrlFromLine(line: string): string | null {
  const trimmed = line.trim();
  const prefix = "Open the following link to authenticate the ACP server: ";
  if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length).trim();
  if (/^https?:\/\/\S+$/.test(trimmed)) return trimmed;
  return null;
}

/** Browser sign-in through the pinned `agy acp --login` CLI in an isolated private home. */
export function startAntigravityBrowserLogin(home: string, options: { onFailure?: (reason: AntigravityBrowserLoginFailureReason) => void } = {}): AntigravityBrowserLoginState {
  if (activeBrowserHomes.has(home)) throw new Error("Google sign-in is already active for this home");
  activeBrowserHomes.add(home);
  verifiedCredentials.delete(home);
  const controller = new AbortController();
  let resolveStopped: () => void;
  const stopped = new Promise<void>(resolve => { resolveStopped = resolve; });
  const state: AntigravityBrowserLoginState = {
    abort: async () => {
      controller.abort();
      await stopped;
      activeBrowserHomes.delete(home);
      verifiedCredentials.delete(home);
    },
  };
  void (async () => {
    let lease: VerifiedAcpxCommandLease | undefined, child: ChildProcessWithoutNullStreams | undefined;
    let closed: Promise<void> | undefined, timeout: ReturnType<typeof setTimeout> | undefined;
    let failPending: ((error?: Error) => void) | undefined;
    let pendingReason: AntigravityBrowserLoginFailureReason = "start_failed";
    try {
      await checkAntigravityPrivateHome(home);
      const cliDir = join(home, ANTIGRAVITY_CLI_TOKEN_DIR);
      await mkdir(cliDir, { recursive: true, mode: 0o700 });
      const cliDirStat = await lstat(cliDir);
      if (!cliDirStat.isDirectory() || cliDirStat.isSymbolicLink() || cliDirStat.uid !== process.getuid?.() || (cliDirStat.mode & 0o777) !== 0o700) {
        throw new Error("Invalid Antigravity private home");
      }
      const installation = await Promise.resolve().then(() =>
        verifyNativeAcpxInstallation(antigravityNativeDistributionSpec(process.platform, process.arch, ["--login", "--gemini-dir", home, "--disable-telemetry"])),
      ).catch(() => { throw new AntigravityRuntimeUnavailableError(); });
      lease = await installation.openCommand({ signal: controller.signal });
      const environment = await antigravityPrivateEnvironment(home);
      if (controller.signal.aborted) throw new Error(LOGIN_ERROR);
      child = lease.spawn([], { cwd: home, stdio: "pipe", detached: process.platform !== "win32", env: environment }) as ChildProcessWithoutNullStreams;
      closed = new Promise(resolve => child!.once("close", () => resolve()));
      const peer = child;
      let stdout = "", stderr = "", total = 0, failure: Error | undefined;
      let awaitingCode = false;
      const outputDecoder = new StringDecoder("utf8"), errorDecoder = new StringDecoder("utf8");
      const authenticated = new Promise<void>((resolve, reject) => {
        const fail = (error = new Error(LOGIN_ERROR)) => { state.submitRedirect = undefined; failure ??= error; reject(failure); };
        failPending = fail;
        const handleUrlLine = (line: string) => {
          const candidate = extractAuthorizationUrlFromLine(line);
          if (!candidate) return;
          pendingReason = "login_incomplete";
          try {
            const url = validateAntigravityAuthorizationUrl(candidate);
            if (state.authorizationUrl !== undefined) throw new Error(LOGIN_ERROR);
            state.authorizationUrl = url;
            awaitingCode = true;
            if (!controller.signal.aborted && !failure) {
              const parsedAuth = new URL(url);
              const expectedRedirect = new URL(parsedAuth.searchParams.get("redirect_uri")!);
              const expectedState = parsedAuth.searchParams.get("state")!;
              const expectedStateBytes = Buffer.from(expectedState, "utf8");
              let badAttempts = 0;
              const rejectBadAttempt = (message: string): never => {
                badAttempts += 1;
                if (badAttempts >= MAX_BAD_REDIRECT_ATTEMPTS) {
                  fail(new Error(LOGIN_ERROR));
                  throw new Error("Too many invalid Google sign-in responses. Start sign-in again.");
                }
                throw new Error(message);
              };
              const submitRedirect = async (rawInput: string): Promise<void> => {
                if (controller.signal.aborted || failure || !awaitingCode || state.submitRedirect !== submitRedirect) {
                  throw new Error("This Google sign-in attempt can no longer accept a response. Start sign-in again.");
                }
                const trimmed = typeof rawInput === "string" ? rawInput.trim() : "";
                if (trimmed.length === 0 || trimmed.length > MAX_REDIRECT_URL_LENGTH || DISALLOWED_PRINTABLE_ASCII.test(trimmed)) {
                  rejectBadAttempt("Paste the authorization code or callback URL from your browser.");
                }
                let submittedCode = trimmed;
                let lineToRelay = trimmed;
                if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
                  let parsed: URL;
                  try { parsed = new URL(trimmed); } catch {
                    rejectBadAttempt("Paste the authorization code or full callback URL from your browser.");
                  }
                  const matchesExpected = parsed!.origin === expectedRedirect.origin
                    && parsed!.pathname === expectedRedirect.pathname
                    && !parsed!.username && !parsed!.password && !parsed!.hash;
                  if (!matchesExpected) {
                    rejectBadAttempt("The pasted URL does not match this Google sign-in attempt. Copy the callback URL or code from the sign-in tab and try again.");
                  }
                  if (parsed!.searchParams.has("error")) {
                    rejectBadAttempt("Google sign-in was cancelled or denied. Start sign-in again.");
                  }
                  const states = parsed!.searchParams.getAll("state");
                  const codes = parsed!.searchParams.getAll("code");
                  if (states.length !== 1 || codes.length !== 1) {
                    rejectBadAttempt("The pasted URL is missing the Google sign-in response parameters. Copy the full callback URL or authorization code and try again.");
                  }
                  const submittedStateBytes = Buffer.from(states[0]!, "utf8");
                  if (submittedStateBytes.length !== expectedStateBytes.length || !timingSafeEqual(submittedStateBytes, expectedStateBytes)) {
                    rejectBadAttempt("The pasted URL does not match this Google sign-in attempt. Copy the callback URL or code from the sign-in tab and try again.");
                  }
                  submittedCode = codes[0]!;
                  lineToRelay = `${expectedRedirect.origin}${expectedRedirect.pathname}?state=${encodeURIComponent(expectedState)}&code=${encodeURIComponent(submittedCode)}`;
                }
                if (submittedCode.length === 0 || submittedCode.length > MAX_REDIRECT_CODE_LENGTH || DISALLOWED_PRINTABLE_ASCII.test(submittedCode)) {
                  rejectBadAttempt("The pasted value does not contain a valid Google authorization code.");
                }
                const codeDigest = createHash("sha256").update(submittedCode, "utf8").digest("hex");
                if (usedRedirectCodeDigests.has(codeDigest)) {
                  rejectBadAttempt("This Google authorization code has already been used. Start sign-in again.");
                }
                recordUsedRedirectCodeDigest(codeDigest);
                state.submitRedirect = undefined;
                awaitingCode = false;
                peer.stdin.write(`${lineToRelay}\n`);
              };
              state.submitRedirect = submitRedirect;
            }
          } catch { fail(); }
        };
        const onChunk = (stream: "stdout" | "stderr", chunk: Buffer) => {
          total += chunk.length;
          if (total > 2 * 1024 * 1024) { fail(); return; }
          if (stream === "stdout") {
            stdout += outputDecoder.write(chunk);
            while (stdout.includes("\n") && !failure) {
              const end = stdout.indexOf("\n"), line = stdout.slice(0, end); stdout = stdout.slice(end + 1);
              handleUrlLine(line);
            }
            if (stdout.length > MAX_BYTES) fail();
          } else {
            stderr += errorDecoder.write(chunk);
            while (stderr.includes("\n") && !failure) {
              const end = stderr.indexOf("\n"), line = stderr.slice(0, end); stderr = stderr.slice(end + 1);
              handleUrlLine(line);
            }
            if (stderr.length > MAX_BYTES) fail();
          }
        };
        peer.stdout.on("data", chunk => onChunk("stdout", chunk));
        peer.stderr.on("data", chunk => onChunk("stderr", chunk));
        peer.once("error", () => fail());
        peer.once("close", (code, sig) => {
          if (!failure && code === 0 && sig === null && state.authorizationUrl !== undefined) resolve();
          else fail();
        });
        peer.stdin.on("error", () => fail());
        timeout = setTimeout(() => fail(), 360_000);
      });
      const abort = () => failPending?.(new Error(LOGIN_ERROR));
      controller.signal.addEventListener("abort", abort, { once: true });
      try { if (controller.signal.aborted) abort(); await authenticated; }
      finally { controller.signal.removeEventListener("abort", abort); }
      if (timeout) clearTimeout(timeout);
      await retireAntigravityProcess(peer, closed); child = undefined;
      await lease.close(); lease = undefined;
      if (failure || controller.signal.aborted) throw new Error(LOGIN_ERROR);

      // Convert `agy`'s `antigravity-oauth-token` to Paperclip's canonical `acp_token.json` and verify identity.
      const cliTokenPath = join(home, ANTIGRAVITY_CLI_TOKEN_DIR, ANTIGRAVITY_CLI_TOKEN_FILE);
      const rawCliToken = await readPrivateTokenFile(join(home, ANTIGRAVITY_CLI_TOKEN_DIR), ANTIGRAVITY_CLI_TOKEN_FILE);
      const converted = canonicalAntigravityCredentialFromCliToken(rawCliToken);
      if (!converted.accessToken || converted.accessToken === "expired") throw new Error(LOGIN_ERROR);
      let accountEmail: string;
      try {
        accountEmail = await fetchGoogleAccountEmail(converted.accessToken, controller.signal);
      } catch (error) {
        const fallbackEmail = converted.idTokenEmail;
        if (error instanceof TypeError && !controller.signal.aborted && fallbackEmail
          && fallbackEmail.length <= 320 && !/[\x00-\x20\x7f]/.test(fallbackEmail)) {
          accountEmail = fallbackEmail;
        } else {
          throw error;
        }
      }
      await writeCanonicalCredentialFile(home, converted.credential);
      await rm(cliTokenPath, { force: true });
      verifiedCredentials.set(home, { credential: converted.credential, accountEmail });
      if (controller.signal.aborted) throw new Error(LOGIN_ERROR);
      state.outcome = "success";
    } catch (error) {
      state.outcome = "failure";
      const reason: AntigravityBrowserLoginFailureReason = controller.signal.aborted ? "aborted"
        : error instanceof AntigravityRuntimeUnavailableError ? "runtime_unavailable" : pendingReason;
      state.error = FAILURE_MESSAGES[reason];
      try { options.onFailure?.(reason); } catch {}
    } finally {
      state.submitRedirect = undefined;
      if (timeout) clearTimeout(timeout);
      let observedClose = child === undefined;
      let cleanupWasUncertain = false;
      void closed?.then(() => { observedClose = true; });
      while (true) {
        try {
          if (child && closed) await retireAntigravityProcess(child, closed);
          await lease?.close();
          break;
        } catch {
          cleanupWasUncertain = true;
          state.outcome = "failure";
          state.error = "Google sign-in is still stopping. Wait before trying again.";
          let retryTimer: ReturnType<typeof setTimeout> | undefined;
          const retry = new Promise<void>(resolve => { retryTimer = setTimeout(resolve, 1_000); });
          try { await (observedClose || !closed ? retry : Promise.race([closed, retry])); }
          finally { if (retryTimer) clearTimeout(retryTimer); }
        }
      }
      if (cleanupWasUncertain) state.error = LOGIN_ERROR;
      if (state.outcome !== "success") { activeBrowserHomes.delete(home); verifiedCredentials.delete(home); }
      resolveStopped!();
    }
  })();
  return state;
}

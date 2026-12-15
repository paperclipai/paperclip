import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { z } from "zod";
import type { BoundlessSignInFailure, BoundlessSignInStart, BoundlessSignInStatus } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";

/**
 * Sign in with Boundless (https://inference.boundless.network/setup.md).
 *
 * Boundless publishes an OAuth device flow on its Clerk issuer and a key
 * exchange that turns the short-lived access token into one inference API
 * key. Paperclip keeps only that key, in the vault, like a pasted key. The
 * OAuth token is used once and never stored; no refresh token is requested.
 *
 * The flow is stateless on the server: the device code (and, after approval,
 * the access token while a transient exchange failure is retried) travels
 * sealed with AES-256-GCM, bound to the company and the signed-in user. The
 * browser never sees either value.
 */
export const BOUNDLESS_OAUTH_ISSUER = "https://clerk.inference.boundless.network";
/** The public client Boundless publishes for its setup tools; it has no secret. */
export const BOUNDLESS_OAUTH_CLIENT_ID = "A2mQ4p7YBYNA0OZW";
export const BOUNDLESS_CONSOLE_URL = "https://inference.boundless.network";
export const BOUNDLESS_API_KEYS_URL = `${BOUNDLESS_CONSOLE_URL}/settings/api-keys`;
const KEY_EXCHANGE_URL = `${BOUNDLESS_CONSOLE_URL}/api/setup/key`;
// The issuer's firewall rejects anonymous default agents.
const USER_AGENT = "paperclip-boundless-connection/1";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_INTERVAL_SECONDS = 60;
const SEAL_CONTEXT = "paperclip:boundless-sign-in:v1";
// Boundless asks for a bounded exchange retry with the same token.
const EXCHANGE_WINDOW_MS = 90_000;

/** Server-internal poll result; only `authorized` carries the new key. */
export type BoundlessSignInPoll =
  | Extract<BoundlessSignInStatus, { status: "pending" | "failed" }>
  | { status: "authorized"; apiKey: string; keyName: string | null; startedAt: Date };

const FAILURE_MESSAGES: Record<BoundlessSignInFailure, string> = {
  invalid_session: "This Boundless sign-in is no longer valid. Start sign-in again.",
  expired: "The Boundless sign-in code expired. Start sign-in again.",
  denied: "Boundless sign-in was not approved. Start sign-in again to retry.",
  recovery_required: "Boundless already created a key for this sign-in, and it cannot be shown again. Revoke it in Boundless, then start sign-in again.",
  account_error: "Boundless could not create a key for this account. Check the account in Boundless, then try again.",
  provider_error: "Boundless sign-in is unavailable right now. Try again, or paste an API key instead.",
};

class SignInFailure extends Error {
  constructor(readonly code: BoundlessSignInFailure, readonly recoveryUrl?: string) {
    super(FAILURE_MESSAGES[code]);
  }
}

const sessionSchema = z.object({
  v: z.literal(1),
  tokenEndpoint: z.string().url(),
  deviceCode: z.string().min(1).max(4096),
  expiresAt: z.number().int(),
  /** When sign-in started; an older sign-in must not replace a newer save. */
  startedAt: z.number().int(),
  interval: z.number().int().min(1).max(MAX_INTERVAL_SECONDS),
  accessToken: z.string().min(1).max(16384).optional(),
}).strict();
type Session = z.infer<typeof sessionSchema>;
type Scope = { companyId: string; userId: string };

function sealKey(secret: string) {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), SEAL_CONTEXT, 32));
}

function aad(scope: Scope) {
  return Buffer.from(JSON.stringify([SEAL_CONTEXT, scope.companyId, scope.userId]));
}

export function sealBoundlessSession(secret: string, scope: Scope, session: Session): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealKey(secret), iv);
  cipher.setAAD(aad(scope));
  const body = Buffer.concat([cipher.update(JSON.stringify(session), "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64url")}.${body.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}

/** Null when the value was not sealed by this instance for this company and user. */
export function openBoundlessSession(secret: string, scope: Scope, sealed: string): Session | null {
  const [version, iv, body, tag] = sealed.split(".");
  if (version !== "v1" || !iv || !body || !tag) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", sealKey(secret), Buffer.from(iv, "base64url"));
    decipher.setAAD(aad(scope));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const plain = Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    const parsed = sessionSchema.safeParse(JSON.parse(plain));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function sameOriginHttps(value: unknown, origin: string): string {
  if (typeof value !== "string") throw new SignInFailure("provider_error");
  let url: URL;
  try { url = new URL(value); } catch { throw new SignInFailure("provider_error"); }
  if (url.protocol !== "https:" || url.origin !== origin) throw new SignInFailure("provider_error");
  return url.toString();
}

function httpsUrl(value: unknown): string {
  if (typeof value !== "string") throw new SignInFailure("provider_error");
  let url: URL;
  try { url = new URL(value); } catch { throw new SignInFailure("provider_error"); }
  if (url.protocol !== "https:" || url.username || url.password) throw new SignInFailure("provider_error");
  return url.toString();
}

function boundedInterval(value: unknown, fallback = 5): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(MAX_INTERVAL_SECONDS, Math.max(1, Math.ceil(value)))
    : fallback;
}

async function call(request: typeof fetch, url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown>; retryAfter: number | null }> {
  let response: Response;
  try {
    response = await request(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...(init.headers as Record<string, string> | undefined) },
    });
  } catch (error) {
    logger.warn({ networkError: error instanceof Error ? error.name : "request_failed" }, "Boundless sign-in request failed");
    return { status: 0, body: {}, retryAfter: null };
  }
  const text = await response.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text.slice(0, 64 * 1024));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch { /* Non-JSON bodies are treated as an unknown error. */ }
  const retryAfter = Number(response.headers.get("retry-after"));
  return { status: response.status, body, retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null };
}

/** OAuth errors are `{error}`; Boundless API errors may nest `{error: {code}}`. */
function errorCode(body: Record<string, unknown>): string | null {
  const error = body.error;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const nested = (error as { code?: unknown; type?: unknown }).code ?? (error as { type?: unknown }).type;
    if (typeof nested === "string") return nested;
  }
  return typeof body.code === "string" ? body.code : null;
}

async function discover(request: typeof fetch) {
  const { status, body } = await call(request, `${BOUNDLESS_OAUTH_ISSUER}/.well-known/oauth-authorization-server`, { method: "GET" });
  if (status !== 200) throw new SignInFailure("provider_error");
  return {
    deviceEndpoint: sameOriginHttps(body.device_authorization_endpoint, BOUNDLESS_OAUTH_ISSUER),
    tokenEndpoint: sameOriginHttps(body.token_endpoint, BOUNDLESS_OAUTH_ISSUER),
  };
}

export async function startBoundlessSignIn(
  scope: Scope,
  secret: string,
  request: typeof fetch = fetch,
): Promise<BoundlessSignInStart> {
  const { deviceEndpoint, tokenEndpoint } = await discover(request);
  const { status, body } = await call(request, deviceEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: BOUNDLESS_OAUTH_CLIENT_ID, scope: "profile" }).toString(),
  });
  if (status !== 200 || typeof body.device_code !== "string" || typeof body.user_code !== "string")
    throw new SignInFailure("provider_error");
  const userCode = body.user_code.slice(0, 64);
  const verificationUri = httpsUrl(body.verification_uri);
  const verificationUriComplete = body.verification_uri_complete === undefined
    ? verificationUri : httpsUrl(body.verification_uri_complete);
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? Math.min(body.expires_in, 1800) : 600;
  const expiresAt = Date.now() + expiresIn * 1000;
  const interval = boundedInterval(body.interval);
  // Boundless's console page shows the code, then sign-in, then the approval
  // page with the code applied.
  const authorizeUrl = `${BOUNDLESS_CONSOLE_URL}/authorize?redirect_url=${encodeURIComponent(verificationUriComplete)}&user_code=${encodeURIComponent(userCode)}`;
  return {
    sessionToken: sealBoundlessSession(secret, scope, { v: 1, tokenEndpoint, deviceCode: body.device_code, expiresAt, startedAt: Date.now(), interval }),
    userCode,
    verificationUri,
    authorizeUrl,
    interval,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

function pending(secret: string, scope: Scope, session: Session, interval = session.interval): BoundlessSignInPoll {
  const next = { ...session, interval: boundedInterval(interval, session.interval) };
  return { status: "pending", sessionToken: sealBoundlessSession(secret, scope, next), interval: next.interval };
}

async function exchange(secret: string, scope: Scope, session: Session & { accessToken: string }, request: typeof fetch): Promise<BoundlessSignInPoll> {
  const { status, body, retryAfter } = await call(request, KEY_EXCHANGE_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${session.accessToken}` },
  });
  if (status === 200 || status === 201) {
    if (typeof body.key !== "string" || !body.key.trim()) throw new SignInFailure("provider_error");
    return {
      status: "authorized",
      apiKey: body.key.trim(),
      keyName: typeof body.name === "string" ? body.name.slice(0, 160) : null,
      startedAt: new Date(session.startedAt),
    };
  }
  const code = errorCode(body);
  // Retry the exchange with the same token while the new account settles or
  // Boundless is briefly unavailable. Never start another grant automatically.
  if (code === "account_settling" || status === 0 || status === 502 || status === 503 || status === 429)
    return pending(secret, scope, session, retryAfter ?? session.interval);
  if (code === "setup_recovery_required") throw new SignInFailure("recovery_required", BOUNDLESS_API_KEYS_URL);
  if (status === 401) throw new SignInFailure("expired");
  logger.warn({ status, providerErrorCode: code }, "Boundless key exchange failed");
  throw new SignInFailure(status >= 400 && status < 500 ? "account_error" : "provider_error", BOUNDLESS_API_KEYS_URL);
}

/**
 * One poll step. The caller waits `interval` seconds between polls, and
 * sends the returned session token on the next poll.
 */
export async function pollBoundlessSignIn(
  scope: Scope,
  secret: string,
  sessionToken: string,
  request: typeof fetch = fetch,
): Promise<BoundlessSignInPoll> {
  try {
    const session = openBoundlessSession(secret, scope, sessionToken);
    if (!session) throw new SignInFailure("invalid_session");
    if (session.accessToken) {
      if (Date.now() >= session.expiresAt) throw new SignInFailure("provider_error", BOUNDLESS_API_KEYS_URL);
      return await exchange(secret, scope, { ...session, accessToken: session.accessToken }, request);
    }
    if (Date.now() >= session.expiresAt) throw new SignInFailure("expired");
    const { status, body } = await call(request, session.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: BOUNDLESS_OAUTH_CLIENT_ID,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: session.deviceCode,
      }).toString(),
    });
    if (status === 200 && typeof body.access_token === "string" && body.access_token) {
      // The device code is spent; only the access token is kept for the exchange.
      return await exchange(secret, scope, {
        ...session, deviceCode: "spent", accessToken: body.access_token, expiresAt: Date.now() + EXCHANGE_WINDOW_MS,
      }, request);
    }
    const code = errorCode(body);
    if (code === "authorization_pending") return pending(secret, scope, session);
    if (code === "slow_down") return pending(secret, scope, session, session.interval + 5);
    if (code === "access_denied") throw new SignInFailure("denied");
    if (code === "expired_token" || code === "invalid_grant") throw new SignInFailure("expired");
    if (status === 0 || status >= 500) return pending(secret, scope, session, session.interval * 2);
    logger.warn({ status, providerErrorCode: code }, "Boundless device authorization failed");
    throw new SignInFailure("provider_error");
  } catch (error) {
    if (!(error instanceof SignInFailure)) throw error;
    return { status: "failed", code: error.code, message: error.message, ...(error.recoveryUrl ? { recoveryUrl: error.recoveryUrl } : {}) };
  }
}

/** Start failures surface as one stable, user-facing message. */
export function boundlessSignInStartFailure(error: unknown): string | null {
  return error instanceof SignInFailure ? error.message : null;
}

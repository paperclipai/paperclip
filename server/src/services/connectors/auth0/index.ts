import { createHash } from "node:crypto";
import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import type { Auth0ToolName } from "./catalog.js";

export {
  AUTH0_DEFAULT_URL,
  AUTH0_METHOD,
  AUTH0_TOOLS,
  auth0Risk,
  isAuth0Connection,
  isCurrentAuth0CatalogEntry,
  type Auth0ToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_TOKEN_CACHE_ENTRIES = 64;
const AUTH0_DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{1,32})*\.auth0\.com$/;

const tokenCache = new Map<string, { accessToken: string; expiresAt: number }>();
const pendingTokenExchanges = new Map<string, Promise<string>>();

function tokenCacheKey(creds: ParsedAuth0Credentials): string {
  return createHash("sha256")
    .update(`${creds.domain}\0${creds.clientId}\0${creds.clientSecret}`, "utf8")
    .digest("hex");
}

function getCachedAccessToken(cacheKey: string): string | null {
  const entry = tokenCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    tokenCache.delete(cacheKey);
    return null;
  }
  tokenCache.delete(cacheKey);
  tokenCache.set(cacheKey, entry);
  return entry.accessToken;
}

function setCachedAccessToken(cacheKey: string, accessToken: string, expiresAt: number): void {
  tokenCache.delete(cacheKey);
  while (tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    const oldestKey = tokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    tokenCache.delete(oldestKey);
  }
  tokenCache.set(cacheKey, { accessToken, expiresAt });
}

interface ParsedAuth0Credentials {
  rawUrl: string;
  clientId: string;
  clientSecret: string;
  domain: string;
  baseUrl: string;
  tokenUrl: string;
  audience: string;
}

function parseAuth0Url(raw: string): ParsedAuth0Credentials {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new HttpError(
      422,
      "Auth0 M2M Management URL must be formatted as https://<client_id>:<client_secret>@<tenant>.auth0.com.",
      { code: "auth0_credential_missing" },
    );
  }
  const domain = parsed.hostname.toLowerCase();
  const clientId = decodeURIComponent(parsed.username);
  const clientSecret = decodeURIComponent(parsed.password);
  const cleanPath = parsed.pathname === "/" || parsed.pathname === "" ? "" : parsed.pathname;
  if (
    parsed.protocol !== "https:" ||
    !AUTH0_DOMAIN_PATTERN.test(domain) ||
    !clientId ||
    !clientSecret ||
    parsed.port ||
    cleanPath !== "" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new HttpError(
      422,
      "Auth0 M2M Management URL must match https://<client_id>:<client_secret>@<tenant>.auth0.com.",
      { code: "auth0_credential_missing" },
    );
  }
  return {
    rawUrl: raw.trim(),
    clientId,
    clientSecret,
    domain,
    baseUrl: `https://${domain}/api/v2`,
    tokenUrl: `https://${domain}/oauth/token`,
    audience: `https://${domain}/api/v2/`,
  };
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "auth0_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "auth0_invalid_arguments",
      });
    }
  }
}

function requiredId(obj: Record<string, unknown>, key: string): string {
  const raw = obj[key];
  if (typeof raw !== "string") {
    throw new HttpError(422, `${key} is required.`, {
      code: "auth0_invalid_arguments",
    });
  }
  const value = raw.trim();
  if (!value || value.length > 256 || value === "." || value === ".." || /[\r\n\0\s/]/.test(value)) {
    throw new HttpError(422, `${key} is not a valid Auth0 identifier.`, {
      code: "auth0_invalid_arguments",
    });
  }
  return value;
}

function optionalString(obj: Record<string, unknown>, key: string, maxLen: number): string | undefined {
  const raw = obj[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(422, `${key} must be a string.`, {
      code: "auth0_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen || /[\r\n\0]/.test(trimmed)) {
    throw new HttpError(422, `${key} must be at most ${maxLen} characters without line breaks.`, {
      code: "auth0_invalid_arguments",
    });
  }
  return trimmed || undefined;
}

function optionalBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpError(422, `${key} must be a boolean.`, {
      code: "auth0_invalid_arguments",
    });
  }
  return value;
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "auth0_invalid_arguments",
    });
  }
  return value;
}

function optionalRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, `${key} must be a JSON object.`, {
      code: "auth0_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function auth0HttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(401, "Auth0 Management API credentials or scopes were rejected.", {
      code: "auth0_auth_failed",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "Auth0 rejected the request parameters or payload.", {
      code: "auth0_invalid_request",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Auth0 resource was not found.", {
      code: "auth0_not_found",
    });
  }
  if (status === 409) {
    return new HttpError(409, "Auth0 reported a conflict with an existing resource.", {
      code: "auth0_conflict",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Auth0 Management API rate limit was exceeded.", {
      code: "auth0_rate_limited",
    });
  }
  return new HttpError(502, `Auth0 returned HTTP ${status}.`, {
    code: "auth0_upstream_error",
  });
}

function redactSecrets(value: unknown, secrets: ReadonlyArray<string>): unknown {
  const needles = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    needles.add(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) needles.add(encoded);
  }
  const list = Array.from(needles);
  const scrub = (text: string): string => {
    let out = text;
    for (const needle of list) {
      if (out.includes(needle)) out = out.split(needle).join("[REDACTED]");
    }
    return out;
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return scrub(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        Object.defineProperty(out, scrub(k), {
          value: walk(v),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return node;
  };
  return walk(value);
}

function summarizeUser(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(502, "Auth0 returned a non-object user entry.", {
      code: "auth0_invalid_response",
    });
  }
  const u = raw as Record<string, unknown>;
  if (typeof u.user_id !== "string" || !u.user_id.trim()) {
    throw new HttpError(502, "Auth0 returned a user entry missing user_id.", {
      code: "auth0_invalid_response",
    });
  }
  const identities = Array.isArray(u.identities)
    ? u.identities
        .filter((i): i is Record<string, unknown> => Boolean(i) && typeof i === "object" && !Array.isArray(i))
        .map(i => ({
          connection: i.connection,
          provider: i.provider,
          user_id: i.user_id,
          isSocial: i.isSocial,
        }))
    : undefined;
  return {
    user_id: u.user_id,
    email: u.email,
    email_verified: u.email_verified,
    name: u.name,
    nickname: u.nickname,
    blocked: u.blocked,
    created_at: u.created_at,
    updated_at: u.updated_at,
    last_login: u.last_login,
    logins_count: u.logins_count,
    identities,
    app_metadata: u.app_metadata,
    user_metadata: u.user_metadata,
  };
}

function summarizeClient(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(502, "Auth0 returned a non-object client entry.", {
      code: "auth0_invalid_response",
    });
  }
  const c = raw as Record<string, unknown>;
  if (typeof c.client_id !== "string" || !c.client_id.trim()) {
    throw new HttpError(502, "Auth0 returned a client entry missing client_id.", {
      code: "auth0_invalid_response",
    });
  }
  return {
    client_id: c.client_id,
    name: c.name,
    app_type: c.app_type,
    description: c.description,
    is_first_party: c.is_first_party,
    oidc_conformant: c.oidc_conformant,
    callbacks: c.callbacks,
    allowed_logout_urls: c.allowed_logout_urls,
    web_origins: c.web_origins,
    grant_types: c.grant_types,
  };
}

function summarizeRole(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(502, "Auth0 returned a non-object role entry.", {
      code: "auth0_invalid_response",
    });
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id.trim() || typeof r.name !== "string" || !r.name.trim()) {
    throw new HttpError(502, "Auth0 returned a role entry missing id or name.", {
      code: "auth0_invalid_response",
    });
  }
  return {
    id: r.id,
    name: r.name,
    description: r.description,
  };
}

function summarizeLog(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(502, "Auth0 returned a non-object log entry.", {
      code: "auth0_invalid_response",
    });
  }
  const l = raw as Record<string, unknown>;
  if (typeof l.date !== "string" || typeof l.type !== "string") {
    throw new HttpError(502, "Auth0 returned a log entry missing date or type.", {
      code: "auth0_invalid_response",
    });
  }
  return {
    log_id: l.log_id,
    date: l.date,
    type: l.type,
    description: l.description,
    client_id: l.client_id,
    client_name: l.client_name,
    connection: l.connection,
    user_id: l.user_id,
    user_name: l.user_name,
  };
}

function extractPagedItems(
  body: unknown,
  listKey: string,
): { items: unknown[]; total: number | null; start: number | null; limit: number | null } {
  if (Array.isArray(body)) {
    return { items: body, total: body.length, start: 0, limit: body.length };
  }
  if (!body || typeof body !== "object") {
    throw new HttpError(502, `Auth0 returned an invalid ${listKey} response.`, {
      code: "auth0_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  const list = record[listKey];
  if (!Array.isArray(list)) {
    throw new HttpError(502, `Auth0 returned a malformed ${listKey} list.`, {
      code: "auth0_invalid_response",
    });
  }
  return {
    items: list,
    total: typeof record.total === "number" && Number.isFinite(record.total) ? record.total : null,
    start: typeof record.start === "number" && Number.isFinite(record.start) ? record.start : null,
    limit: typeof record.limit === "number" && Number.isFinite(record.limit) ? record.limit : null,
  };
}

export function auth0Client(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "auth0_credential_missing",
    message: "Auth0 M2M Management URL is missing or invalid.",
  });
  const creds = parseAuth0Url(token);
  const cacheKey = tokenCacheKey(creds);

  let currentBearerToken = "";
  let activeWriteDispatched = false;

  async function readBoundedJson(response: Response): Promise<unknown> {
    if (!response.body) {
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_BYTES) {
        throw new HttpError(502, "Auth0 token response exceeded the 4 MiB limit.", {
          code: "auth0_output_limit",
        });
      }
      return JSON.parse(text);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BYTES) {
          await reader.cancel().catch(() => {});
          throw new HttpError(502, "Auth0 token response exceeded the 4 MiB limit.", {
            code: "auth0_output_limit",
          });
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const text = Buffer.concat(chunks.map(c => Buffer.from(c))).toString("utf8");
    return JSON.parse(text);
  }

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    const isWrite = method !== "GET";
    const reqHeaders = new Headers(init.headers);
    reqHeaders.set("Authorization", `Bearer ${currentBearerToken}`);
    if (isWrite) activeWriteDispatched = true;
    return request(url, { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: creds.baseUrl,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "auth0_credential_missing",
        message: "Auth0 M2M Management URL is missing or invalid.",
      },
      invalidEndpoint: {
        code: "auth0_invalid_endpoint",
        message: "Auth0 request resolved outside the allowed tenant API origin.",
      },
      deadlineExceeded: {
        code: "auth0_deadline_exceeded",
        message: "Auth0 request exceeded its deadline.",
      },
      inputLimit: {
        code: "auth0_input_limit",
        message: "Auth0 request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "auth0_output_limit",
        message: "Auth0 response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "auth0_outcome_unknown",
        transportMessage: isWrite =>
          isWrite
            ? "Auth0 did not return a result for this write. Inspect the resource before retrying."
            : "Auth0 request failed with a transport error.",
        serverErrorMessage: "Auth0 reported a server error after this write. Inspect the resource before retrying.",
        interruptedMessage: "Auth0 response stream was interrupted.",
        unparseableWriteMessage: "Auth0 returned an unreadable response after the write was submitted.",
      },
      invalidResponse: {
        code: "auth0_invalid_response",
        message: "Auth0 returned invalid JSON.",
      },
      httpError: auth0HttpError,
    },
  });

  async function getAccessToken(): Promise<string> {
    const cached = getCachedAccessToken(cacheKey);
    if (cached) return cached;

    if (signal.aborted || Date.now() >= deadlineAt) {
      throw new HttpError(504, "Auth0 request exceeded its deadline.", {
        code: "auth0_deadline_exceeded",
      });
    }

    let exchange = pendingTokenExchanges.get(cacheKey);
    if (!exchange) {
      const exchangeController = new AbortController();
      const exchangeTimer = setTimeout(() => exchangeController.abort(), 15_000);
      exchange = (async () => {
        try {
          let response: Response;
          try {
            response = await request(creds.tokenUrl, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                "User-Agent": "Paperclip",
              },
              body: JSON.stringify({
                grant_type: "client_credentials",
                client_id: creds.clientId,
                client_secret: creds.clientSecret,
                audience: creds.audience,
              }),
              signal: exchangeController.signal,
            });
          } catch (error) {
            if (exchangeController.signal.aborted || signal.aborted || Date.now() >= deadlineAt) {
              throw new HttpError(504, "Auth0 request exceeded its deadline.", {
                code: "auth0_deadline_exceeded",
              });
            }
            if (error instanceof HttpError) throw error;
            throw new HttpError(502, "Auth0 token request failed with a transport error.", {
              code: "auth0_upstream_error",
            });
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw auth0HttpError(response.status);
          }
          let parsed: unknown;
          try {
            parsed = await readBoundedJson(response);
          } catch (error) {
            if (exchangeController.signal.aborted || signal.aborted || Date.now() >= deadlineAt) {
              throw new HttpError(504, "Auth0 request exceeded its deadline.", {
                code: "auth0_deadline_exceeded",
              });
            }
            if (error instanceof HttpError) throw error;
            throw new HttpError(502, "Auth0 returned invalid token JSON.", {
              code: "auth0_invalid_response",
            });
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new HttpError(502, "Auth0 returned a malformed token response.", {
              code: "auth0_invalid_response",
            });
          }
          const record = parsed as Record<string, unknown>;
          if (typeof record.access_token !== "string" || !record.access_token.trim()) {
            throw new HttpError(502, "Auth0 token response was missing access_token.", {
              code: "auth0_invalid_response",
            });
          }
          const expiresInSec =
            typeof record.expires_in === "number" && Number.isFinite(record.expires_in) ? record.expires_in : 3600;
          const ttlMs = Math.max(0, (expiresInSec - 60) * 1000);
          setCachedAccessToken(cacheKey, record.access_token, Date.now() + ttlMs);
          return record.access_token;
        } finally {
          clearTimeout(exchangeTimer);
          if (pendingTokenExchanges.get(cacheKey) === exchange) {
            pendingTokenExchanges.delete(cacheKey);
          }
        }
      })();
      exchange.catch(() => {});
      pendingTokenExchanges.set(cacheKey, exchange);
    }

    return transport.withinDeadline(() => {
      const remainingMs = Math.max(1, deadlineAt - Date.now());
      return new Promise<string>((resolve, reject) => {
        const onAbort = () =>
          reject(new HttpError(504, "Auth0 request exceeded its deadline.", { code: "auth0_deadline_exceeded" }));
        const callerTimer = setTimeout(onAbort, remainingMs);
        signal.addEventListener("abort", onAbort, { once: true });
        exchange!.then(
          token => {
            clearTimeout(callerTimer);
            signal.removeEventListener("abort", onAbort);
            resolve(token);
          },
          err => {
            clearTimeout(callerTimer);
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    });
  }

  function sanitize<T>(value: T): T {
    const secrets = [creds.clientSecret, creds.clientId, creds.rawUrl];
    if (currentBearerToken) secrets.push(currentBearerToken);
    return transport.sanitize(redactSecrets(value, secrets)) as T;
  }

  async function sendGet(path: string, query?: Record<string, unknown>): Promise<unknown> {
    currentBearerToken = await getAccessToken();
    const { body } = await transport.send({ path, method: "GET", query });
    return body;
  }

  async function sendWrite(
    path: string,
    method: "POST" | "PATCH",
    jsonBody: Record<string, unknown>,
  ): Promise<unknown> {
    activeWriteDispatched = false;
    currentBearerToken = await getAccessToken();
    try {
      const { body } = await transport.send({ path, method, jsonBody });
      return body;
    } catch (error) {
      if (
        activeWriteDispatched &&
        error instanceof HttpError &&
        error.details &&
        (error.details as Record<string, unknown>).code === "auth0_deadline_exceeded"
      ) {
        throw new HttpError(
          504,
          "Auth0 timed out after the write request was dispatched. Inspect the resource before retrying.",
          { code: "auth0_outcome_unknown" },
        );
      }
      throw error;
    }
  }

  async function probe() {
    const body = await sendGet("/clients", { per_page: 1, page: 0, include_totals: true });
    const paged = extractPagedItems(body, "clients");
    paged.items.forEach(summarizeClient);
    return sanitize({
      connected: true,
      domain: creds.domain,
      totalClients: paged.total ?? paged.items.length,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as Auth0ToolName) {
      case "auth0_list_users": {
        assertAllowedKeys(args, ["q", "page", "per_page"]);
        const q = optionalString(args, "q", 500);
        const page = optionalInt(args, "page", 0, 100) ?? 0;
        const perPage = optionalInt(args, "per_page", 1, 100) ?? 20;
        const query: Record<string, unknown> = { page, per_page: perPage, include_totals: true };
        if (q !== undefined) {
          query.q = q;
          query.search_engine = "v3";
        }
        const body = await sendGet("/users", query);
        const paged = extractPagedItems(body, "users");
        return sanitize({
          total: paged.total,
          page,
          per_page: perPage,
          count: paged.items.length,
          users: paged.items.map(summarizeUser),
        });
      }

      case "auth0_get_user": {
        assertAllowedKeys(args, ["user_id"]);
        const userId = requiredId(args, "user_id");
        const body = await sendGet(`/users/${encodeURIComponent(userId)}`);
        return sanitize(summarizeUser(body));
      }

      case "auth0_list_roles": {
        assertAllowedKeys(args, ["name_filter", "page", "per_page"]);
        const nameFilter = optionalString(args, "name_filter", 128);
        const page = optionalInt(args, "page", 0, 100) ?? 0;
        const perPage = optionalInt(args, "per_page", 1, 100) ?? 20;
        const query: Record<string, unknown> = { page, per_page: perPage, include_totals: true };
        if (nameFilter !== undefined) query.name_filter = nameFilter;
        const body = await sendGet("/roles", query);
        const paged = extractPagedItems(body, "roles");
        return sanitize({
          total: paged.total,
          page,
          per_page: perPage,
          count: paged.items.length,
          roles: paged.items.map(summarizeRole),
        });
      }

      case "auth0_list_clients": {
        assertAllowedKeys(args, ["page", "per_page"]);
        const page = optionalInt(args, "page", 0, 100) ?? 0;
        const perPage = optionalInt(args, "per_page", 1, 100) ?? 20;
        const body = await sendGet("/clients", { page, per_page: perPage, include_totals: true });
        const paged = extractPagedItems(body, "clients");
        return sanitize({
          total: paged.total,
          page,
          per_page: perPage,
          count: paged.items.length,
          clients: paged.items.map(summarizeClient),
        });
      }

      case "auth0_list_logs": {
        assertAllowedKeys(args, ["q", "page", "per_page"]);
        const q = optionalString(args, "q", 500);
        const page = optionalInt(args, "page", 0, 100) ?? 0;
        const perPage = optionalInt(args, "per_page", 1, 100) ?? 20;
        const query: Record<string, unknown> = { page, per_page: perPage, include_totals: true };
        if (q !== undefined) query.q = q;
        const body = await sendGet("/logs", query);
        const paged = extractPagedItems(body, "logs");
        return sanitize({
          total: paged.total,
          page,
          per_page: perPage,
          count: paged.items.length,
          logs: paged.items.map(summarizeLog),
        });
      }

      case "auth0_update_user": {
        assertAllowedKeys(args, ["user_id", "blocked", "name", "nickname", "email_verified", "app_metadata", "user_metadata"]);
        const userId = requiredId(args, "user_id");
        const payload: Record<string, unknown> = {};
        const blocked = optionalBool(args, "blocked");
        if (blocked !== undefined) payload.blocked = blocked;
        const userName = optionalString(args, "name", 256);
        if (userName !== undefined) payload.name = userName;
        const nickname = optionalString(args, "nickname", 128);
        if (nickname !== undefined) payload.nickname = nickname;
        const emailVerified = optionalBool(args, "email_verified");
        if (emailVerified !== undefined) payload.email_verified = emailVerified;
        const appMetadata = optionalRecord(args, "app_metadata");
        if (appMetadata !== undefined) payload.app_metadata = appMetadata;
        const userMetadata = optionalRecord(args, "user_metadata");
        if (userMetadata !== undefined) payload.user_metadata = userMetadata;
        if (Object.keys(payload).length === 0) {
          throw new HttpError(422, "At least one field to update must be provided.", {
            code: "auth0_invalid_arguments",
          });
        }
        const body = await sendWrite(`/users/${encodeURIComponent(userId)}`, "PATCH", payload);
        try {
          return sanitize(summarizeUser(body));
        } catch {
          throw new HttpError(
            502,
            "Auth0 returned an unexpected response after updating the user. Inspect the user before retrying.",
            { code: "auth0_outcome_unknown" },
          );
        }
      }

      case "auth0_create_role": {
        assertAllowedKeys(args, ["name", "description"]);
        const roleName = optionalString(args, "name", 50);
        if (!roleName) {
          throw new HttpError(422, "name is required (1-50 characters).", {
            code: "auth0_invalid_arguments",
          });
        }
        const description = optionalString(args, "description", 256);
        const payload: Record<string, unknown> = { name: roleName };
        if (description !== undefined) payload.description = description;
        const body = await sendWrite("/roles", "POST", payload);
        try {
          return sanitize(summarizeRole(body));
        } catch {
          throw new HttpError(
            502,
            "Auth0 returned an unexpected response after creating the role. Inspect roles before retrying.",
            { code: "auth0_outcome_unknown" },
          );
        }
      }

      default:
        throw new HttpError(404, `Unknown Auth0 tool: ${name}`, {
          code: "auth0_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}

import { looksLikeCredentialToken } from "@paperclipai/shared";

// Redaction for HTTP log payloads.
//
// `customProps` in logger.ts copies `req.body` / `req.params` / `req.query`
// verbatim into the 4xx/5xx log lines so operators can diagnose. That means
// Better Auth's `POST /api/auth/sign-in/email` body (which has the user's
// plaintext password) and similar payloads (sign-up, reset-password, API
// keys via Authorization header equivalents) end up on disk.
//
// This walker returns a shallow copy of the input with values for sensitive
// keys replaced with the literal string "[REDACTED]". Recurses into nested
// objects/arrays. Caps depth so a hostile or accidental cycle can't pin
// the logger.

const SENSITIVE_KEYS = new Set<string>([
  // Provider setup payloads deliberately group all durable authentication
  // material under `credentials`. Redact the whole subtree instead of trying
  // to keep an ever-changing allowlist of provider-specific field names in
  // sync with every connector.
  "sealed",
  "handoff",
  "claim",
  "claimid",
  "claim_id",
  "managertoken",
  "manager_token",
  "configurationtoken",
  "configuration_token",
  "credential",
  "credentials",
  // The app-connect/reconnect envelope. Its keys are caller-chosen provider
  // config paths (`credentials.authorization`, `headers.X-Api-Key`), so they
  // never match a leaf name in this set; redact the envelope by name. This is
  // the durable half: the path list in http-log-redaction.ts only ever covers
  // shapes someone has already seen leak.
  "credentialvalues",
  "password",
  "currentpassword",
  "newpassword",
  "passwordconfirmation",
  "password_confirmation",
  "passwordconfirm",
  "password_confirm",
  "confirmpassword",
  "confirm_password",
  // Secret creation/update bodies use a generic `value` field. Failure logs
  // must prefer losing that diagnostic value over persisting credential
  // material. `token` is likewise ambiguous but frequently credential-bearing.
  "value",
  "token",
  "secret",
  "client_secret",
  "clientsecret",
  // api_key connectors whose provider issues an OAuth client (Tailscale and
  // similar) name the vaulted secret field `oauthClientSecret`. The client id
  // identifies the OAuth app and stays legible so a failed setup is debuggable.
  "oauthclientsecret",
  "oauth_client_secret",
  // Credential header names as they appear in flattened `headers.<name>` paths.
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "id_token",
  "idtoken",
  "api_key",
  "apikey",
  // Probe keys are transient, including rejected or future provider names.
  // Redact the whole container instead of maintaining a second key allowlist.
  "testcredentials",
  "authorization",
  "auth_token",
  "authtoken",
  "session_token",
  "sessiontoken",
  "private_key",
  "privatekey",
  // Defense in depth for legacy, malformed, or provider-specific payloads
  // that place a credential outside the standard `credentials` envelope.
  "app_secret",
  "appsecret",
  "application_secret",
  "applicationsecret",
  "bot_token",
  "bottoken",
  "secret_token",
  "secrettoken",
  "signing_secret",
  "signingsecret",
  "webhook_secret",
  "webhooksecret",
  "webhookkey",
  "webhookurl",
  "paperclip_capability",
  // The Claude setup-token and hosted Google redirect login fields.
  // `browserCode` carries a one-time sign-in code or loopback redirect URL,
  // `redirectUrl` carries an OAuth callback URL, and `authorization_code`
  // carries the OAuth code; none may reach a log line.
  "browsercode",
  "redirecturl",
  "redirect_url",
  "authorization_code",
  "code_verifier",
  "codeverifier",
  "authorizationcode",
  // The workspace login handoff ticket (PAP-17572). It is a signed bearer
  // credential carried as a query parameter, so it must never reach a log line
  // even though the exchange itself answers 302.
  "ticket",
  // Not secrets Paperclip holds, but attacker-authored prose: an OAuth provider
  // controls `error_description` / `error_uri` on the callback query string, and
  // `customProps` copies the whole query into 4xx log lines. Paperclip maps the
  // `error` code to its own copy instead of reflecting these, so they have no
  // debugging value here either (PAP-17108).
  "error_description",
  "errordescription",
  "error_uri",
  "erroruri",
]);

const MAX_DEPTH = 6;
const REDACTED = "[REDACTED]";
const URLISH_KEYS = new Set<string>([
  "href",
  "locator",
  "source",
  "source_locator",
  "sourcelocator",
  "source_url",
  "sourceurl",
  "uri",
  "url",
  // The Claude setup-token login URL. A structured `loginUrl` that reaches a log
  // sink keeps its origin and path only; the OAuth query, fragment, and any
  // credentials are stripped (SR-5 backstop).
  "loginurl",
  "login_url",
]);

// Connector setup bodies flatten provider config paths into single keys
// (`credentials.oauthClientSecret`, `headers.X-Api-Key`). Such a key never
// equals a name in SENSITIVE_KEYS, so the envelope that carries it
// (`credentialValues`) is redacted by name above. That leaves the same keys
// exposed wherever they travel without that envelope: a legacy or malformed
// body, a different container name, or a future flow that spreads them at the
// top level. A flattened path keeps its sensitive segment, so treat the path
// as sensitive when any segment is, and treat every `headers.<name>` path as a
// credential header because the only flows that flatten headers this way are
// the ones projecting secrets into outbound requests.
function isSensitiveKey(key: string): boolean {
  const lowered = key.toLowerCase();
  if (SENSITIVE_KEYS.has(lowered)) return true;
  if (!lowered.includes(".")) return false;
  const segments = lowered.split(".");
  if (segments[0] === "headers" && segments.length > 1) return true;
  return segments.some((segment) => SENSITIVE_KEYS.has(segment));
}

function isUrlishKey(key: string): boolean {
  return URLISH_KEYS.has(key.toLowerCase());
}

export function stripSecretBearingUrlParts(value: string): string {
  const suffixStart = value.search(/[?#]/);
  const withoutQueryOrFragment =
    (suffixStart === -1 ? value : value.slice(0, suffixStart)).replace(
      /(^|^[a-z][a-z\d+.-]*:\/\/[^/]*)(\/(?:(?:api\/)?invites\/(?![^/]+\/revoke(?:\/|$))|invite\/))[^/]+/i,
      "$1$2[REDACTED]",
    );

  try {
    const url = new URL(withoutQueryOrFragment);
    if (!url.username && !url.password) return withoutQueryOrFragment;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    // Request URLs are normally origin-form paths rather than absolute URLs.
    // They still need the same query/fragment policy as URL-valued payloads.
    return withoutQueryOrFragment;
  }
}

function isCredentialShapedKey(key: string): boolean {
  if (looksLikeCredentialToken(key)) return true;
  if (key.startsWith("access.") && looksLikeCredentialToken(key.slice("access.".length))) return true;
  return false;
}

function createRedactedKeyAllocator(existingKeys: ReadonlySet<string>): () => string {
  let usedBase = false;
  let nextSuffix = 2;
  return () => {
    if (!usedBase) {
      usedBase = true;
      if (!existingKeys.has(REDACTED)) return REDACTED;
    }
    while (existingKeys.has(`${REDACTED}_${nextSuffix}`)) {
      nextSuffix += 1;
    }
    const allocated = `${REDACTED}_${nextSuffix}`;
    nextSuffix += 1;
    return allocated;
  };
}

export function redactSensitive(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    if (depth + 1 > MAX_DEPTH) return undefined;
    return value.map((entry) => redactSensitive(entry, depth + 1));
  }
  const entries = Object.entries(value as Record<string, unknown>);
  let allocateRedactedKey: (() => string) | null = null;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of entries) {
    if (isCredentialShapedKey(key)) {
      if (!allocateRedactedKey) {
        allocateRedactedKey = createRedactedKeyAllocator(new Set(entries.map(([k]) => k)));
      }
      out[allocateRedactedKey()] = REDACTED;
      continue;
    }
    if (isSensitiveKey(key)) {
      out[key] = REDACTED;
      continue;
    }
    if (typeof entry === "string" && isUrlishKey(key)) {
      out[key] = stripSecretBearingUrlParts(entry);
      continue;
    }
    out[key] = redactSensitive(entry, depth + 1);
  }
  return out;
}

function collectSensitiveStringValuesInto(
  value: unknown,
  values: Set<string>,
  collectAll: boolean,
  depth: number,
): void {
  if (depth > MAX_DEPTH || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (collectAll && value.length > 0) values.add(value);
    return;
  }
  if (typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectSensitiveStringValuesInto(entry, values, collectAll, depth + 1);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const credentialKey = isCredentialShapedKey(key);
    if (credentialKey) values.add(key);
    collectSensitiveStringValuesInto(
      entry,
      values,
      collectAll || isSensitiveKey(key) || credentialKey,
      depth + 1,
    );
  }
}

/** Collects submitted credential strings without exposing them to callers' logs. */
export function collectSensitiveStringValues(value: unknown): string[] {
  const values = new Set<string>();
  collectSensitiveStringValuesInto(value, values, false, 0);
  return [...values];
}

function encodedSensitiveVariants(values: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const value of values) {
    const normalizedValues = new Set([value, value.trim()]);
    for (const normalizedValue of normalizedValues) {
      if (normalizedValue.length === 0) continue;
      variants.add(normalizedValue);
      const json = JSON.stringify(normalizedValue);
      if (json.length >= 2) variants.add(json.slice(1, -1));
      try {
        const urlEncoded = encodeURIComponent(normalizedValue);
        variants.add(urlEncoded);
        variants.add(urlEncoded.replaceAll("%20", "+"));
      } catch {
        // A lone UTF-16 surrogate is not URI-encodable. The raw and JSON-escaped
        // forms are still covered, and error handling must never throw again
        // while trying to sanitize malformed input.
      }
    }
  }
  return [...variants]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
}

/** Decode candidate spans rather than enumerating secret encodings. This also
 * finds credentials embedded inside an encoded diagnostic or authorization value.
 * Bound nesting so untrusted provider text cannot cause unbounded decoding work. */
function redactEncodedSensitiveOccurrences(text: string, variants: readonly string[], depth = 0): string {
  if (depth >= 3 || variants.length === 0) return text;
  const containsSecret = (decoded: string) => variants.some(value => decoded.includes(value))
    || redactEncodedSensitiveOccurrences(decoded, variants, depth + 1) !== decoded;
  const percentRedacted = text.replace(/[^\s<>"`]+/g, token => {
    if (!/%[0-9a-f]{2}/i.test(token)) return token;
    // Try URI and form encoding separately: '+' is literal in URI components.
    for (const candidate of [token, token.replaceAll("+", " ")]) {
      const decoded = candidate.replace(/(?:%[0-9a-f]{2})+/gi, span => {
        try { return decodeURIComponent(span); }
        catch { return span; } // Keep malformed UTF-8 without hiding valid spans.
      });
      if (containsSecret(decoded)) return REDACTED;
    }
    return token;
  });
  return percentRedacted.replace(/[A-Za-z0-9+/_-]+={0,2}/g, token => {
    if (token.length < 4) return token;
    const canonical = token.replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "");
    const bytes = Buffer.from(canonical, "base64");
    // Buffer accepts invalid base64; only inspect a lossless canonical decode.
    if (bytes.toString("base64").replace(/=+$/, "") !== canonical) return token;
    return containsSecret(bytes.toString("utf8")) ? REDACTED : token;
  });
}

/**
 * Redacts sensitive-shaped fields, then removes submitted credential values
 * wherever an upstream validator/provider echoed them into otherwise-safe
 * response prose.
 */
export function redactSensitiveValueOccurrences(
  value: unknown,
  sensitiveValues: readonly string[],
): unknown {
  const variants = encodedSensitiveVariants(sensitiveValues);
  const redacted = redactSensitive(value);

  const visit = (entry: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) return undefined;
    if (typeof entry === "string") {
      return variants.reduce(
        (text, sensitiveValue) => text.replaceAll(sensitiveValue, REDACTED),
        redactEncodedSensitiveOccurrences(entry, variants),
      );
    }
    if (entry === null || typeof entry !== "object") return entry;
    if (Array.isArray(entry))
      return entry.map((item) => visit(item, depth + 1));
    return Object.fromEntries(
      Object.entries(entry as Record<string, unknown>).map(([key, item]) => [
        key,
        visit(item, depth + 1),
      ]),
    );
  };

  return visit(redacted, 0);
}

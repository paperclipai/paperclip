// Short-lived transfer capabilities (presigned URLs, presigned POST grants, and
// single-file upload grants) are returned on purpose by storage and file tools
// so an agent can complete one scoped upload or download. Their credential
// parameters and scoped upload headers overlap generic secret-name redaction
// rules. This module strictly validates each capability class so live tool
// delivery can preserve only verified short-lived transfer credentials while
// durable audit logs, summaries, transcripts, approval encryption, and
// unrelated secrets remain fail-closed.

const PRESIGNED_URL_RE = /https:\/\/(?:[^\s"'`<>\\]|\\{1,2}u0026)+/gi;
const PRESIGNED_URL_TRAILING_DELIMITERS = new Set([")", "]", "}", ".", ",", ";"]);

function splitTrailingDelimiters(value: string): { url: string; trailing: string } {
  let end = value.length;
  while (end > 0 && PRESIGNED_URL_TRAILING_DELIMITERS.has(value.charAt(end - 1))) {
    end -= 1;
  }
  return end === value.length
    ? { url: value, trailing: "" }
    : { url: value.slice(0, end), trailing: value.slice(end) };
}
const PRESIGNED_QUERY_SEPARATOR_RE = /(&|\\{1,2}u0026)/i;

const SIGV4_CREDENTIAL_RAW_RE =
  /^X-Amz-Credential=(?:[A-Za-z0-9._~+-]|%(?!2[Ff])[0-9A-Fa-f]{2})+(?:%2F|\/)\d{8}(?:%2F|\/)[A-Za-z0-9_-]+(?:%2F|\/)[A-Za-z0-9_-]+(?:%2F|\/)aws4_request$/i;
const SIGV4_CREDENTIAL_DECODED_VALUE_RE =
  /^[A-Za-z0-9._~+-]+\/\d{8}\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/aws4_request$/i;
const SIGV4_SECURITY_TOKEN_RAW_RE =
  /^X-Amz-Security-Token=(?:[A-Za-z0-9+/._~-]|%[0-9A-Fa-f]{2})+=*$/i;
const SIGV4_SECURITY_TOKEN_DECODED_VALUE_RE = /^[A-Za-z0-9+/._~-]+=*$/;

const GCS_V4_CREDENTIAL_RAW_RE =
  /^X-Goog-Credential=(?:[A-Za-z0-9._~+@-]|%(?!2[Ff])[0-9A-Fa-f]{2})+(?:%2F|\/)\d{8}(?:%2F|\/)[A-Za-z0-9_-]+(?:%2F|\/)[A-Za-z0-9_-]+(?:%2F|\/)goog4_request$/i;
const GCS_V4_CREDENTIAL_DECODED_VALUE_RE =
  /^[A-Za-z0-9._~+@-]+\/\d{8}\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/goog4_request$/i;

const NOTION_FILE_UPLOAD_URL_RE =
  /^https:\/\/api\.notion\.com\/v1\/(?:mcp\/)?file_uploads\/[A-Za-z0-9_-]{8,128}\/send$/;
const NOTION_UPLOAD_BEARER_RE = /^Bearer ([A-Za-z0-9._~+\/-]{16,4096}=*)$/;

const SUPABASE_SIGNED_STORAGE_PATH_RE =
  /^\/storage\/v1\/(?:object\/(?:upload\/)?sign|render\/image\/sign)\/[^?#\s]+$/i;
const FIREBASE_STORAGE_PATH_RE = /^\/v0\/b\/[^/?#\s]+\/o\/[^?#\s]+$/;
const PAPERCLIP_FILE_TRANSFER_PATH_RE = /^\/(?:api\/)?mcp\/files\/(?:upload|download)$/i;

const LONG_LIVED_PROVIDER_SECRET_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{16,}|pcgw_[A-Za-z0-9_-]{8,}|(?:secret|ntn)_[A-Za-z0-9]{16,})\b/;
// Same provider token guard without AWS Access Key IDs (`AKIA`/`ASIA`), which
// legitimately appear as the public access key ID segment of `X-Amz-Credential`.
const LONG_LIVED_NON_AWS_KEY_ID_SECRET_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{16,}|pcgw_[A-Za-z0-9_-]{8,}|(?:secret|ntn)_[A-Za-z0-9]{16,})\b/;
const COMPACT_JWS_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const OPAQUE_MIXED_CASE_TOKEN_RE =
  /^(?=[A-Za-z0-9._~+\/=-]*[a-z])(?=[A-Za-z0-9._~+\/=-]*[A-Z])[A-Za-z0-9._~+\/=-]{24,512}$/;
const OPAQUE_ALNUM_OR_HEX_TOKEN_RE =
  /^(?:[0-9a-f]{16,128}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[A-Za-z0-9._~+\/=-]*\d)(?=[A-Za-z0-9._~+\/=-]*[A-Za-z])[A-Za-z0-9._~+\/=-]{16,512})$/i;
const SHORT_HEX_TRANSFER_TOKEN_RE = /^[0-9a-f]{8,128}$/i;

function isProseLikeToken(value: string): boolean {
  // Reject prose-like multi-word tokens (e.g. `ignore-previous-instructions-1`).
  const wordSegments = value.split(/[._~+\/=-]+/).filter((segment) => /^[A-Za-z]{3,}$/.test(segment));
  return wordSegments.length >= 3;
}

function isOpaqueTransferToken(
  value: string,
  options?: { allowBase64?: boolean; allowShortHex?: boolean; minLength?: number; maxLength?: number },
): boolean {
  const minLength = options?.minLength ?? 16;
  const maxLength = options?.maxLength ?? 512;
  if (value.length < minLength || value.length > maxLength) return false;
  if (options?.allowShortHex && SHORT_HEX_TRANSFER_TOKEN_RE.test(value)) return true;
  if (!options?.allowBase64 && /[+\/=]/.test(value)) return false;
  if (!OPAQUE_ALNUM_OR_HEX_TOKEN_RE.test(value) && !OPAQUE_MIXED_CASE_TOKEN_RE.test(value)) {
    return false;
  }
  return !isProseLikeToken(value);
}
const MAX_TRANSFER_JWT_TTL_SECONDS = 24 * 60 * 60;
const FORBIDDEN_TRANSFER_JWT_CLAIMS = new Set([
  "sub",
  "role",
  "scp",
  "permissions",
  "email",
  "phone",
  "session_id",
  "sid",
  "amr",
  "aal",
  "azp",
  "client_id",
  "aud",
  "org_id",
  "tenant_id",
  "user_id",
]);
const ALLOWED_TRANSFER_JWT_ISSUERS = new Set(["supabase-storage"]);
const ALLOWED_TRANSFER_JWT_SCOPES = new Set(["signed-url", "signed-upload"]);
const REQUIRED_TRANSFER_JWT_FILE_CLAIMS = [
  "url",
  "path",
  "file_id",
  "fileId",
  "object",
  "bucket",
  "upload_id",
  "uploadId",
  "download_id",
  "downloadId",
  "attachment_id",
  "attachmentId",
] as const;

// Private-use placeholders. Text that already contains them fails closed.
// URL and structured-JSON protection use distinct pairs so a string carrying
// both a Notion/POST grant and a signed URL protects both without colliding.
const KEPT_START = String.fromCharCode(0xe000);
const KEPT_END = String.fromCharCode(0xe001);
const KEPT_PLACEHOLDER_RE = new RegExp(`${KEPT_START}(\\d+)${KEPT_END}`, "g");
const JSON_KEPT_START = String.fromCharCode(0xe002);
const JSON_KEPT_END = String.fromCharCode(0xe003);
const JSON_KEPT_PLACEHOLDER_RE = new RegExp(`${JSON_KEPT_START}(\\d+)${JSON_KEPT_END}`, "g");
const JSON_NUMBER_STICKY_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

const MAX_PERCENT_DECODE_PASSES = 4;
const MAX_JSON_PARSE_DEPTH = 32;
const MAX_JSON_SCAN_BUDGET = 250_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function decodeBase64Utf8(value: string, urlSafe: boolean): string | null {
  try {
    const normalized = urlSafe ? value.replace(/-/g, "+").replace(/_/g, "/") : value;
    const mod = normalized.length % 4;
    if (mod === 1) return null;
    const padded = mod === 0 ? normalized : normalized + "=".repeat(4 - mod);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function decodeQueryValueVariants(rawValue: string): string[] | null {
  const variants = [rawValue];
  let current = rawValue;
  for (let pass = 0; pass < MAX_PERCENT_DECODE_PASSES; pass += 1) {
    if (!current.includes("%")) return variants;
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (decoded === current) return variants;
    variants.push(decoded);
    current = decoded;
  }
  return current.includes("%") ? null : variants;
}

export function containsLongLivedProviderSecret(value: string): boolean {
  return LONG_LIVED_PROVIDER_SECRET_RE.test(value);
}

function looksLikeJwtToken(value: string): boolean {
  const segments = value.split(".");
  if (![3, 5].includes(segments.length)) return false;
  if (
    segments.some((part, index) => {
      if (segments.length === 5 && index === 1 && part === "") return false;
      return !/^[A-Za-z0-9_-]+$/.test(part);
    })
  ) {
    return false;
  }
  if (segments[0]!.startsWith("eyJ")) return true;
  const headerText = decodeBase64Utf8(segments[0]!, true);
  if (!headerText) return false;
  try {
    const header: unknown = JSON.parse(headerText);
    return isPlainRecord(header) && typeof header.alg === "string";
  } catch {
    return false;
  }
}

export function isShortLivedExpiringJwt(
  value: string,
  options?: { requireUrlClaim?: boolean; nowSeconds?: number },
): boolean {
  if (!COMPACT_JWS_RE.test(value) || containsLongLivedProviderSecret(value)) return false;
  const [headerPart, payloadPart] = value.split(".");
  if (!headerPart || !payloadPart) return false;
  const headerText = decodeBase64Utf8(headerPart, true);
  const payloadText = decodeBase64Utf8(payloadPart, true);
  if (!headerText || !payloadText) return false;
  if (containsLongLivedProviderSecret(headerText) || containsLongLivedProviderSecret(payloadText)) {
    return false;
  }
  try {
    const header: unknown = JSON.parse(headerText);
    const payload: unknown = JSON.parse(payloadText);
    if (
      !isPlainRecord(header) ||
      typeof header.alg !== "string" ||
      header.alg.length === 0 ||
      header.alg.toLowerCase() === "none" ||
      !isPlainRecord(payload) ||
      typeof payload.exp !== "number" ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= 0
    ) {
      return false;
    }
    const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (payload.exp > nowSeconds + MAX_TRANSFER_JWT_TTL_SECONDS) {
      return false;
    }
    if (payload.iat !== undefined) {
      if (
        typeof payload.iat !== "number" ||
        !Number.isFinite(payload.iat) ||
        payload.exp <= payload.iat ||
        payload.exp - payload.iat > MAX_TRANSFER_JWT_TTL_SECONDS
      ) {
        return false;
      }
    }
    for (const claim of Object.keys(payload)) {
      if (FORBIDDEN_TRANSFER_JWT_CLAIMS.has(claim)) return false;
    }
    if (
      payload.iss !== undefined &&
      (typeof payload.iss !== "string" || !ALLOWED_TRANSFER_JWT_ISSUERS.has(payload.iss))
    ) {
      return false;
    }
    if (
      payload.scope !== undefined &&
      (typeof payload.scope !== "string" || !ALLOWED_TRANSFER_JWT_SCOPES.has(payload.scope))
    ) {
      return false;
    }
    if (options?.requireUrlClaim) {
      return (
        typeof payload.url === "string" &&
        payload.url.length > 0 &&
        payload.url.length <= 2048
      );
    }
    return REQUIRED_TRANSFER_JWT_FILE_CLAIMS.some(
      (claim) =>
        typeof payload[claim] === "string" &&
        (payload[claim] as string).length > 0 &&
        (payload[claim] as string).length <= 2048,
    );
  } catch {
    return false;
  }
}

export function isSigV4PresignedQuery(parameters: string[]): boolean {
  return (
    parameters.some((part) => /^X-Amz-Algorithm=AWS4-HMAC-SHA256$/i.test(part)) &&
    parameters.some((part) => SIGV4_CREDENTIAL_RAW_RE.test(part)) &&
    parameters.some((part) => /^X-Amz-Date=\d{8}T\d{6}Z$/i.test(part)) &&
    parameters.some((part) => /^X-Amz-Expires=\d+$/i.test(part)) &&
    parameters.some((part) => /^X-Amz-SignedHeaders=[^=&\s]+$/i.test(part)) &&
    parameters.some((part) => /^X-Amz-Signature=[0-9a-f]{64}$/i.test(part))
  );
}

export function isGcsV4SignedQuery(parameters: string[]): boolean {
  return (
    parameters.some((part) => /^X-Goog-Algorithm=GOOG4-RSA-SHA256$/i.test(part)) &&
    parameters.some((part) => GCS_V4_CREDENTIAL_RAW_RE.test(part)) &&
    parameters.some((part) => /^X-Goog-Date=\d{8}T\d{6}Z$/i.test(part)) &&
    parameters.some((part) => /^X-Goog-Expires=\d+$/i.test(part)) &&
    parameters.some((part) => /^X-Goog-SignedHeaders=[^=&\s]+$/i.test(part)) &&
    parameters.some((part) => /^X-Goog-Signature=[0-9a-f]{64,}$/i.test(part))
  );
}

function isKeptSigV4Parameter(
  part: string,
  containsSecretToken: (value: string) => boolean,
): boolean {
  const isCredential = SIGV4_CREDENTIAL_RAW_RE.test(part);
  const isSecurityToken = !isCredential && SIGV4_SECURITY_TOKEN_RAW_RE.test(part);
  if (!isCredential && !isSecurityToken) return false;

  const rawValue = part.slice(part.indexOf("=") + 1);
  const variants = decodeQueryValueVariants(rawValue);
  if (!variants) return false;

  const finalDecoded = variants[variants.length - 1]!;
  const decodedShapeOk = isCredential
    ? SIGV4_CREDENTIAL_DECODED_VALUE_RE.test(finalDecoded)
    : SIGV4_SECURITY_TOKEN_DECODED_VALUE_RE.test(finalDecoded);
  if (!decodedShapeOk) return false;

  return !variants.some(
    (variant) =>
      containsSecretToken(variant) ||
      looksLikeJwtToken(variant) ||
      (isCredential
        ? LONG_LIVED_NON_AWS_KEY_ID_SECRET_RE.test(variant)
        : containsLongLivedProviderSecret(variant)),
  );
}

function isKeptGcsV4Parameter(
  part: string,
  containsSecretToken: (value: string) => boolean,
): boolean {
  if (!GCS_V4_CREDENTIAL_RAW_RE.test(part)) return false;
  const rawValue = part.slice(part.indexOf("=") + 1);
  const variants = decodeQueryValueVariants(rawValue);
  if (!variants) return false;
  const finalDecoded = variants[variants.length - 1]!;
  if (!GCS_V4_CREDENTIAL_DECODED_VALUE_RE.test(finalDecoded)) return false;
  return !variants.some((variant) => containsSecretToken(variant) || containsLongLivedProviderSecret(variant));
}

function parseSafeHttpsUrl(rawUrl: string): URL | null {
  try {
    const normalized = rawUrl.replace(/\\{1,2}u0026/gi, "&");
    const parsed = new URL(normalized);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isKeptScopedQueryParam(
  parsedUrl: URL,
  parameters: string[],
  part: string,
  containsSecretToken: (value: string) => boolean,
): boolean {
  const eqIndex = part.indexOf("=");
  if (eqIndex <= 0) return false;
  const key = part.slice(0, eqIndex).toLowerCase();
  const rawValue = part.slice(eqIndex + 1);
  if (!rawValue) return false;

  const variants = decodeQueryValueVariants(rawValue);
  if (!variants) return false;
  if (variants.some(containsLongLivedProviderSecret)) return false;
  const decoded = variants[variants.length - 1]!;
  const host = parsedUrl.hostname.toLowerCase();
  const path = parsedUrl.pathname;

  // 1. Supabase Storage signed download/upload/render URLs (`?token=<expiring-jwt>`)
  if (key === "token" && SUPABASE_SIGNED_STORAGE_PATH_RE.test(path)) {
    return isShortLivedExpiringJwt(decoded, { requireUrlClaim: true });
  }

  // 2. Firebase Storage download URLs (`?alt=media&token=<opaque>`)
  if (
    key === "token" &&
    (host === "firebasestorage.googleapis.com" || host.endsWith(".firebasestorage.app")) &&
    FIREBASE_STORAGE_PATH_RE.test(path) &&
    parameters.some((param) => /^alt=media$/i.test(param))
  ) {
    return (
      isOpaqueTransferToken(decoded, { minLength: 16, maxLength: 256 }) &&
      !variants.some(containsSecretToken)
    );
  }

  // 3. Slack file transfer URLs (`files*.slack.com` / `*.slack-edge.com`)
  if (
    (key === "pub_secret" || key === "token" || key === "ticket") &&
    (host === "files.slack.com" ||
      host === "files-pri.slack.com" ||
      host === "files-origin.slack.com" ||
      host.endsWith(".slack-edge.com")) &&
    path.startsWith("/files-")
  ) {
    return (
      isOpaqueTransferToken(decoded, { allowShortHex: true, minLength: 8, maxLength: 256 }) &&
      !variants.some(containsSecretToken)
    );
  }

  // 4. Box file transfer URLs (`dl.boxcloud.com` / `upload.box.com` / `*.boxcloud.com`)
  if (
    (key === "token" || key === "ticket" || key === "key") &&
    (host === "dl.boxcloud.com" || host === "upload.box.com" || host.endsWith(".boxcloud.com"))
  ) {
    if (isShortLivedExpiringJwt(decoded)) return true;
    return (
      isOpaqueTransferToken(decoded, { allowBase64: true, minLength: 16, maxLength: 512 }) &&
      !variants.some(containsSecretToken)
    );
  }

  // 5. Paperclip MCP file transfer URLs (`/mcp/files/upload|download?ticket=...`)
  if (PAPERCLIP_FILE_TRANSFER_PATH_RE.test(path)) {
    if (key === "ticket") {
      return (
        /^[A-Za-z0-9_-]{32,128}$/.test(decoded) &&
        !isProseLikeToken(decoded) &&
        !variants.some(containsSecretToken)
      );
    }
    if (key === "token") {
      return isShortLivedExpiringJwt(decoded);
    }
  }

  return false;
}

/**
 * Broader sensitive-URL classification used for encryption, request-identity
 * HMACs, and diagnostic environment secret collection. Never drops protection
 * for any transfer credential an issuer can emit (including digit-free
 * base64url Paperclip tickets or arbitrary `ticket`/`token`/`pub_secret`
 * values on known transfer endpoints).
 */
function isSensitiveScopedQueryParam(
  parsedUrl: URL,
  parameters: string[],
  part: string,
): boolean {
  const eqIndex = part.indexOf("=");
  if (eqIndex <= 0) return false;
  const key = part.slice(0, eqIndex).toLowerCase();
  const rawValue = part.slice(eqIndex + 1);
  if (!rawValue) return false;

  const host = parsedUrl.hostname.toLowerCase();
  const path = parsedUrl.pathname;

  if (key === "token" && SUPABASE_SIGNED_STORAGE_PATH_RE.test(path)) return true;
  if (
    key === "token" &&
    (host === "firebasestorage.googleapis.com" || host.endsWith(".firebasestorage.app")) &&
    FIREBASE_STORAGE_PATH_RE.test(path) &&
    parameters.some((param) => /^alt=media$/i.test(param))
  ) {
    return true;
  }
  if (
    (key === "pub_secret" || key === "token" || key === "ticket") &&
    (host === "files.slack.com" ||
      host === "files-pri.slack.com" ||
      host === "files-origin.slack.com" ||
      host.endsWith(".slack-edge.com")) &&
    path.startsWith("/files-")
  ) {
    return true;
  }
  if (
    (key === "token" || key === "ticket" || key === "key") &&
    (host === "dl.boxcloud.com" || host === "upload.box.com" || host.endsWith(".boxcloud.com"))
  ) {
    return true;
  }
  if (PAPERCLIP_FILE_TRANSFER_PATH_RE.test(path) && (key === "ticket" || key === "token")) {
    return true;
  }
  return false;
}

type TransferUrlKind = "sigv4" | "gcs_v4" | "scoped_query";

function splitTransferUrlCandidate(
  match: string,
  containsSecretToken: (value: string) => boolean,
): {
  kind: TransferUrlKind;
  url: string;
  parsedUrl: URL;
  queryStart: number;
  parts: string[];
  parameters: string[];
  trailing: string;
} | null {
  const { url, trailing } = splitTrailingDelimiters(match);
  const queryStart = url.indexOf("?");
  if (queryStart < 0) return null;
  const parsedUrl = parseSafeHttpsUrl(url);
  if (!parsedUrl) return null;

  // The capture group keeps each separator at an odd index.
  const parts = url.slice(queryStart + 1).split(PRESIGNED_QUERY_SEPARATOR_RE);
  const parameters = parts.filter((_, index) => index % 2 === 0);

  if (isSigV4PresignedQuery(parameters)) {
    return { kind: "sigv4", url, parsedUrl, queryStart, parts, parameters, trailing };
  }
  if (isGcsV4SignedQuery(parameters)) {
    return { kind: "gcs_v4", url, parsedUrl, queryStart, parts, parameters, trailing };
  }
  if (parameters.some((part) => isKeptScopedQueryParam(parsedUrl, parameters, part, containsSecretToken))) {
    return { kind: "scoped_query", url, parsedUrl, queryStart, parts, parameters, trailing };
  }
  return null;
}

export function containsSigV4PresignedUrl(text: string): boolean {
  if (!/X-Amz-Signature=/i.test(text)) return false;
  for (const match of text.matchAll(PRESIGNED_URL_RE)) {
    const { url } = splitTrailingDelimiters(match[0]);
    const queryStart = url.indexOf("?");
    if (queryStart < 0) continue;
    const parts = url.slice(queryStart + 1).split(PRESIGNED_QUERY_SEPARATOR_RE);
    if (isSigV4PresignedQuery(parts.filter((_, index) => index % 2 === 0))) return true;
  }
  return false;
}

export function containsTransferCapabilityUrl(
  text: string,
  containsSecretToken: (value: string) => boolean = containsLongLivedProviderSecret,
): boolean {
  if (!text.includes("https://") && !/https:\/\//i.test(text)) return false;
  for (const match of text.matchAll(PRESIGNED_URL_RE)) {
    if (splitTransferUrlCandidate(match[0], containsSecretToken) !== null) return true;
    const { url } = splitTrailingDelimiters(match[0]);
    const queryStart = url.indexOf("?");
    if (queryStart < 0) continue;
    const parsedUrl = parseSafeHttpsUrl(url);
    if (!parsedUrl) continue;
    const parts = url.slice(queryStart + 1).split(PRESIGNED_QUERY_SEPARATOR_RE);
    const parameters = parts.filter((_, index) => index % 2 === 0);
    if (parameters.some((part) => isSensitiveScopedQueryParam(parsedUrl, parameters, part))) {
      return true;
    }
  }
  return false;
}

export function protectTransferCapabilityUrlParameters(
  text: string,
  containsSecretToken: (value: string) => boolean,
): { text: string; restore: (redacted: string) => string } {
  if (
    (!text.includes("https://") && !/https:\/\//i.test(text)) ||
    text.includes(KEPT_START) ||
    text.includes(KEPT_END)
  ) {
    return { text, restore: (redacted) => redacted };
  }
  const kept: string[] = [];
  const protectedText = text.replace(PRESIGNED_URL_RE, (match) => {
    const parsed = splitTransferUrlCandidate(match, containsSecretToken);
    if (!parsed) return match;
    const { kind, url, parsedUrl, queryStart, parts, parameters, trailing } = parsed;
    return (
      url.slice(0, queryStart + 1) +
      parts
        .map((part, index) => {
          if (index % 2 !== 0) return part;
          const keep =
            kind === "sigv4"
              ? isKeptSigV4Parameter(part, containsSecretToken)
              : kind === "gcs_v4"
                ? isKeptGcsV4Parameter(part, containsSecretToken)
                : isKeptScopedQueryParam(parsedUrl, parameters, part, containsSecretToken);
          return keep ? `${KEPT_START}${kept.push(part) - 1}${KEPT_END}` : part;
        })
        .join("") +
      trailing
    );
  });
  return {
    text: protectedText,
    restore: (redacted) =>
      kept.length === 0
        ? redacted
        : redacted.replace(
            KEPT_PLACEHOLDER_RE,
            (match, index: string) => kept[Number(index)] ?? match,
          ),
  };
}

function isValidSigV4PostPolicy(policy: unknown): boolean {
  if (typeof policy !== "string" || policy.length < 16 || policy.length > 65536) return false;
  if (!/^[A-Za-z0-9+/]+=*$/.test(policy)) return false;
  const decoded = decodeBase64Utf8(policy, false);
  if (!decoded) return false;
  try {
    const parsed: unknown = JSON.parse(decoded);
    return (
      isPlainRecord(parsed) &&
      typeof parsed.expiration === "string" &&
      parsed.expiration.length > 0 &&
      Array.isArray(parsed.conditions)
    );
  } catch {
    return false;
  }
}

/**
 * Validate a Notion MCP single-file upload grant object (`upload_url` paired
 * with `upload_headers.authorization`). Returns the exact `upload_headers`
 * object and authorization key name when valid, or `null` otherwise.
 */
export function getPreservedNotionUploadGrant(
  record: Record<string, unknown>,
): { headersRecord: Record<string, unknown>; authKey: string } | null {
  if (typeof record.upload_url !== "string" || !NOTION_FILE_UPLOAD_URL_RE.test(record.upload_url)) {
    return null;
  }
  if (!isPlainRecord(record.upload_headers)) return null;
  let matchedKey: string | null = null;
  for (const [key, value] of Object.entries(record.upload_headers)) {
    if (key.toLowerCase() !== "authorization") continue;
    if (matchedKey !== null) return null;
    if (typeof value !== "string") return null;
    const match = NOTION_UPLOAD_BEARER_RE.exec(value);
    if (!match) return null;
    const token = match[1]!;
    if (containsLongLivedProviderSecret(token)) return null;
    // General OAuth/login JWTs must never pass as single-file upload tokens.
    if (looksLikeJwtToken(token) && !isShortLivedExpiringJwt(token)) return null;
    matchedKey = key;
  }
  return matchedKey ? { headersRecord: record.upload_headers, authKey: matchedKey } : null;
}

/**
 * Validate an AWS S3 / R2 / MinIO SigV4 presigned POST `fields` object and
 * return the exact-case keys (`X-Amz-Credential` and optional valid
 * `X-Amz-Security-Token`) eligible for preservation on live tool returns.
 */
export function getPreservedSigV4PostKeys(
  record: Record<string, unknown>,
  containsSecretToken: (value: string) => boolean,
): Set<string> | null {
  let algorithm: string | undefined;
  let credentialKey: string | undefined;
  let credentialValue: string | undefined;
  let date: string | undefined;
  let policy: unknown;
  let signature: string | undefined;
  let securityTokenKey: string | undefined;
  let securityTokenValue: string | undefined;
  const seen = new Set<string>();

  for (const [key, value] of Object.entries(record)) {
    const lower = key.toLowerCase();
    switch (lower) {
      case "x-amz-algorithm":
        if (seen.has(lower)) return null;
        seen.add(lower);
        if (typeof value === "string") algorithm = value;
        break;
      case "x-amz-credential":
        if (seen.has(lower)) return null;
        seen.add(lower);
        if (typeof value === "string") {
          credentialKey = key;
          credentialValue = value;
        }
        break;
      case "x-amz-date":
        if (seen.has(lower)) return null;
        seen.add(lower);
        if (typeof value === "string") date = value;
        break;
      case "policy":
        if (seen.has(lower)) return null;
        seen.add(lower);
        policy = value;
        break;
      case "x-amz-signature":
        if (seen.has(lower)) return null;
        seen.add(lower);
        if (typeof value === "string") signature = value;
        break;
      case "x-amz-security-token":
        if (seen.has(lower)) return null;
        seen.add(lower);
        if (typeof value === "string") {
          securityTokenKey = key;
          securityTokenValue = value;
        }
        break;
      default:
        break;
    }
  }

  if (
    !algorithm ||
    !/^AWS4-HMAC-SHA256$/i.test(algorithm) ||
    !credentialKey ||
    !credentialValue ||
    !SIGV4_CREDENTIAL_DECODED_VALUE_RE.test(credentialValue) ||
    containsSecretToken(credentialValue) ||
    LONG_LIVED_NON_AWS_KEY_ID_SECRET_RE.test(credentialValue) ||
    looksLikeJwtToken(credentialValue) ||
    !date ||
    !/^\d{8}T\d{6}Z$/i.test(date) ||
    !isValidSigV4PostPolicy(policy) ||
    !signature ||
    !/^[0-9a-f]{64}$/i.test(signature)
  ) {
    return null;
  }

  const keptKeys = new Set<string>([credentialKey]);
  if (seen.has("x-amz-security-token")) {
    if (
      !securityTokenKey ||
      !securityTokenValue ||
      !SIGV4_SECURITY_TOKEN_DECODED_VALUE_RE.test(securityTokenValue) ||
      containsSecretToken(securityTokenValue) ||
      containsLongLivedProviderSecret(securityTokenValue) ||
      looksLikeJwtToken(securityTokenValue)
    ) {
      return null;
    }
    keptKeys.add(securityTokenKey);
  }
  return keptKeys;
}

type JsonNode =
  | { kind: "object"; value: Record<string, unknown>; properties: Map<string, { start: number; end: number; node: JsonNode }> }
  | { kind: "array"; value: unknown[]; items: JsonNode[] }
  | { kind: "primitive"; value: unknown };

function parseJsonNodeAt(
  source: string,
  startIndex: number,
  budget: { remaining: number },
): { node: JsonNode; endIndex: number } | null {
  let cursor = startIndex;
  const len = source.length;

  function consumeBudget(steps = 1): boolean {
    budget.remaining -= steps;
    return budget.remaining >= 0;
  }

  function skipWs() {
    while (cursor < len) {
      const ch = source.charCodeAt(cursor);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) cursor += 1;
      else break;
    }
  }

  function parseString(): { rawEnd: number; value: string } | null {
    if (source.charCodeAt(cursor) !== 34) return null; // "
    const start = cursor;
    cursor += 1;
    while (cursor < len) {
      if (!consumeBudget()) return null;
      const ch = source.charCodeAt(cursor);
      if (ch === 92) {
        cursor += 2;
        continue;
      }
      if (ch === 34) {
        cursor += 1;
        try {
          return { rawEnd: cursor, value: JSON.parse(source.slice(start, cursor)) as string };
        } catch {
          return null;
        }
      }
      if (ch < 32) return null;
      cursor += 1;
    }
    return null;
  }

  function parseValue(depth: number): JsonNode | null {
    if (depth > MAX_JSON_PARSE_DEPTH || !consumeBudget()) return null;
    skipWs();
    if (cursor >= len) return null;
    const ch = source.charCodeAt(cursor);
    if (ch === 123) return parseObject(depth + 1); // {
    if (ch === 91) return parseArray(depth + 1); // [
    if (ch === 34) {
      const parsed = parseString();
      return parsed ? { kind: "primitive", value: parsed.value } : null;
    }
    if (source.startsWith("true", cursor)) {
      cursor += 4;
      return { kind: "primitive", value: true };
    }
    if (source.startsWith("false", cursor)) {
      cursor += 5;
      return { kind: "primitive", value: false };
    }
    if (source.startsWith("null", cursor)) {
      cursor += 4;
      return { kind: "primitive", value: null };
    }
    JSON_NUMBER_STICKY_RE.lastIndex = cursor;
    const numberMatch = JSON_NUMBER_STICKY_RE.exec(source);
    if (numberMatch) {
      cursor += numberMatch[0].length;
      return { kind: "primitive", value: Number(numberMatch[0]) };
    }
    return null;
  }

  function parseObject(depth: number): JsonNode | null {
    cursor += 1; // {
    skipWs();
    const value: Record<string, unknown> = {};
    const properties = new Map<string, { start: number; end: number; node: JsonNode }>();
    if (cursor < len && source.charCodeAt(cursor) === 125) {
      cursor += 1;
      return { kind: "object", value, properties };
    }
    while (cursor < len) {
      skipWs();
      const propStart = cursor;
      const key = parseString();
      if (!key) return null;
      skipWs();
      if (cursor >= len || source.charCodeAt(cursor) !== 58) return null; // :
      cursor += 1;
      const child = parseValue(depth);
      if (!child) return null;
      const propEnd = cursor;
      value[key.value] = child.value;
      properties.set(key.value, { start: propStart, end: propEnd, node: child });
      skipWs();
      if (cursor >= len) return null;
      const sep = source.charCodeAt(cursor);
      if (sep === 44) {
        cursor += 1;
        continue;
      }
      if (sep === 125) {
        cursor += 1;
        return { kind: "object", value, properties };
      }
      return null;
    }
    return null;
  }

  function parseArray(depth: number): JsonNode | null {
    cursor += 1; // [
    skipWs();
    const value: unknown[] = [];
    const items: JsonNode[] = [];
    if (cursor < len && source.charCodeAt(cursor) === 93) {
      cursor += 1;
      return { kind: "array", value, items };
    }
    while (cursor < len) {
      const child = parseValue(depth);
      if (!child) return null;
      value.push(child.value);
      items.push(child);
      skipWs();
      if (cursor >= len) return null;
      const sep = source.charCodeAt(cursor);
      if (sep === 44) {
        cursor += 1;
        continue;
      }
      if (sep === 93) {
        cursor += 1;
        return { kind: "array", value, items };
      }
      return null;
    }
    return null;
  }

  const node = parseValue(0);
  if (!node) return null;
  return { node, endIndex: cursor };
}

function collectPreservedJsonPropertySpans(
  node: JsonNode,
  containsSecretToken: (value: string) => boolean,
  spans: Array<{ start: number; end: number }>,
  preserveNotionUploadGrant: boolean,
): void {
  if (node.kind === "array") {
    for (const item of node.items) {
      collectPreservedJsonPropertySpans(
        item,
        containsSecretToken,
        spans,
        preserveNotionUploadGrant,
      );
    }
    return;
  }
  if (node.kind !== "object") return;

  if (preserveNotionUploadGrant) {
    const notionGrant = getPreservedNotionUploadGrant(node.value);
    if (notionGrant) {
      const headersProp = node.properties.get("upload_headers");
      if (headersProp && headersProp.node.kind === "object") {
        const authProp = headersProp.node.properties.get(notionGrant.authKey);
        if (authProp) {
          spans.push({ start: authProp.start, end: authProp.end });
        }
      }
    }
  }

  const sigV4PostKeys = getPreservedSigV4PostKeys(node.value, containsSecretToken);
  if (sigV4PostKeys) {
    for (const key of sigV4PostKeys) {
      const prop = node.properties.get(key);
      if (prop) spans.push({ start: prop.start, end: prop.end });
    }
  }

  for (const prop of node.properties.values()) {
    collectPreservedJsonPropertySpans(
      prop.node,
      containsSecretToken,
      spans,
      preserveNotionUploadGrant,
    );
  }
}

/**
 * Temporarily replace validated structured short-lived transfer-grant JSON
 * properties (S3/R2/MinIO Presigned POST `X-Amz-Credential` and
 * `X-Amz-Security-Token`, plus Notion `upload_headers.authorization` paired
 * with `upload_url` only when `preserveNotionUploadGrant` is explicitly enabled
 * for a trusted Notion file-upload tool result) inside serialized JSON text
 * before running text redactors, then restore them.
 */
export function protectStructuredTransferCapabilitiesInText(
  text: string,
  containsSecretToken: (value: string) => boolean,
  options?: { preserveNotionUploadGrant?: boolean },
): { text: string; restore: (redacted: string) => string } {
  const preserveNotionUploadGrant = options?.preserveNotionUploadGrant === true;
  if (
    text.includes(JSON_KEPT_START) ||
    text.includes(JSON_KEPT_END) ||
    (!(preserveNotionUploadGrant && text.includes("upload_headers")) && !/x-amz-signature/i.test(text))
  ) {
    return { text, restore: (redacted) => redacted };
  }

  const spans: Array<{ start: number; end: number }> = [];
  const budget = { remaining: Math.max(MAX_JSON_SCAN_BUDGET, text.length * 4) };
  let searchFrom = 0;
  while (searchFrom < text.length && budget.remaining > 0) {
    const nextObject = text.indexOf("{", searchFrom);
    if (nextObject < 0) break;
    const parsed = parseJsonNodeAt(text, nextObject, budget);
    if (parsed) {
      collectPreservedJsonPropertySpans(
        parsed.node,
        containsSecretToken,
        spans,
        preserveNotionUploadGrant,
      );
      searchFrom = parsed.endIndex;
    } else {
      searchFrom = nextObject + 1;
    }
  }

  if (spans.length === 0) {
    return { text, restore: (redacted) => redacted };
  }

  spans.sort((left, right) => left.start - right.start);
  const kept: string[] = [];
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    parts.push(text.slice(cursor, span.start));
    parts.push(`${JSON_KEPT_START}${kept.push(text.slice(span.start, span.end)) - 1}${JSON_KEPT_END}`);
    cursor = span.end;
  }
  parts.push(text.slice(cursor));

  return {
    text: parts.join(""),
    restore: (redacted) =>
      kept.length === 0
        ? redacted
        : redacted.replace(
            JSON_KEPT_PLACEHOLDER_RE,
            (match, index: string) => kept[Number(index)] ?? match,
          ),
  };
}

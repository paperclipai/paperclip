import { createGovernedRestTransport } from "../rest-transport.js";
import { HttpError } from "../../../errors.js";

function httpError(status: number, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, details);
}
import {
  MAILBOXLAYER_DEFAULT_URL,
  MAILBOXLAYER_METHOD,
  MAILBOXLAYER_TOOLS,
  isCurrentMailboxlayerCatalogEntry,
  mailboxlayerOperationByName,
  mailboxlayerRisk,
} from "./catalog.js";

export {
  MAILBOXLAYER_DEFAULT_URL,
  MAILBOXLAYER_METHOD,
  MAILBOXLAYER_TOOLS,
  isCurrentMailboxlayerCatalogEntry,
  mailboxlayerRisk,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_RETRIES_429 = 2;
const DEFAULT_RETRY_DELAY_MS = 1_100;
const MAX_RETRY_DELAY_MS = 5_000;

export function isMailboxlayerConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config ?? {};
  if (config.sourceTemplateKey !== "mailboxlayer") return false;
  if (config.connectionMethodKey !== MAILBOXLAYER_METHOD) return false;
  const url = typeof config.url === "string" ? config.url.trim() : "";
  return url === MAILBOXLAYER_DEFAULT_URL || url === `${MAILBOXLAYER_DEFAULT_URL}/`;
}

function redactKeyInString(text: string, accessKey: string): string {
  if (!accessKey) return text;
  let result = text.split(accessKey).join("[REDACTED]");
  const encoded = encodeURIComponent(accessKey);
  if (encoded && encoded !== accessKey) {
    result = result.split(encoded).join("[REDACTED]");
  }
  return result;
}

function redactKeyInValue(value: unknown, accessKey: string): unknown {
  if (typeof value === "string") return redactKeyInString(value, accessKey);
  if (Array.isArray(value)) return value.map((item) => redactKeyInValue(item, accessKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = redactKeyInString(k, accessKey);
      Object.defineProperty(out, safeKey, {
        value: redactKeyInValue(v, accessKey),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return null;
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw httpError(504, "Mailboxlayer request cancelled.", { code: "mailboxlayer_deadline_exceeded" });
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(httpError(504, "Mailboxlayer request cancelled.", { code: "mailboxlayer_deadline_exceeded" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function mapApiLayerError(
  body: Record<string, unknown>,
  accessKey: string,
  sanitize: (value: unknown) => unknown,
): never {
  const errObj = asPlainObject(body.error);
  const code = typeof errObj?.code === "number" ? errObj.code : null;
  const type = typeof errObj?.type === "string" ? errObj.type : "api_error";
  const rawInfo = typeof errObj?.info === "string" && errObj.info.trim().length > 0
    ? errObj.info.trim()
    : `Mailboxlayer API error (${type}).`;
  const info = String(sanitize(redactKeyInString(rawInfo, accessKey)));

  if (code === 101 || code === 102) {
    throw httpError(401, info, { code: "mailboxlayer_auth_failed", providerCode: code, providerType: type });
  }
  if (code === 103 || code === 105 || code === 301) {
    throw httpError(403, info, { code: "mailboxlayer_plan_restricted", providerCode: code, providerType: type });
  }
  if (code === 104 || code === 106) {
    throw httpError(429, info, { code: "mailboxlayer_rate_limited", providerCode: code, providerType: type });
  }
  if (code === 210 || code === 310) {
    throw httpError(422, info, { code: "mailboxlayer_invalid_arguments", providerCode: code, providerType: type });
  }
  throw httpError(502, info, { code: "mailboxlayer_upstream_error", providerCode: code, providerType: type });
}

interface NormalizedEmailVerification {
  email: string;
  normalizedEmail: string | null;
  user: string | null;
  domain: string | null;
  didYouMean: string | null;
  formatValid: boolean;
  mxFound: boolean | null;
  smtpCheck: boolean | null;
  catchAll: boolean | null;
  role: boolean | null;
  disposable: boolean | null;
  free: boolean | null;
  score: number | null;
  status: string | null;
  subStatus: string | null;
  reason: string | null;
  confidence: number | null;
  mxProvider: string | null;
  billable: boolean | null;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function nullableBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeCheckPayload(
  raw: unknown,
  accessKey: string,
  sanitize: (value: unknown) => unknown,
): NormalizedEmailVerification {
  const obj = asPlainObject(raw);
  if (!obj) {
    throw httpError(502, "Mailboxlayer returned an unexpected non-object response.", {
      code: "mailboxlayer_invalid_response",
    });
  }
  if (obj.success === false) {
    mapApiLayerError(obj, accessKey, sanitize);
  }
  if (typeof obj.email !== "string" || obj.email.trim().length === 0 || typeof obj.format_valid !== "boolean") {
    throw httpError(502, "Mailboxlayer returned an incomplete email verification response.", {
      code: "mailboxlayer_invalid_response",
    });
  }
  const clean = sanitize(redactKeyInValue(obj, accessKey)) as Record<string, unknown>;
  return {
    email: String(clean.email),
    normalizedEmail: nullableString(clean.normalized_email),
    user: nullableString(clean.user),
    domain: nullableString(clean.domain),
    didYouMean: nullableString(clean.did_you_mean),
    formatValid: Boolean(clean.format_valid),
    mxFound: nullableBoolean(clean.mx_found),
    smtpCheck: nullableBoolean(clean.smtp_check),
    catchAll: nullableBoolean(clean.catch_all),
    role: nullableBoolean(clean.role),
    disposable: nullableBoolean(clean.disposable),
    free: nullableBoolean(clean.free),
    score: nullableNumber(clean.score),
    status: nullableString(clean.status),
    subStatus: nullableString(clean.sub_status),
    reason: nullableString(clean.reason),
    confidence: nullableNumber(clean.confidence),
    mxProvider: nullableString(clean.mx_provider),
    billable: nullableBoolean(clean.billable),
  };
}

export function mailboxlayerClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  let accessKey = "";

  const wireRequest = async (url: string, init: RequestInit): Promise<Response> => {
    const cleanedHeaders = new Headers(init.headers);
    const auth = cleanedHeaders.get("authorization") ?? "";
    const extracted = auth.trim().replace(/^Bearer\s+/i, "").trim();
    if (extracted) accessKey = extracted;
    cleanedHeaders.delete("authorization");

    const parsedUrl = new URL(url);
    parsedUrl.searchParams.set("access_key", accessKey);
    const targetUrl = parsedUrl.toString();

    for (let attempt = 0; ; attempt += 1) {
      const response = await request(targetUrl, { ...init, headers: cleanedHeaders });
      if (response.status !== 429 || attempt >= MAX_RETRIES_429) {
        return response;
      }
      await response.body?.cancel().catch(() => {});
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      const delayMs = retryAfterMs !== null ? retryAfterMs : DEFAULT_RETRY_DELAY_MS * (attempt + 1);
      if (retryAfterMs === null && delayMs > MAX_RETRY_DELAY_MS) {
        return response;
      }
      if (deadlineAt !== undefined && Date.now() + delayMs >= deadlineAt) {
        return response;
      }
      await sleepWithAbort(delayMs, signal);
    }
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: MAILBOXLAYER_DEFAULT_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "mailboxlayer_missing_credentials",
        message: "Missing Mailboxlayer API access key.",
      },
      invalidEndpoint: {
        code: "mailboxlayer_invalid_endpoint",
        message: "Mailboxlayer request URL escapes the configured API base URL.",
      },
      deadlineExceeded: {
        code: "mailboxlayer_deadline_exceeded",
        message: "Mailboxlayer request exceeded the configured deadline.",
      },
      inputLimit: {
        code: "mailboxlayer_input_too_large",
        message: "Mailboxlayer request payload exceeds the size limit.",
      },
      outputLimit: {
        code: "mailboxlayer_response_too_large",
        message: "Mailboxlayer response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "mailboxlayer_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Mailboxlayer write request failed before a response was received; outcome is unknown."
            : "Mailboxlayer read request failed before a response was received.",
        serverErrorMessage: "Mailboxlayer returned a server error.",
        interruptedMessage: "Mailboxlayer response stream was interrupted.",
        unparseableWriteMessage: "Mailboxlayer write response could not be parsed.",
      },
      invalidResponse: {
        code: "mailboxlayer_invalid_response",
        message: "Mailboxlayer returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 401) {
          return new HttpError(401, "Mailboxlayer authentication failed.", { code: "mailboxlayer_auth_failed" });
        }
        if (status === 403) {
          return new HttpError(403, "Mailboxlayer request forbidden by plan or permissions.", {
            code: "mailboxlayer_plan_restricted",
          });
        }
        if (status === 429) {
          return new HttpError(429, "Mailboxlayer rate limit exceeded.", { code: "mailboxlayer_rate_limited" });
        }
        return new HttpError(status >= 500 ? 502 : status, `Mailboxlayer request failed with HTTP ${status}.`, {
          code: "mailboxlayer_upstream_error",
          upstreamStatus: status,
        });
      },
    },
  });

  async function checkEmail(email: string, options: { smtp: boolean; catchAll: boolean }): Promise<NormalizedEmailVerification> {
    const query: Record<string, unknown> = {
      email,
      smtp: options.smtp ? "1" : "0",
      ...(options.catchAll ? { catch_all: "1" } : {}),
    };
    try {
      const response = await transport.send({ path: "/check", method: "GET", query });
      return normalizeCheckPayload(response.body, accessKey, transport.sanitize);
    } catch (err) {
      if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
        (err as { message: string }).message = String(transport.sanitize(redactKeyInString(err.message, accessKey)));
      }
      throw err;
    }
  }

  return {
    async probe() {
      const result = await checkEmail("probe@example.com", { smtp: false, catchAll: false });
      return {
        ok: true,
        formatValid: result.formatValid,
        status: result.status,
      };
    },

    async invoke(name: string, parameters: unknown) {
      const operation = mailboxlayerOperationByName.get(name);
      if (!operation) {
        throw httpError(404, `Unknown Mailboxlayer tool: ${name}`, { code: "tool_not_found" });
      }
      const parsed = operation.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw httpError(422, parsed.error.issues.map((issue) => issue.message).join("; "), {
          code: "mailboxlayer_invalid_arguments",
        });
      }

      if (name === "mailboxlayer_verify_email") {
        const input = parsed.data as { email: string; smtp?: boolean; catchAll?: boolean };
        return checkEmail(input.email, {
          smtp: input.smtp ?? true,
          catchAll: input.catchAll ?? false,
        });
      }

      if (name === "mailboxlayer_check_syntax_and_mx") {
        const input = parsed.data as { email: string };
        return checkEmail(input.email, { smtp: false, catchAll: false });
      }

      if (name === "mailboxlayer_verify_emails_batch") {
        const input = parsed.data as { emails: string[]; smtp?: boolean; catchAll?: boolean };
        const seen = new Set<string>();
        const uniqueEmails: string[] = [];
        for (const email of input.emails) {
          const key = email.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            uniqueEmails.push(email);
          }
        }
        const results: NormalizedEmailVerification[] = [];
        for (const email of uniqueEmails) {
          if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
            throw httpError(504, "Mailboxlayer batch verification deadline exceeded.", {
              code: "mailboxlayer_deadline_exceeded",
            });
          }
          results.push(
            await checkEmail(email, {
              smtp: input.smtp ?? true,
              catchAll: input.catchAll ?? false,
            }),
          );
        }
        return {
          total: results.length,
          validFormatCount: results.filter((r) => r.formatValid).length,
          mxFoundCount: results.filter((r) => r.mxFound === true).length,
          smtpPassedCount: results.filter((r) => r.smtpCheck === true).length,
          disposableCount: results.filter((r) => r.disposable === true).length,
          roleCount: results.filter((r) => r.role === true).length,
          freeCount: results.filter((r) => r.free === true).length,
          results,
        };
      }

      throw httpError(404, `Unknown Mailboxlayer tool: ${name}`, { code: "tool_not_found" });
    },
  };
}

import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  ABSTRACTAPI_API_URL,
  ABSTRACTAPI_METHOD,
  ABSTRACTAPI_TOOLS,
  abstractApiOperations,
  abstractApiRisk,
  isCurrentAbstractApiCatalogEntry,
} from "./catalog.js";

export {
  ABSTRACTAPI_API_URL,
  ABSTRACTAPI_METHOD,
  ABSTRACTAPI_TOOLS,
  abstractApiRisk,
  isCurrentAbstractApiCatalogEntry,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const PROBE_EMAIL = "probe@example.com";
const MAX_RATE_LIMIT_RETRIES = 2;
const DEFAULT_RATE_LIMIT_DELAY_MS = 1100;
const MAX_RATE_LIMIT_DELAY_MS = 5000;

const deliverabilityFields = [
  "status",
  "status_detail",
  "is_format_valid",
  "is_smtp_valid",
  "is_mx_valid",
] as const;

const senderFields = [
  "first_name",
  "last_name",
  "email_provider_name",
  "organization_name",
  "organization_type",
] as const;

const domainFields = [
  "domain",
  "domain_age",
  "is_live_site",
  "registrar",
  "registrar_url",
  "date_registered",
  "date_last_renewed",
  "date_expires",
  "is_risky_tld",
] as const;

const qualityFields = [
  "score",
  "quality_score",
  "is_free_email",
  "is_username_suspicious",
  "is_disposable",
  "is_disposable_email",
  "is_catchall",
  "is_catchall_email",
  "is_subaddress",
  "is_role",
  "is_role_email",
  "is_dmarc_enforced",
  "is_spf_strict",
  "minimum_age",
] as const;

const riskFields = [
  "address_risk_status",
  "domain_risk_status",
] as const;

const breachFields = [
  "total_breaches",
  "date_first_breached",
  "date_last_breached",
] as const;

const breachedDomainFields = [
  "domain",
  "date_breached",
] as const;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pick(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const input = isRecord(value) ? value : {};
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (input[field] !== undefined) out[field] = input[field];
  }
  return out;
}

function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function extractApiKey(headers: Record<string, string>): string {
  const auth = readHeader(headers, "authorization")?.trim() ?? "";
  const raw = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : auth;
  if (!raw || /\s/.test(raw) || /[\r\n\0]/.test(raw)) {
    throw failure(401, "abstractapi_auth_missing", "Abstract API key is missing or malformed.");
  }
  return raw;
}

function redactKey(value: unknown, apiKey: string): unknown {
  const encoded = encodeURIComponent(apiKey);
  const scrub = (text: string): string => {
    let out = text.split(apiKey).join("[REDACTED]");
    if (encoded !== apiKey) out = out.split(encoded).join("[REDACTED]");
    return out;
  };
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map(item => redactKey(item, apiKey));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactKey(v, apiKey);
    }
    return out;
  }
  return value;
}

function normalizeDeliverability(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    throw failure(502, "abstractapi_invalid_response", "Abstract API returned a malformed email_deliverability object.");
  }
  const out = pick(value, deliverabilityFields);
  if (value.mx_records !== undefined && value.mx_records !== null) {
    if (!Array.isArray(value.mx_records) || value.mx_records.some(item => typeof item !== "string")) {
      throw failure(502, "abstractapi_invalid_response", "Abstract API returned malformed mx_records.");
    }
    out.mx_records = value.mx_records;
  }
  return out;
}

function normalizeBreaches(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    throw failure(502, "abstractapi_invalid_response", "Abstract API returned a malformed email_breaches object.");
  }
  const out = pick(value, breachFields);
  if (value.breached_domains !== undefined && value.breached_domains !== null) {
    if (!Array.isArray(value.breached_domains) || value.breached_domains.some(item => !isRecord(item))) {
      throw failure(502, "abstractapi_invalid_response", "Abstract API returned malformed breached_domains.");
    }
    out.breached_domains = value.breached_domains.map(item => pick(item, breachedDomainFields));
  }
  return out;
}

function normalizeSection(
  value: unknown,
  fields: readonly string[],
  label: string,
): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    throw failure(502, "abstractapi_invalid_response", `Abstract API returned a malformed ${label} object.`);
  }
  return pick(value, fields);
}

function parseEmailReputation(body: unknown): Record<string, unknown> {
  if (!isRecord(body) || typeof body.email_address !== "string" || body.email_address.trim().length === 0) {
    throw failure(502, "abstractapi_invalid_response", "Abstract API did not return a valid email reputation payload.");
  }
  return body;
}

export function isAbstractApiConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const rawUrl = typeof connection.config?.url === "string"
    ? connection.config.url.trim()
    : typeof connection.config?.serverUrl === "string"
      ? connection.config.serverUrl.trim()
      : "";
  return (
    connection.config?.sourceTemplateKey === "abstractapi" ||
    rawUrl === ABSTRACTAPI_API_URL ||
    rawUrl === `${ABSTRACTAPI_API_URL}/`
  );
}

function parseRetryDelayMs(response: Response, attempt: number): number | null {
  const raw = response.headers.get("retry-after")?.trim();
  if (raw) {
    if (/^\d+$/.test(raw)) {
      return Number(raw) * 1000;
    }
    const parsedDateMs = Date.parse(raw);
    if (!Number.isNaN(parsedDateMs)) {
      return Math.max(0, parsedDateMs - Date.now());
    }
    return null;
  }
  return DEFAULT_RATE_LIMIT_DELAY_MS * (attempt + 1);
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function abstractApiClient(
  headers: Record<string, string>,
  request: GovernedRestRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractApiKey(headers);
  const sanitizeOutput = <T>(value: T): T => transport.sanitize(redactKey(value, apiKey)) as T;

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const target = new URL(url);
    target.searchParams.set("api_key", apiKey);
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.delete("authorization");
    const finalUrl = target.toString();
    const finalInit = { ...init, headers: outgoingHeaders };

    let response = await request(finalUrl, finalInit);
    for (let attempt = 0; attempt < MAX_RATE_LIMIT_RETRIES && response.status === 429; attempt++) {
      const delayMs = parseRetryDelayMs(response, attempt);
      if (delayMs === null || delayMs > MAX_RATE_LIMIT_DELAY_MS || Date.now() + delayMs >= deadlineAt) break;
      await response.body?.cancel().catch(() => {});
      await waitWithSignal(delayMs, init.signal ?? signal);
      response = await request(finalUrl, finalInit);
    }
    return response;
  };

  const transport = createGovernedRestTransport({
    baseUrl: ABSTRACTAPI_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "abstractapi_auth_missing",
        message: "Reconnect Abstract API to restore its Email Reputation API key.",
      },
      invalidEndpoint: {
        code: "abstractapi_invalid_endpoint",
        message: "Unexpected Abstract API endpoint.",
      },
      deadlineExceeded: {
        code: "abstractapi_deadline_exceeded",
        message: "The Abstract API request timed out.",
      },
      inputLimit: {
        code: "abstractapi_input_limit",
        message: "The Abstract API request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "abstractapi_output_limit",
        message: "Abstract API returned a response larger than 4 MiB.",
      },
      outcomeUnknown: {
        code: "abstractapi_outcome_unknown",
        transportMessage: () => "Abstract API did not return a result.",
        serverErrorMessage: "Abstract API reported an unexpected server error.",
        interruptedMessage: "Abstract API's response was interrupted.",
        unparseableWriteMessage: "Abstract API returned an unreadable response.",
      },
      invalidResponse: {
        code: "abstractapi_invalid_response",
        message: "Abstract API returned an invalid response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(
            401,
            "abstractapi_request_failed",
            "Abstract API rejected this API key. Check your Email Reputation API key in the Abstract API dashboard.",
          );
        }
        if (status === 402) {
          return failure(
            402,
            "abstractapi_request_failed",
            "Abstract API account quota or plan limit reached.",
          );
        }
        if (status === 400 || status === 422) {
          return failure(
            422,
            "abstractapi_request_failed",
            "Abstract API rejected the request parameters.",
          );
        }
        if (status === 429) {
          return failure(429, "abstractapi_request_failed", "Abstract API rate-limited this request. Retry shortly.");
        }
        return failure(
          status >= 500 ? 502 : status,
          "abstractapi_request_failed",
          `Abstract API returned HTTP ${status}.`,
        );
      },
    },
  });

  async function lookupEmail(email: string, fields?: readonly string[]): Promise<Record<string, unknown>> {
    const query: Record<string, unknown> = { email };
    if (fields && fields.length > 0) {
      query.fields = fields.join(",");
    }
    const response = await transport.send({ path: "/", method: "GET", query });
    return parseEmailReputation(response.body);
  }

  const probe = async () => {
    const raw = await lookupEmail(PROBE_EMAIL, ["email_deliverability"]);
    const deliverability = normalizeDeliverability(raw.email_deliverability);
    return sanitizeOutput({
      ok: true,
      email_address: raw.email_address,
      deliverability_status: deliverability?.status ?? null,
    });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = abstractApiOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "abstractapi_unknown_tool", `Unknown Abstract API tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "abstractapi_invalid_arguments",
        parsed.error.issues[0]?.message ?? "Invalid Abstract API arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;
    const email = String(args.email);

    if (name === "abstractapi_email_report") {
      const requestedFields = Array.isArray(args.fields) ? (args.fields as string[]) : undefined;
      const raw = await lookupEmail(email, requestedFields);
      const out: Record<string, unknown> = {
        email_address: raw.email_address,
        suggested_correction: raw.suggested_correction ?? null,
      };
      const deliverability = normalizeDeliverability(raw.email_deliverability);
      if (deliverability) out.email_deliverability = deliverability;
      const sender = normalizeSection(raw.email_sender, senderFields, "email_sender");
      if (sender) out.email_sender = sender;
      const domain = normalizeSection(raw.email_domain, domainFields, "email_domain");
      if (domain) out.email_domain = domain;
      const quality = normalizeSection(raw.email_quality, qualityFields, "email_quality");
      if (quality) out.email_quality = quality;
      const risk = normalizeSection(raw.email_risk, riskFields, "email_risk");
      if (risk) out.email_risk = risk;
      const breaches = normalizeBreaches(raw.email_breaches);
      if (breaches) out.email_breaches = breaches;
      return sanitizeOutput(out);
    }

    if (name === "abstractapi_deliverability") {
      const raw = await lookupEmail(email, ["email_deliverability", "email_quality"]);
      return sanitizeOutput({
        email_address: raw.email_address,
        suggested_correction: raw.suggested_correction ?? null,
        email_deliverability: normalizeDeliverability(raw.email_deliverability) ?? null,
        email_quality: normalizeSection(raw.email_quality, qualityFields, "email_quality") ?? null,
      });
    }

    if (name === "abstractapi_email_domain") {
      const raw = await lookupEmail(email, ["email_domain"]);
      return sanitizeOutput({
        email_address: raw.email_address,
        email_domain: normalizeSection(raw.email_domain, domainFields, "email_domain") ?? null,
      });
    }

    if (name === "abstractapi_email_risk") {
      const raw = await lookupEmail(email, ["email_risk", "email_breaches", "email_quality"]);
      return sanitizeOutput({
        email_address: raw.email_address,
        email_risk: normalizeSection(raw.email_risk, riskFields, "email_risk") ?? null,
        email_breaches: normalizeBreaches(raw.email_breaches) ?? null,
        email_quality: normalizeSection(raw.email_quality, qualityFields, "email_quality") ?? null,
      });
    }

    if (name === "abstractapi_email_sender") {
      const raw = await lookupEmail(email, ["email_sender"]);
      return sanitizeOutput({
        email_address: raw.email_address,
        email_sender: normalizeSection(raw.email_sender, senderFields, "email_sender") ?? null,
      });
    }

    throw failure(404, "abstractapi_unknown_tool", `Unknown Abstract API tool: ${name}`);
  }

  return { probe, invoke };
}

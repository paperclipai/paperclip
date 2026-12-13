import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  isCurrentZeroBounceCatalogEntry,
  isZeroBounceConnection,
  ZEROBOUNCE_API_URL,
  ZEROBOUNCE_TOOLS,
  zerobounceOperations,
  zerobounceRisk,
} from "./catalog.js";

export {
  isCurrentZeroBounceCatalogEntry,
  isZeroBounceConnection,
  ZEROBOUNCE_API_URL,
  ZEROBOUNCE_TOOLS,
  zerobounceRisk,
};

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;
type ZeroBounceError = Error & { status: number; code: string };

const operationsByName = new Map(zerobounceOperations.map((op) => [op.name, op]));

function failure(status: number, code: string, message: string): ZeroBounceError {
  const error = new Error(message) as ZeroBounceError;
  error.status = status;
  error.code = code;
  return error;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function expectObject(body: unknown, label: string): Record<string, unknown> {
  const rec = asRecord(body);
  if (!rec) {
    throw failure(502, "zerobounce_invalid_response", `ZeroBounce returned a malformed ${label} response.`);
  }
  return rec;
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "authorization") {
      const trimmed = value.trim();
      const token = /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "").trim() : trimmed;
      if (token) return token;
    }
    if (lower === "api_key" || lower === "x-api-key") {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return "";
}

function assertNoZeroBounceError(rec: Record<string, unknown>, sanitize: <T>(value: T) => T): void {
  const errorText = typeof rec.error === "string" ? rec.error.trim() : "";
  if (!errorText) return;
  const clean = sanitize(errorText);
  const lower = clean.toLowerCase();
  if (lower.includes("invalid api key") || lower.includes("missing api key") || lower.includes("unauthorized")) {
    throw failure(401, "zerobounce_auth_failed", `ZeroBounce authentication failed: ${clean}`);
  }
  if (lower.includes("credit") || lower.includes("insufficient")) {
    throw failure(402, "zerobounce_insufficient_credits", `ZeroBounce credit error: ${clean}`);
  }
  if (lower.includes("rate limit") || lower.includes("too many requests")) {
    throw failure(429, "zerobounce_rate_limited", `ZeroBounce rate limit exceeded: ${clean}`);
  }
  throw failure(400, "zerobounce_api_error", `ZeroBounce API error: ${clean}`);
}

function parseOperationArgs(name: string, parameters: unknown): Record<string, unknown> {
  const operation = operationsByName.get(name);
  if (!operation) {
    throw failure(404, "zerobounce_tool_not_found", "ZeroBounce action not found.");
  }
  const parsed = operation.schema.safeParse(parameters ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw failure(400, "zerobounce_invalid_input", `Invalid ZeroBounce input: ${path}${issue?.message ?? "validation failed"}`);
  }
  return parsed.data as Record<string, unknown>;
}

export function zerobounceClient(
  headers: Record<string, string>,
  request: RequestFn = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);
  if (!apiKey) {
    throw failure(401, "zerobounce_missing_credentials", "ZeroBounce API key is missing.");
  }

  const queryAuthRequest: RequestFn = async (url, init) => {
    const parsed = new URL(url);
    parsed.searchParams.set("api_key", apiKey);
    const nextHeaders = new Headers(init.headers);
    nextHeaders.delete("authorization");
    nextHeaders.delete("Authorization");
    nextHeaders.set("Accept", "application/json");
    return request(parsed.toString(), { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: queryAuthRequest,
    baseUrl: ZEROBOUNCE_API_URL,
    maxBytes: 4 * 1024 * 1024,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "zerobounce_missing_credentials",
        message: "ZeroBounce API key is missing.",
      },
      invalidEndpoint: {
        code: "zerobounce_invalid_endpoint",
        message: "ZeroBounce endpoint URL is not allowed.",
      },
      deadlineExceeded: {
        code: "zerobounce_timeout",
        message: "ZeroBounce request timed out.",
      },
      inputLimit: {
        code: "zerobounce_input_too_large",
        message: "ZeroBounce request payload exceeded size limit.",
      },
      outputLimit: {
        code: "zerobounce_response_too_large",
        message: "ZeroBounce response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "zerobounce_outcome_unknown",
        transportMessage: () => "ZeroBounce request failed due to a network error.",
        serverErrorMessage: "ZeroBounce returned an upstream server error.",
        interruptedMessage: "ZeroBounce response stream was interrupted.",
        unparseableWriteMessage: "ZeroBounce returned an unparseable response.",
      },
      invalidResponse: {
        code: "zerobounce_invalid_response",
        message: "ZeroBounce returned an invalid JSON response.",
      },
      httpError: (status: number) => {
        if (status === 401 || status === 403) {
          return new HttpError(status, "ZeroBounce authentication failed.", { code: "zerobounce_auth_failed" });
        }
        if (status === 429) {
          return new HttpError(429, "ZeroBounce rate limit exceeded.", { code: "zerobounce_rate_limited" });
        }
        return new HttpError(status, `ZeroBounce API request failed with HTTP ${status}.`, { code: "zerobounce_http_error" });
      },
    },
  });

  const sanitize = <T>(value: T): T => transport.sanitize(value) as T;

  async function probe() {
    const res = await transport.send({ path: "/getcredits", method: "GET" });
    const rec = expectObject(res.body, "credits");
    assertNoZeroBounceError(rec, sanitize);
    const rawCredits = rec.Credits;
    if (rawCredits === undefined || rawCredits === null || String(rawCredits).trim() === "-1") {
      throw failure(401, "zerobounce_auth_failed", "ZeroBounce API key was rejected (invalid credentials).");
    }
    return sanitize({
      status: "ok",
      credits: String(rawCredits),
    });
  }

  async function invoke(name: string, parameters: unknown) {
    const args = parseOperationArgs(name, parameters);

    switch (name) {
      case "zerobounce_get_credits": {
        const res = await transport.send({ path: "/getcredits", method: "GET" });
        const rec = expectObject(res.body, "credits");
        assertNoZeroBounceError(rec, sanitize);
        if (rec.Credits === undefined || rec.Credits === null || String(rec.Credits).trim() === "-1") {
          throw failure(401, "zerobounce_auth_failed", "ZeroBounce API key was rejected (invalid credentials).");
        }
        return sanitize({
          credits: String(rec.Credits),
        });
      }
      case "zerobounce_get_api_usage": {
        const startDate = String(args.startDate);
        const endDate = String(args.endDate);
        if (startDate > endDate) {
          throw failure(400, "zerobounce_invalid_input", "Invalid ZeroBounce input: startDate must be on or before endDate");
        }
        const res = await transport.send({
          path: "/getapiusage",
          method: "GET",
          query: {
            start_date: startDate,
            end_date: endDate,
          },
        });
        const rec = expectObject(res.body, "API usage");
        assertNoZeroBounceError(rec, sanitize);
        return sanitize(rec);
      }
      case "zerobounce_validate_email": {
        const query: Record<string, string> = {
          email: String(args.email),
          ip_address: typeof args.ipAddress === "string" ? args.ipAddress : "",
        };
        if (typeof args.timeout === "number") query.timeout = String(args.timeout);
        const res = await transport.send({
          path: "/validate",
          method: "GET",
          query,
        });
        const rec = expectObject(res.body, "email validation");
        assertNoZeroBounceError(rec, sanitize);
        return sanitize(rec);
      }
      case "zerobounce_guess_email_format": {
        const query: Record<string, string> = {
          domain: String(args.domain),
        };
        if (typeof args.firstName === "string") query.first_name = args.firstName;
        if (typeof args.middleName === "string") query.middle_name = args.middleName;
        if (typeof args.lastName === "string") query.last_name = args.lastName;
        const res = await transport.send({
          path: "/guessformat",
          method: "GET",
          query,
        });
        const rec = expectObject(res.body, "email format");
        assertNoZeroBounceError(rec, sanitize);
        return sanitize(rec);
      }
      case "zerobounce_get_email_activity": {
        const res = await transport.send({
          path: "/activity",
          method: "GET",
          query: { email: String(args.email) },
        });
        const rec = expectObject(res.body, "email activity");
        assertNoZeroBounceError(rec, sanitize);
        return sanitize(rec);
      }
      case "zerobounce_score_email": {
        const res = await transport.send({
          path: "/scoring",
          method: "GET",
          query: { email: String(args.email) },
        });
        const rec = expectObject(res.body, "email score");
        assertNoZeroBounceError(rec, sanitize);
        return sanitize(rec);
      }
      default:
        throw failure(404, "zerobounce_tool_not_found", "ZeroBounce action not found.");
    }
  }

  return { probe, invoke };
}

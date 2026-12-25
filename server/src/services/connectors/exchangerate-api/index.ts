import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization } from "../rest-transport.js";
import {
  EXCHANGERATE_API_URL,
  EXCHANGERATE_TOOLS,
  exchangerateOperations,
  exchangerateRisk,
  isCurrentExchangerateCatalogEntry,
  isExchangerateConnection,
} from "./catalog.js";

export {
  EXCHANGERATE_API_URL,
  EXCHANGERATE_METHOD,
  EXCHANGERATE_TOOLS,
  exchangerateOperations,
  exchangerateRisk,
  isCurrentExchangerateCatalogEntry,
  isExchangerateConnection,
} from "./catalog.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function failure(status: number, code: string, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, { code, ...details });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function redactKey(text: string, apiKey: string): string {
  if (!apiKey) return text;
  let out = text.split(apiKey).join("[REDACTED]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  return out;
}

function redactValue(value: unknown, apiKey: string): unknown {
  if (typeof value === "string") return redactKey(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, apiKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redactKey(k, apiKey)] = redactValue(v, apiKey);
    }
    return out;
  }
  return value;
}

function mapApiErrorType(errorType: string): HttpError {
  if (errorType === "invalid-key" || errorType === "inactive-account") {
    return failure(401, "exchangerate_unauthorized", `ExchangeRate-API rejected the API key (${errorType}).`);
  }
  if (errorType === "quota-reached") {
    return failure(429, "exchangerate_rate_limited", "ExchangeRate-API monthly quota reached.");
  }
  if (errorType === "unsupported-code" || errorType === "malformed-request") {
    return failure(422, "exchangerate_arguments_invalid", `ExchangeRate-API rejected the request (${errorType}).`);
  }
  return failure(502, "exchangerate_request_failed", `ExchangeRate-API returned error: ${errorType}.`);
}

export function exchangerateClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "exchangerate_credential_missing",
    message: "ExchangeRate-API key is missing or invalid.",
  });

  const transport = createGovernedRestTransport({
    baseUrl: EXCHANGERATE_API_URL,
    headers: { Authorization: `Bearer ${token}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "exchangerate_credential_missing",
        message: "ExchangeRate-API key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "exchangerate_invalid_endpoint",
        message: "ExchangeRate-API request URL is outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "exchangerate_deadline_exceeded",
        message: "ExchangeRate-API request timed out before completing.",
      },
      inputLimit: {
        code: "exchangerate_input_limit",
        message: "ExchangeRate-API request exceeds the maximum allowed size.",
      },
      outputLimit: {
        code: "exchangerate_output_limit",
        message: "ExchangeRate-API response exceeds the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "exchangerate_request_failed",
        transportMessage: () => "ExchangeRate-API request failed due to a network error.",
        serverErrorMessage: "ExchangeRate-API returned a server error.",
        interruptedMessage: "ExchangeRate-API response was interrupted.",
        unparseableWriteMessage: "ExchangeRate-API returned an invalid response.",
      },
      invalidResponse: {
        code: "exchangerate_invalid_response",
        message: "ExchangeRate-API returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 401) return failure(401, "exchangerate_unauthorized", "ExchangeRate-API rejected the API key.");
        if (status === 403) return failure(403, "exchangerate_forbidden", "ExchangeRate-API denied access.");
        if (status === 404) return failure(404, "exchangerate_not_found", "ExchangeRate-API resource not found.");
        if (status === 400 || status === 422) return failure(422, "exchangerate_arguments_invalid", "ExchangeRate-API rejected the request.");
        if (status === 429) return failure(429, "exchangerate_rate_limited", "ExchangeRate-API rate limit or quota exceeded.");
        return failure(502, "exchangerate_request_failed", `ExchangeRate-API request failed (${status}).`);
      },
    },
  });

  async function getJson(path: string): Promise<Record<string, unknown>> {
    try {
      const response = await transport.send({ path, method: "GET" });
      const data = record(response.body);
      if (!data) {
        throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API returned a non-object payload.");
      }
      if (data.result === "error") {
        const errorType = typeof data["error-type"] === "string" ? data["error-type"] : "unknown-error";
        throw mapApiErrorType(errorType);
      }
      if (data.result !== "success") {
        throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API returned an unexpected result status.");
      }
      return record(transport.sanitize(redactValue(data, token))) ?? data;
    } catch (error) {
      if (error instanceof HttpError) {
        const details = record(error.details) ?? {};
        const code = typeof details.code === "string" ? details.code : "exchangerate_request_failed";
        const safeMessage = String(transport.sanitize(redactKey(error.message, token)));
        throw failure(error.status, code, safeMessage);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw failure(502, "exchangerate_request_failed", String(transport.sanitize(redactKey(rawMessage, token))));
    }
  }

  async function probe() {
    const data = await getJson("/v6/quota");
    if (typeof data.plan_quota !== "number" || typeof data.requests_remaining !== "number") {
      throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API quota probe returned an unexpected payload.");
    }
    return {
      ok: true,
      planQuota: data.plan_quota,
      requestsRemaining: data.requests_remaining,
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = exchangerateOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "exchangerate_tool_not_found", `Unknown ExchangeRate-API tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "exchangerate_arguments_invalid", "Invalid ExchangeRate-API action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "exchangerate_get_latest_rates": {
        const baseCode = (args.baseCode as string).toUpperCase();
        const data = await getJson(`/v6/latest/${encodeURIComponent(baseCode)}`);
        const rawRates = record(data.conversion_rates);
        if (!rawRates) {
          throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API returned an unexpected conversion_rates payload.");
        }
        const symbols = Array.isArray(args.symbols)
          ? (args.symbols as string[]).map((s) => s.toUpperCase())
          : null;
        const rates: Record<string, number> = {};
        for (const [code, value] of Object.entries(rawRates)) {
          if (typeof value !== "number" || !Number.isFinite(value)) {
            throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API returned a non-numeric conversion rate.");
          }
          if (!symbols || symbols.includes(code)) {
            rates[code] = value;
          }
        }
        return {
          baseCode: typeof data.base_code === "string" ? data.base_code : baseCode,
          lastUpdateUtc: typeof data.time_last_update_utc === "string" ? data.time_last_update_utc : null,
          nextUpdateUtc: typeof data.time_next_update_utc === "string" ? data.time_next_update_utc : null,
          rateCount: Object.keys(rates).length,
          rates,
        };
      }

      case "exchangerate_convert_pair": {
        const baseCode = (args.baseCode as string).toUpperCase();
        const targetCode = (args.targetCode as string).toUpperCase();
        const amount = typeof args.amount === "number" ? args.amount : undefined;
        const path = amount !== undefined
          ? `/v6/pair/${encodeURIComponent(baseCode)}/${encodeURIComponent(targetCode)}/${encodeURIComponent(String(amount))}`
          : `/v6/pair/${encodeURIComponent(baseCode)}/${encodeURIComponent(targetCode)}`;
        const data = await getJson(path);
        if (typeof data.conversion_rate !== "number" || !Number.isFinite(data.conversion_rate)) {
          throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API returned an unexpected pair conversion payload.");
        }
        if (amount !== undefined && (typeof data.conversion_result !== "number" || !Number.isFinite(data.conversion_result))) {
          throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API returned an incomplete pair conversion result.");
        }
        return {
          baseCode: typeof data.base_code === "string" ? data.base_code : baseCode,
          targetCode: typeof data.target_code === "string" ? data.target_code : targetCode,
          conversionRate: data.conversion_rate,
          ...(amount !== undefined ? { amount, conversionResult: data.conversion_result } : {}),
          lastUpdateUtc: typeof data.time_last_update_utc === "string" ? data.time_last_update_utc : null,
          nextUpdateUtc: typeof data.time_next_update_utc === "string" ? data.time_next_update_utc : null,
        };
      }

      case "exchangerate_list_supported_codes": {
        const data = await getJson("/v6/codes");
        if (!Array.isArray(data.supported_codes)) {
          throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API returned an unexpected supported_codes payload.");
        }
        const codes = data.supported_codes.map((entry) => {
          if (!Array.isArray(entry) || entry.length < 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
            throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API returned an invalid currency code entry.");
          }
          return { code: entry[0], name: entry[1] };
        });
        return { count: codes.length, codes };
      }

      case "exchangerate_get_quota": {
        const data = await getJson("/v6/quota");
        if (typeof data.plan_quota !== "number" || typeof data.requests_remaining !== "number") {
          throw failure(502, "exchangerate_invalid_response", "ExchangeRate-API returned an unexpected quota payload.");
        }
        return {
          planQuota: data.plan_quota,
          requestsRemaining: data.requests_remaining,
          refreshDayOfMonth: typeof data.refresh_day_of_month === "number" ? data.refresh_day_of_month : null,
        };
      }

      default:
        throw failure(404, "exchangerate_tool_not_found", `Unknown ExchangeRate-API tool: ${name}`);
    }
  }

  return { probe, invoke };
}

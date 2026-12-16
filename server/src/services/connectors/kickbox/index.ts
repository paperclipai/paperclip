import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization } from "../rest-transport.js";
import {
  KICKBOX_API_URL,
  KICKBOX_OPEN_API_URL,
  KICKBOX_TOOLS,
  isCurrentKickboxCatalogEntry,
  isKickboxConnection,
  kickboxOperations,
  kickboxRisk,
} from "./catalog.js";

export {
  KICKBOX_API_URL,
  KICKBOX_METHOD,
  KICKBOX_OPEN_API_URL,
  KICKBOX_TOOLS,
  isCurrentKickboxCatalogEntry,
  isKickboxConnection,
  kickboxOperations,
  kickboxRisk,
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
  const encoded = encodeURIComponent(apiKey);
  let out = text.split(apiKey).join("[REDACTED]");
  if (encoded !== apiKey) out = out.split(encoded).join("[REDACTED]");
  out = out.replace(/apikey=[^&\s]+/gi, "apikey=[REDACTED]");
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

export function kickboxClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "kickbox_credential_missing",
    message: "Kickbox API key is missing or invalid.",
  });

  const stripAuthRequest = (url: string, init: RequestInit): Promise<Response> => {
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("Authorization");
    return request(url, { ...init, headers: outHeaders });
  };

  const sharedErrors = {
    credentialMissing: {
      code: "kickbox_credential_missing",
      message: "Kickbox API key is missing or invalid.",
    },
    invalidEndpoint: {
      code: "kickbox_invalid_endpoint",
      message: "Kickbox request URL is outside the allowed API origin.",
    },
    deadlineExceeded: {
      code: "kickbox_deadline_exceeded",
      message: "Kickbox request timed out before completing.",
    },
    inputLimit: {
      code: "kickbox_input_limit",
      message: "Kickbox request exceeds the maximum allowed size.",
    },
    outputLimit: {
      code: "kickbox_output_limit",
      message: "Kickbox response exceeds the 4 MiB output limit.",
    },
    outcomeUnknown: {
      code: "kickbox_request_failed",
      transportMessage: () => "Kickbox request failed due to a network error.",
      serverErrorMessage: "Kickbox returned a server error.",
      interruptedMessage: "Kickbox response was interrupted.",
      unparseableWriteMessage: "Kickbox returned an invalid response.",
    },
    invalidResponse: {
      code: "kickbox_invalid_response",
      message: "Kickbox returned an invalid JSON response.",
    },
    httpError: (status: number) => {
      if (status === 401) return failure(401, "kickbox_unauthorized", "Kickbox rejected the API key.");
      if (status === 403) return failure(403, "kickbox_forbidden", "Kickbox denied access (insufficient balance or permissions).");
      if (status === 404) return failure(404, "kickbox_not_found", "Kickbox resource not found.");
      if (status === 400 || status === 422) return failure(422, "kickbox_arguments_invalid", "Kickbox rejected the request parameters.");
      if (status === 429) return failure(429, "kickbox_rate_limited", "Kickbox rate limit exceeded.");
      return failure(502, "kickbox_request_failed", `Kickbox request failed (${status}).`);
    },
  };

  const transport = createGovernedRestTransport({
    baseUrl: KICKBOX_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: stripAuthRequest,
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  const openTransport = createGovernedRestTransport({
    baseUrl: KICKBOX_OPEN_API_URL,
    headers: { Authorization: "Bearer kickbox-open" },
    maxBytes: MAX_RESPONSE_BYTES,
    request: stripAuthRequest,
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  async function getApiJson(path: string, query: Record<string, unknown> = {}): Promise<{
    data: Record<string, unknown>;
    balance: number | null;
  }> {
    try {
      const response = await transport.send({
        path,
        method: "GET",
        query: { ...query, apikey: apiKey },
      });
      const data = record(response.body);
      if (!data) {
        throw failure(502, "kickbox_invalid_response", "Kickbox returned a non-object payload.");
      }
      const balanceRaw = response.headers.get("x-kickbox-balance");
      const balanceParsed = balanceRaw !== null ? Number(balanceRaw) : NaN;
      const sanitized = record(transport.sanitize(redactValue(data, apiKey))) ?? data;
      return {
        data: sanitized,
        balance: Number.isFinite(balanceParsed) ? balanceParsed : null,
      };
    } catch (error) {
      if (error instanceof HttpError) {
        const details = record(error.details) ?? {};
        const code = typeof details.code === "string" ? details.code : "kickbox_request_failed";
        const safeMessage = String(transport.sanitize(redactKey(error.message, apiKey)));
        throw failure(error.status, code, safeMessage);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw failure(502, "kickbox_request_failed", String(transport.sanitize(redactKey(rawMessage, apiKey))));
    }
  }

  const probeTransport = createGovernedRestTransport({
    baseUrl: KICKBOX_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: async (url, init) => {
      const response = await stripAuthRequest(url, init);
      if (response.status === 400) {
        const clonedHeaders = new Headers(response.headers);
        clonedHeaders.set("x-kickbox-probe-status", "400");
        return new Response(response.body, { status: 200, headers: clonedHeaders });
      }
      return response;
    },
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  async function probe() {
    try {
      const response = await probeTransport.send({
        path: "/v2/verify",
        method: "GET",
        query: { apikey: apiKey },
      });
      const data = record(response.body);
      const isExpectedMissingEmail =
        response.headers.get("x-kickbox-probe-status") === "400" &&
        data?.success === false &&
        typeof data.message === "string" &&
        /email/i.test(data.message);
      if (!isExpectedMissingEmail) {
        throw failure(502, "kickbox_invalid_response", "Kickbox auth probe returned an unexpected payload.");
      }
      return { ok: true };
    } catch (error) {
      if (error instanceof HttpError) {
        const details = record(error.details) ?? {};
        const code = typeof details.code === "string" ? details.code : "kickbox_request_failed";
        const safeMessage = String(transport.sanitize(redactKey(error.message, apiKey)));
        throw failure(error.status, code, safeMessage);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw failure(502, "kickbox_request_failed", String(transport.sanitize(redactKey(rawMessage, apiKey))));
    }
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = kickboxOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "kickbox_tool_not_found", `Unknown Kickbox tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "kickbox_arguments_invalid", "Invalid Kickbox action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "kickbox_verify_email": {
        const query: Record<string, unknown> = { email: args.email };
        if (args.timeoutMs !== undefined) query.timeout = args.timeoutMs;
        const { data, balance } = await getApiJson("/v2/verify", query);
        if (data.success !== true || typeof data.result !== "string" || typeof data.email !== "string") {
          throw failure(502, "kickbox_invalid_response", "Kickbox returned an unexpected email verification payload.");
        }
        return {
          email: data.email,
          result: data.result,
          reason: typeof data.reason === "string" ? data.reason : null,
          role: typeof data.role === "boolean" ? data.role : null,
          free: typeof data.free === "boolean" ? data.free : null,
          disposable: typeof data.disposable === "boolean" ? data.disposable : null,
          acceptAll: typeof data.accept_all === "boolean" ? data.accept_all : null,
          didYouMean: typeof data.did_you_mean === "string" ? data.did_you_mean : null,
          sendex: typeof data.sendex === "number" ? data.sendex : null,
          user: typeof data.user === "string" ? data.user : null,
          domain: typeof data.domain === "string" ? data.domain : null,
          balance,
        };
      }

      case "kickbox_check_batch_status": {
        const batchId = args.batchId as number;
        const { data } = await getApiJson(`/v2/verify-batch/${batchId}`);
        if (data.success !== true || typeof data.status !== "string") {
          throw failure(502, "kickbox_invalid_response", "Kickbox returned an unexpected batch status payload.");
        }
        const stats = record(data.stats);
        return {
          id: typeof data.id === "number" ? data.id : batchId,
          name: typeof data.name === "string" ? data.name : null,
          status: data.status,
          createdAt: typeof data.created_at === "string" ? data.created_at : null,
          stats: stats
            ? {
              deliverable: typeof stats.deliverable === "number" ? stats.deliverable : null,
              undeliverable: typeof stats.undeliverable === "number" ? stats.undeliverable : null,
              risky: typeof stats.risky === "number" ? stats.risky : null,
              unknown: typeof stats.unknown === "number" ? stats.unknown : null,
              total: typeof stats.total === "number" ? stats.total : null,
            }
            : null,
        };
      }

      case "kickbox_check_disposable_domain": {
        const domain = args.domain as string;
        try {
          const response = await openTransport.send({
            path: `/v1/disposable/${encodeURIComponent(domain)}`,
            method: "GET",
          });
          const data = record(response.body);
          if (!data || typeof data.disposable !== "boolean") {
            throw failure(502, "kickbox_invalid_response", "Kickbox disposable lookup returned an unexpected payload.");
          }
          return { domain, disposable: data.disposable };
        } catch (error) {
          if (error instanceof HttpError) {
            const details = record(error.details) ?? {};
            const code = typeof details.code === "string" ? details.code : "kickbox_request_failed";
            throw failure(error.status, code, String(transport.sanitize(redactKey(error.message, apiKey))));
          }
          const rawMessage = error instanceof Error ? error.message : String(error);
          throw failure(502, "kickbox_request_failed", String(transport.sanitize(redactKey(rawMessage, apiKey))));
        }
      }

      default:
        throw failure(404, "kickbox_tool_not_found", `Unknown Kickbox tool: ${name}`);
    }
  }

  return { probe, invoke };
}

import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import {
  URLBOX_API_URL,
  URLBOX_METHOD,
  URLBOX_TOOLS,
  isCurrentUrlboxCatalogEntry,
  isUrlboxConnection,
  urlboxOperations,
  urlboxRisk,
} from "./catalog.js";

export {
  URLBOX_API_URL,
  URLBOX_METHOD,
  URLBOX_TOOLS,
  isCurrentUrlboxCatalogEntry,
  isUrlboxConnection,
  urlboxOperations,
  urlboxRisk,
} from "./catalog.js";

export type UrlboxRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const PROBE_RENDER_ID = "00000000-0000-0000-0000-000000000000";

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function redactKey(text: string, apiKey: string): string {
  if (!apiKey) return text;
  const encoded = encodeURIComponent(apiKey);
  let out = text.split(apiKey).join("[REDACTED]");
  if (encoded !== apiKey) out = out.split(encoded).join("[REDACTED]");
  return out;
}

function redactValue(value: unknown, apiKey: string): unknown {
  if (typeof value === "string") return redactKey(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, apiKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, redactKey(k, apiKey), {
        value: redactValue(v, apiKey),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function buildRenderPayload(args: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    url: args.url,
    format: typeof args.format === "string" ? args.format : "webp",
  };
  if (typeof args.width === "number") payload.width = args.width;
  if (typeof args.height === "number") payload.height = args.height;
  if (typeof args.fullPage === "boolean") payload.full_page = args.fullPage;
  if (typeof args.thumbWidth === "number") payload.thumb_width = args.thumbWidth;
  if (typeof args.darkMode === "boolean") payload.dark_mode = args.darkMode;
  if (typeof args.blockAds === "boolean") payload.block_ads = args.blockAds;
  if (typeof args.hideCookieBanners === "boolean") payload.hide_cookie_banners = args.hideCookieBanners;
  if (typeof args.metadata === "boolean") payload.metadata = args.metadata;
  return payload;
}

export function urlboxClient(
  headers: Record<string, string>,
  request: UrlboxRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "urlbox_credential_missing",
    message: "Urlbox API secret key is missing or invalid.",
  });

  let dispatchedWrites = 0;

  const sharedErrors = {
    credentialMissing: {
      code: "urlbox_credential_missing",
      message: "Urlbox API secret key is missing or invalid.",
    },
    invalidEndpoint: {
      code: "urlbox_invalid_endpoint",
      message: "Urlbox request URL is outside the allowed API origin.",
    },
    deadlineExceeded: {
      code: "urlbox_deadline_exceeded",
      message: "Urlbox request timed out before completing.",
    },
    inputLimit: {
      code: "urlbox_input_limit",
      message: "Urlbox request exceeds the maximum allowed size.",
    },
    outputLimit: {
      code: "urlbox_output_limit",
      message: "Urlbox response exceeds the 4 MiB output limit.",
    },
    outcomeUnknown: {
      code: "urlbox_outcome_unknown",
      transportMessage: (isWrite: boolean) =>
        isWrite
          ? "Urlbox async render request failed with an unknown outcome; verify before retrying."
          : "Urlbox request failed due to a network error.",
      serverErrorMessage: "Urlbox returned a server error with an unknown render outcome.",
      interruptedMessage: "Urlbox response was interrupted before completion.",
      unparseableWriteMessage: "Urlbox async render returned an unparseable response.",
    },
    invalidResponse: {
      code: "urlbox_invalid_response",
      message: "Urlbox returned an invalid JSON response.",
    },
    httpError: (status: number) => {
      if (status === 401) return failure(401, "urlbox_unauthorized", "Urlbox rejected the API secret key.");
      if (status === 403) return failure(403, "urlbox_forbidden", "Urlbox denied access for this account or plan.");
      if (status === 404) return failure(404, "urlbox_not_found", "Urlbox render job was not found.");
      if (status === 400 || status === 422) return failure(422, "urlbox_arguments_invalid", "Urlbox rejected the render parameters.");
      if (status === 429) return failure(429, "urlbox_rate_limited", "Urlbox rate limit exceeded.");
      return failure(502, "urlbox_request_failed", `Urlbox request failed (${status}).`);
    },
  };

  const wrappedRequest: UrlboxRequest = (url, init) => {
    const outHeaders = new Headers(init.headers);
    const wireMethod = outHeaders.get("x-urlbox-wire-method");
    if (wireMethod) {
      outHeaders.delete("x-urlbox-wire-method");
      return request(url, { ...init, method: wireMethod, headers: outHeaders });
    }
    if (init.method && init.method !== "GET") {
      dispatchedWrites += 1;
    }
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: URLBOX_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: wrappedRequest,
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  const probeTransport = createGovernedRestTransport({
    baseUrl: URLBOX_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: async (url, init) => {
      const response = await request(url, init);
      if (response.status === 404 || response.status === 400) {
        const clonedHeaders = new Headers(response.headers);
        clonedHeaders.set("x-urlbox-probe-status", String(response.status));
        return new Response(response.body, { status: 200, headers: clonedHeaders });
      }
      return response;
    },
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  function sanitizeAndRedact(body: unknown): Record<string, unknown> {
    const cleaned = transport.sanitize(redactValue(body, apiKey));
    const obj = record(cleaned);
    if (!obj) throw failure(502, "urlbox_invalid_response", "Urlbox returned a non-object JSON payload.");
    return obj;
  }

  function sanitizeError(error: unknown): HttpError {
    if (error instanceof HttpError) {
      const details = record(error.details) ?? {};
      const code = typeof details.code === "string" ? details.code : "urlbox_request_failed";
      return failure(error.status, code, String(transport.sanitize(redactKey(error.message, apiKey))));
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    return failure(502, "urlbox_request_failed", String(transport.sanitize(redactKey(rawMessage, apiKey))));
  }

  async function probe() {
    try {
      const response = await probeTransport.send({
        path: `/v1/render/${PROBE_RENDER_ID}`,
        method: "GET",
      });
      const probeStatus = response.headers.get("x-urlbox-probe-status");
      const data = sanitizeAndRedact(response.body);
      if (probeStatus === "400") {
        const err = record(data.error);
        const errCode = typeof err?.code === "string" ? err.code : "";
        if (errCode === "ApiKeyNotFound" || errCode === "Unauthorized") {
          throw failure(401, "urlbox_unauthorized", "Urlbox rejected the API secret key.");
        }
        throw failure(422, "urlbox_arguments_invalid", "Urlbox rejected the probe request.");
      }
      if (probeStatus === "404" && data.status === "not-found") {
        return { ok: true };
      }
      throw failure(502, "urlbox_invalid_response", "Urlbox probe returned an unexpected payload.");
    } catch (error) {
      throw sanitizeError(error);
    }
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = urlboxOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "urlbox_tool_not_found", `Unknown Urlbox tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "urlbox_arguments_invalid", "Invalid Urlbox action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "urlbox_render_sync": {
        const payload = buildRenderPayload(args);
        const serialized = JSON.stringify(payload);
        if (Buffer.byteLength(serialized) > MAX_RESPONSE_BYTES) {
          throw failure(422, "urlbox_input_limit", "Urlbox request exceeds the maximum allowed size.");
        }
        try {
          const response = await transport.send({
            path: "/v1/render/sync",
            method: "GET",
            rawBody: serialized,
            headers: {
              "Content-Type": "application/json",
              "x-urlbox-wire-method": "POST",
            },
          });
          const data = sanitizeAndRedact(response.body);
          if (typeof data.renderUrl !== "string" || data.renderUrl.length === 0) {
            throw failure(502, "urlbox_invalid_response", "Urlbox sync render returned an unexpected payload.");
          }
          return {
            renderId: typeof data.renderId === "string" ? data.renderId : null,
            status: typeof data.status === "string" ? data.status : "succeeded",
            renderUrl: data.renderUrl,
            size: typeof data.size === "number" ? data.size : null,
            metadata: record(data.metadata),
          };
        } catch (error) {
          throw sanitizeError(error);
        }
      }

      case "urlbox_get_render": {
        const renderId = args.renderId as string;
        try {
          const response = await transport.send({
            path: `/v1/render/${encodeURIComponent(renderId)}`,
            method: "GET",
          });
          const data = sanitizeAndRedact(response.body);
          if (typeof data.status !== "string" || data.status.length === 0) {
            throw failure(502, "urlbox_invalid_response", "Urlbox render status returned an unexpected payload.");
          }
          return {
            renderId: typeof data.renderId === "string" ? data.renderId : renderId,
            status: data.status,
            renderUrl: typeof data.renderUrl === "string" ? data.renderUrl : null,
            size: typeof data.size === "number" ? data.size : null,
            metadata: record(data.metadata),
          };
        } catch (error) {
          throw sanitizeError(error);
        }
      }

      case "urlbox_render_async": {
        const writesBefore = dispatchedWrites;
        const payload = buildRenderPayload(args);
        let response;
        try {
          response = await transport.send({
            path: "/v1/render/async",
            method: "POST",
            jsonBody: payload,
          });
        } catch (error) {
          if (error instanceof HttpError && error.status === 504 && dispatchedWrites > writesBefore) {
            throw failure(
              504,
              "urlbox_outcome_unknown",
              "Urlbox async render timed out after dispatch; verify render status before retrying.",
            );
          }
          throw sanitizeError(error);
        }
        const cleaned = transport.sanitize(redactValue(response.body, apiKey));
        const data = record(cleaned);
        if (!data || typeof data.renderId !== "string" || data.renderId.length === 0 || typeof data.status !== "string") {
          throw failure(
            502,
            "urlbox_outcome_unknown",
            "Urlbox async render returned an unexpected response; verify before retrying.",
          );
        }
        return {
          renderId: data.renderId,
          status: data.status,
          statusUrl: typeof data.statusUrl === "string" ? data.statusUrl : null,
        };
      }

      default:
        throw failure(404, "urlbox_tool_not_found", `Unknown Urlbox tool: ${name}`);
    }
  }

  return { probe, invoke };
}

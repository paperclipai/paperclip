import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  MICROLINK_API_KEY_METHOD,
  MICROLINK_API_URL,
  MICROLINK_PUBLIC_METHOD,
  MICROLINK_TOOLS,
  isCurrentMicrolinkCatalogEntry,
  microlinkOperations,
  microlinkRisk,
} from "./catalog.js";

export {
  MICROLINK_API_KEY_METHOD,
  MICROLINK_API_URL,
  MICROLINK_PUBLIC_METHOD,
  MICROLINK_TOOLS,
  isCurrentMicrolinkCatalogEntry,
  microlinkRisk,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const PROBE_URL = "https://example.com";
const PUBLIC_SENTINEL_TOKEN = "__microlink_public_no_key_sentinel__";

const metadataFields = [
  "url",
  "title",
  "description",
  "publisher",
  "author",
  "date",
  "lang",
  "image",
  "logo",
  "audio",
  "video",
  "iframe",
] as const;

const assetFields = [
  "url",
  "type",
  "size",
  "size_pretty",
  "width",
  "height",
] as const;

const SENSITIVE_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "cookie",
]);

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

function extractOptionalApiKey(headers: Record<string, string>): string | null {
  const explicit = readHeader(headers, "x-api-key")?.trim();
  const auth = readHeader(headers, "authorization")?.trim();
  const candidate = explicit || (auth ? (/^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : auth) : "");
  if (!candidate) return null;
  if (/\s/.test(candidate) || /[\r\n\0]/.test(candidate)) {
    throw failure(401, "microlink_auth_invalid", "Microlink API key is malformed.");
  }
  return candidate;
}

function redactKey(value: unknown, apiKey: string | null): unknown {
  if (!apiKey) return value;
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

function parseMicrolinkEnvelope(body: unknown): {
  data: Record<string, unknown>;
  statusCode: number | null;
  headers: Record<string, unknown>;
  redirects: unknown[];
} {
  if (!isRecord(body) || body.status !== "success" || !isRecord(body.data)) {
    throw failure(502, "microlink_invalid_response", "Microlink did not return a valid success payload.");
  }
  const rawRedirects = body.redirects;
  if (rawRedirects !== undefined && !Array.isArray(rawRedirects)) {
    throw failure(502, "microlink_invalid_response", "Microlink returned a malformed redirects list.");
  }
  const rawHeaders = isRecord(body.headers) ? body.headers : {};
  const cleanHeaders: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (!SENSITIVE_RESPONSE_HEADERS.has(k.toLowerCase())) {
      cleanHeaders[k] = v;
    }
  }
  return {
    data: body.data,
    statusCode: typeof body.statusCode === "number" ? body.statusCode : null,
    headers: cleanHeaders,
    redirects: Array.isArray(rawRedirects) ? rawRedirects : [],
  };
}

export function isMicrolinkConnection(connection: {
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
    connection.config?.sourceTemplateKey === "microlink" ||
    rawUrl === MICROLINK_API_URL ||
    rawUrl === `${MICROLINK_API_URL}/`
  );
}

export function microlinkClient(
  headers: Record<string, string>,
  request: GovernedRestRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractOptionalApiKey(headers);
  const sanitizeOutput = <T>(value: T): T => transport.sanitize(redactKey(value, apiKey)) as T;

  const wireRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.delete("authorization");
    if (apiKey) {
      outgoingHeaders.set("x-api-key", apiKey);
    } else {
      outgoingHeaders.delete("x-api-key");
    }
    return request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: MICROLINK_API_URL,
    headers: { Authorization: `Bearer ${apiKey ?? PUBLIC_SENTINEL_TOKEN}` },
    request: wireRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "microlink_auth_invalid",
        message: "Microlink credentials are invalid.",
      },
      invalidEndpoint: {
        code: "microlink_invalid_endpoint",
        message: "Unexpected Microlink endpoint.",
      },
      deadlineExceeded: {
        code: "microlink_deadline_exceeded",
        message: "The Microlink request timed out.",
      },
      inputLimit: {
        code: "microlink_input_limit",
        message: "The Microlink request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "microlink_output_limit",
        message: "Microlink returned a response larger than 4 MiB.",
      },
      outcomeUnknown: {
        code: "microlink_outcome_unknown",
        transportMessage: () => "Microlink did not return a result.",
        serverErrorMessage: "Microlink reported an unexpected server error.",
        interruptedMessage: "Microlink's response was interrupted.",
        unparseableWriteMessage: "Microlink returned an unreadable response.",
      },
      invalidResponse: {
        code: "microlink_invalid_response",
        message: "Microlink returned an invalid response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(
            401,
            "microlink_request_failed",
            "Microlink rejected this API key. Check your Microlink Pro API key or switch to the free public method.",
          );
        }
        if (status === 400 || status === 422) {
          return failure(422, "microlink_request_failed", "Microlink rejected the target URL or query parameters.");
        }
        if (status === 429) {
          return failure(
            429,
            "microlink_request_failed",
            "Microlink rate-limited this request (public tier allows 50 requests/day). Retry later or use a Pro API key.",
          );
        }
        return failure(
          status >= 500 ? 502 : status,
          "microlink_request_failed",
          `Microlink returned HTTP ${status}.`,
        );
      },
    },
  });

  async function queryMicrolink(query: Record<string, unknown>) {
    const response = await transport.send({ path: "/", method: "GET", query });
    return parseMicrolinkEnvelope(response.body);
  }

  const probe = async () => {
    const envelope = await queryMicrolink({ url: PROBE_URL });
    return sanitizeOutput({
      ok: true,
      mode: apiKey ? "pro" : "public",
      title: typeof envelope.data.title === "string" ? envelope.data.title : null,
      statusCode: envelope.statusCode,
    });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = microlinkOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "microlink_unknown_tool", `Unknown Microlink tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "microlink_invalid_arguments",
        parsed.error.issues[0]?.message ?? "Invalid Microlink arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;
    const url = String(args.url);

    if (name === "microlink_extract_metadata") {
      const query: Record<string, unknown> = { url };
      if (args.prerender !== undefined) query.prerender = args.prerender;
      if (args.palette !== undefined) query.palette = args.palette;
      const envelope = await queryMicrolink(query);
      return sanitizeOutput({
        statusCode: envelope.statusCode,
        metadata: pick(envelope.data, metadataFields),
      });
    }

    if (name === "microlink_capture_screenshot") {
      const query: Record<string, unknown> = {
        url,
        screenshot: true,
        meta: false,
      };
      if (args.fullPage !== undefined) query["screenshot.fullPage"] = args.fullPage;
      if (args.type !== undefined) query["screenshot.type"] = args.type;
      if (args.viewportWidth !== undefined) query["viewport.width"] = args.viewportWidth;
      if (args.viewportHeight !== undefined) query["viewport.height"] = args.viewportHeight;
      if (args.colorScheme !== undefined) query.colorScheme = args.colorScheme;
      const envelope = await queryMicrolink(query);
      if (!isRecord(envelope.data.screenshot) || typeof envelope.data.screenshot.url !== "string") {
        throw failure(502, "microlink_invalid_response", "Microlink did not return a valid screenshot asset.");
      }
      return sanitizeOutput({
        url: envelope.data.url ?? url,
        screenshot: pick(envelope.data.screenshot, assetFields),
      });
    }

    if (name === "microlink_render_pdf") {
      const query: Record<string, unknown> = {
        url,
        pdf: true,
        meta: false,
      };
      if (args.format !== undefined) query["pdf.format"] = args.format;
      if (args.landscape !== undefined) query["pdf.landscape"] = args.landscape;
      if (args.scale !== undefined) query["pdf.scale"] = args.scale;
      const envelope = await queryMicrolink(query);
      if (!isRecord(envelope.data.pdf) || typeof envelope.data.pdf.url !== "string") {
        throw failure(502, "microlink_invalid_response", "Microlink did not return a valid PDF asset.");
      }
      return sanitizeOutput({
        url: envelope.data.url ?? url,
        pdf: pick(envelope.data.pdf, assetFields),
      });
    }

    if (name === "microlink_inspect_headers") {
      const query: Record<string, unknown> = { url };
      if (args.prerender !== undefined) query.prerender = args.prerender;
      const envelope = await queryMicrolink(query);
      return sanitizeOutput({
        url: envelope.data.url ?? url,
        statusCode: envelope.statusCode,
        redirects: envelope.redirects,
        headers: envelope.headers,
      });
    }

    if (name === "microlink_get_insights") {
      const query: Record<string, unknown> = {
        url,
        meta: false,
        "insights.technologies": args.technologies ?? true,
        "insights.lighthouse": args.lighthouse ?? false,
      };
      const envelope = await queryMicrolink(query);
      if (!isRecord(envelope.data.insights)) {
        throw failure(502, "microlink_invalid_response", "Microlink did not return a valid insights payload.");
      }
      return sanitizeOutput({
        url: envelope.data.url ?? url,
        insights: envelope.data.insights,
      });
    }

    throw failure(404, "microlink_unknown_tool", `Unknown Microlink tool: ${name}`);
  }

  return { probe, invoke };
}

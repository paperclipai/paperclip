import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { BROWSERLESS_DEFAULT_URL, browserlessOperations } from "./catalog.js";
export {
  BROWSERLESS_DEFAULT_URL,
  BROWSERLESS_METHOD,
  BROWSERLESS_TOOLS,
  isBrowserlessConnection,
  isCurrentBrowserlessCatalogEntry,
  isSafePublicHttpUrl,
  browserlessRisk,
} from "./catalog.js";

export type BrowserlessRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const DEFAULT_DEADLINE_MS = 30_000;
const WIRE_POST_ID_HEADER = "x-paperclip-wire-post-id";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

function extractToken(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      const trimmed = v.trim();
      const withoutScheme = trimmed.replace(/^bearer\s+/i, "").trim();
      if (withoutScheme) return withoutScheme;
    }
  }
  throw failure(401, "browserless_auth_missing", "Configure a valid Browserless API token before using Browserless tools.");
}

function redactTokenInText(text: string, token: string): string {
  if (!token) return text;
  const encoded = encodeURIComponent(token);
  let out = text.split(token).join("[REDACTED]");
  if (encoded !== token) out = out.split(encoded).join("[REDACTED]");
  return out;
}

function redactTokenInValue(value: unknown, token: string): unknown {
  if (typeof value === "string") return redactTokenInText(value, token);
  if (Array.isArray(value)) return value.map((item) => redactTokenInValue(item, token));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactTokenInValue(v, token)]),
    );
  }
  return value;
}

async function readBoundedErrorText(response: Response): Promise<string> {
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
    return buf.subarray(0, MAX_ERROR_BYTES).toString("utf8");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    let finished = false;
    while (total < MAX_ERROR_BYTES) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!value) continue;
      const remaining = MAX_ERROR_BYTES - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
  } catch {
    await reader.cancel().catch(() => {});
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function readBoundedBytes(response: Response): Promise<Buffer> {
  return (async () => {
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
      throw failure(502, "browserless_output_limit", "Browserless response exceeded the 4 MiB safety limit.");
    }
    if (!response.body) {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > MAX_BYTES) {
        throw failure(502, "browserless_output_limit", "Browserless response exceeded the 4 MiB safety limit.");
      }
      return buf;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => {});
          throw failure(502, "browserless_output_limit", "Browserless response exceeded the 4 MiB safety limit.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  })();
}

export function browserlessClient(
  headers: Record<string, string>,
  request: BrowserlessRequest,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const token = extractToken(headers);
  const pendingPostBodies = new Map<string, string>();
  const wireHeaders = Object.fromEntries(
    Object.entries(headers).filter(([k]) => k.toLowerCase() !== "authorization"),
  );

  const wireRequest: BrowserlessRequest = async (url, init) => {
    const parsed = new URL(url);
    parsed.searchParams.set("token", token);
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("authorization");
    const postId = outHeaders.get(WIRE_POST_ID_HEADER);
    let method = init.method;
    let body = init.body;
    if (postId) {
      outHeaders.delete(WIRE_POST_ID_HEADER);
      const serialized = pendingPostBodies.get(postId);
      pendingPostBodies.delete(postId);
      method = "POST";
      body = serialized;
      if (!outHeaders.has("content-type")) outHeaders.set("content-type", "application/json");
    }
    return request(parsed.toString(), { ...init, method, headers: outHeaders, body });
  };

  const transport = createGovernedRestTransport({
    baseUrl: BROWSERLESS_DEFAULT_URL,
    headers,
    request: wireRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_BYTES,
    errors: {
      credentialMissing: {
        code: "browserless_auth_missing",
        message: "Configure a valid Browserless API token before using Browserless tools.",
      },
      invalidEndpoint: {
        code: "browserless_invalid_endpoint",
        message: "Browserless endpoint URL is invalid.",
      },
      deadlineExceeded: {
        code: "browserless_deadline_exceeded",
        message: "Browserless request timed out.",
      },
      inputLimit: {
        code: "browserless_input_limit",
        message: "Browserless request payload exceeded the 4 MiB safety limit.",
      },
      outputLimit: {
        code: "browserless_output_limit",
        message: "Browserless response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "browserless_request_failed",
        transportMessage: () => "Browserless request failed due to a network error.",
        serverErrorMessage: "Browserless returned a server error.",
        interruptedMessage: "Browserless request was interrupted.",
        unparseableWriteMessage: "Browserless returned an unparseable response.",
      },
      invalidResponse: {
        code: "browserless_invalid_response",
        message: "Browserless returned an unexpected response.",
      },
      httpError: (status) => mapHttpError(status, ""),
    },
  });

  const clean = (value: unknown) => transport.sanitize(redactTokenInValue(value, token));

  const mapHttpError = (status: number, bodyText: string) => {
    const safeText = redactTokenInText(bodyText, token).trim().slice(0, 240);
    if (status === 401 || status === 403) {
      return failure(status, "browserless_auth_failed", "Browserless rejected the API token. Check your token in Browserless settings.");
    }
    if (status === 400 || status === 422) {
      return failure(422, "browserless_invalid_request", safeText || "Browserless rejected the request parameters.");
    }
    if (status === 408) {
      return failure(504, "browserless_page_timeout", safeText || "Browserless timed out rendering the target page.");
    }
    if (status === 429) {
      return failure(429, "browserless_rate_limited", "Browserless rate limit or unit quota exceeded. Retry later.");
    }
    return failure(502, "browserless_request_failed", safeText || `Browserless request failed with HTTP ${status}.`);
  };

  async function readJsonPost(path: string, payload: Record<string, unknown>): Promise<unknown> {
    const postId = randomUUID();
    pendingPostBodies.set(postId, JSON.stringify(payload));
    try {
      const res = await transport.send({
        method: "GET",
        path,
        headers: { [WIRE_POST_ID_HEADER]: postId, accept: "application/json" },
      });
      return clean(res.body);
    } catch (err) {
      if (err instanceof HttpError) {
        const code = (err.details as { code?: string } | undefined)?.code ?? "browserless_request_failed";
        throw failure(err.status, code, redactTokenInText(err.message, token));
      }
      throw err;
    } finally {
      pendingPostBodies.delete(postId);
    }
  }

  async function readRawPost(
    path: string,
    payload: Record<string, unknown>,
    accept: string,
  ): Promise<{ contentType: string; bytes: Buffer }> {
    const effectiveDeadline = deadlineAt ?? (Date.now() + DEFAULT_DEADLINE_MS);
    if (signal?.aborted || Date.now() >= effectiveDeadline) {
      throw failure(504, "browserless_deadline_exceeded", "Browserless request timed out before dispatch.");
    }
    const url = new URL(`${BROWSERLESS_DEFAULT_URL}${path}`);
    url.searchParams.set("token", token);
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onParentAbort, { once: true });
    const remaining = Math.max(1, effectiveDeadline - Date.now());
    const timer = setTimeout(() => controller.abort(new Error("deadline_exceeded")), remaining);
    try {
      const response = await request(url.toString(), {
        method: "POST",
        headers: {
          ...wireHeaders,
          "content-type": "application/json",
          accept,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await readBoundedErrorText(response);
        throw mapHttpError(response.status, text);
      }
      const bytes = await readBoundedBytes(response);
      return {
        contentType: (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase(),
        bytes,
      };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (controller.signal.aborted || signal?.aborted) {
        throw failure(504, "browserless_deadline_exceeded", "Browserless request timed out.");
      }
      throw failure(502, "browserless_request_failed", redactTokenInText(err instanceof Error ? err.message : "Network error", token));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }

  const schemas = new Map(browserlessOperations.map((op) => [op.name, op.schema]));

  function validate<T>(name: string, parameters: unknown): T {
    const schema = schemas.get(name);
    if (!schema) throw failure(404, "browserless_unknown_tool", `Unknown Browserless tool: ${name}`);
    const parsed = schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "browserless_invalid_arguments",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; "),
      );
    }
    return parsed.data as T;
  }

  return {
    async probe() {
      const { bytes } = await readRawPost("/content", { html: "<p>ok</p>" }, "text/html");
      const html = bytes.toString("utf8");
      if (!html.includes("ok")) {
        throw failure(502, "browserless_invalid_response", "Browserless probe returned an unexpected response.");
      }
      return { ok: true, endpoint: BROWSERLESS_DEFAULT_URL };
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "browserless_get_content": {
          const input = validate<{ url: string; waitUntil?: string; maxChars?: number }>(name, parameters);
          const payload = compact({
            url: input.url,
            gotoOptions: input.waitUntil ? { waitUntil: input.waitUntil } : undefined,
          });
          const { contentType, bytes } = await readRawPost("/content", payload, "text/html");
          const fullHtml = redactTokenInText(bytes.toString("utf8"), token);
          const maxChars = input.maxChars ?? 50_000;
          const truncated = fullHtml.length > maxChars;
          return clean({
            url: input.url,
            contentType: contentType || "text/html",
            bytes: bytes.byteLength,
            truncated,
            html: truncated ? fullHtml.slice(0, maxChars) : fullHtml,
          });
        }

        case "browserless_scrape": {
          const input = validate<{ url: string; selectors: string[]; waitUntil?: string }>(name, parameters);
          const payload = compact({
            url: input.url,
            elements: input.selectors.map((selector) => ({ selector })),
            gotoOptions: input.waitUntil ? { waitUntil: input.waitUntil } : undefined,
          });
          const raw = record(await readJsonPost("/scrape", payload));
          if (!Array.isArray(raw.data)) {
            throw failure(502, "browserless_invalid_response", "Browserless scrape returned an invalid data payload.");
          }
          const data = raw.data.map((entry) => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              throw failure(502, "browserless_invalid_response", "Browserless scrape returned a malformed selector entry.");
            }
            const item = entry as Record<string, unknown>;
            if (typeof item.selector !== "string" || !Array.isArray(item.results)) {
              throw failure(502, "browserless_invalid_response", "Browserless scrape entry is missing selector or results.");
            }
            const results = item.results.map((r) => {
              if (!r || typeof r !== "object" || Array.isArray(r)) {
                throw failure(502, "browserless_invalid_response", "Browserless scrape returned a malformed match object.");
              }
              const m = r as Record<string, unknown>;
              return clean({
                text: typeof m.text === "string" ? m.text : "",
                html: typeof m.html === "string" ? m.html.slice(0, 4000) : "",
                attributes: Array.isArray(m.attributes) ? m.attributes : [],
              });
            });
            return { selector: item.selector, count: results.length, results };
          });
          return clean({ url: input.url, data });
        }

        case "browserless_screenshot": {
          const input = validate<{
            url: string;
            type?: "png" | "jpeg";
            fullPage?: boolean;
            quality?: number;
            width?: number;
            height?: number;
          }>(name, parameters);
          const imageType = input.type ?? "png";
          const payload = compact({
            url: input.url,
            options: compact({
              type: imageType,
              fullPage: input.fullPage,
              quality: imageType === "jpeg" ? input.quality : undefined,
            }),
            viewport: input.width || input.height
              ? { width: input.width ?? 1280, height: input.height ?? 720 }
              : undefined,
          });
          const { contentType, bytes } = await readRawPost("/screenshot", payload, `image/${imageType}`);
          if (bytes.byteLength === 0 || (contentType && !contentType.startsWith("image/"))) {
            throw failure(502, "browserless_invalid_response", "Browserless screenshot did not return an image payload.");
          }
          return clean({
            url: input.url,
            contentType: contentType || `image/${imageType}`,
            bytes: bytes.byteLength,
            base64: bytes.toString("base64"),
          });
        }

        case "browserless_generate_pdf": {
          const input = validate<{
            url: string;
            format?: string;
            landscape?: boolean;
            printBackground?: boolean;
          }>(name, parameters);
          const payload = compact({
            url: input.url,
            options: compact({
              format: input.format ?? "A4",
              landscape: input.landscape,
              printBackground: input.printBackground,
            }),
          });
          const { contentType, bytes } = await readRawPost("/pdf", payload, "application/pdf");
          if (bytes.byteLength === 0 || (contentType && contentType !== "application/pdf")) {
            throw failure(502, "browserless_invalid_response", "Browserless PDF did not return an application/pdf payload.");
          }
          return clean({
            url: input.url,
            contentType: contentType || "application/pdf",
            bytes: bytes.byteLength,
            base64: bytes.toString("base64"),
          });
        }

        default:
          throw failure(404, "browserless_unknown_tool", `Unknown Browserless tool: ${name}`);
      }
    },
  };
}

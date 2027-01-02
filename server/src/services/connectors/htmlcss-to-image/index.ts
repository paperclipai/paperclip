import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { HCTI_API_URL } from "./catalog.js";

export {
  HCTI_API_URL,
  HCTI_METHOD,
  HCTI_TOOLS,
  HCTI_CATALOG_TOOLS,
  hctiRisk,
  isHctiConnection,
  isCurrentHctiCatalogEntry,
} from "./catalog.js";

export type HctiRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const USER_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const IMAGE_ID_RE = /^[a-fA-F0-9-]{8,64}$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "hcti_invalid_input", "Tool parameters must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "hcti_invalid_input", `Unknown parameter '${key}'.`);
    }
  }
  return obj;
}

function requireNonEmptyString(value: unknown, field: string, maxLen?: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw failure(422, "hcti_invalid_input", `${field} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (maxLen !== undefined && trimmed.length > maxLen) {
    throw failure(422, "hcti_invalid_input", `${field} must be at most ${maxLen} characters.`);
  }
  return trimmed;
}

function optionalNonEmptyString(value: unknown, field: string, maxLen?: number): string | undefined {
  if (value === undefined) return undefined;
  return requireNonEmptyString(value, field, maxLen);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw failure(422, "hcti_invalid_input", `${field} must be a string.`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw failure(422, "hcti_invalid_input", `${field} must be a boolean.`);
  }
  return value;
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(422, "hcti_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw failure(422, "hcti_invalid_input", `${field} must be a number between ${min} and ${max}.`);
  }
  return value;
}

function optionalHttpUrl(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  const raw = requireNonEmptyString(value, field);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw failure(422, "hcti_invalid_input", `${field} must be a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw failure(422, "hcti_invalid_input", `${field} must use http:// or https://.`);
  }
  return parsed.toString();
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" && v.trim()) {
      return v.trim().replace(/^Bearer\s+/i, "").trim();
    }
    if (lower === "x-api-key" && v.trim()) {
      return v.trim();
    }
  }
  return "";
}

function extractImageIdFromUrl(url: string): string | null {
  const match = /\/v1\/image\/([a-fA-F0-9-]{8,64})(?:$|\?)/.exec(url);
  return match?.[1] ?? null;
}

export function hctiClient(
  headers: Record<string, string>,
  request: HctiRequest = fetch,
  rawUserId?: unknown,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);
  const userId = typeof rawUserId === "string" ? rawUserId.trim() : "";
  if (!userId || !USER_ID_RE.test(userId)) {
    throw failure(401, "hcti_credential_missing", "HCTI User ID is missing or invalid. Reconnect HCTI with a valid User ID and API key.");
  }
  if (!apiKey) {
    throw failure(401, "hcti_credential_missing", "HCTI API key is missing. Reconnect HCTI with a valid API key.");
  }

  const basicEncoded = Buffer.from(`${userId}:${apiKey}`, "utf8").toString("base64");
  const hctiRequest: HctiRequest = (url, init) => {
    const outgoing: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoing[k] = v;
      }
    }
    outgoing.Authorization = `Basic ${basicEncoded}`;
    return request(url, { ...init, headers: outgoing });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: hctiRequest,
    baseUrl: HCTI_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "hcti_credential_missing",
        message: "HCTI API key is missing. Reconnect HCTI with a valid User ID and API key.",
      },
      invalidEndpoint: {
        code: "hcti_invalid_endpoint",
        message: "Unexpected HCTI API endpoint.",
      },
      deadlineExceeded: {
        code: "hcti_deadline_exceeded",
        message: "The HCTI request timed out.",
      },
      inputLimit: {
        code: "hcti_input_limit",
        message: "The HCTI request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "hcti_output_limit",
        message: "HCTI response exceeded 4 MiB.",
      },
      outcomeUnknown: {
        code: "hcti_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "HCTI did not confirm the write. Check hcti_get_usage or hcti_list_templates before retrying."
            : "HCTI did not return a result.",
        serverErrorMessage: "HCTI reported a server error during a write. Check hcti_get_usage before retrying.",
        interruptedMessage: "HCTI response was interrupted. Inspect usage or templates before retrying writes.",
        unparseableWriteMessage: "HCTI returned an unreadable write response. Inspect usage or templates before retrying.",
      },
      invalidResponse: {
        code: "hcti_invalid_response",
        message: "HCTI returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "hcti_unauthorized", "HCTI rejected the User ID or API key.");
        }
        if (status === 404) return failure(404, "hcti_not_found", "HCTI image or template was not found.");
        if (status === 429) return failure(429, "hcti_rate_limited", "HCTI rate limit or monthly credit limit exceeded.");
        if (status === 400 || status === 422) {
          return failure(status, "hcti_bad_request", "HCTI rejected the request parameters.");
        }
        return failure(status >= 500 ? 502 : status, "hcti_http_error", `HCTI returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const res = await transport.send({ path: "/usage", method: "GET" });
    const body = record(res.body);
    if (!body.data || typeof body.data !== "object") {
      throw failure(502, "hcti_invalid_response", "Invalid HCTI usage probe response.");
    }
    const periods = Array.isArray(body.per_billing_period) ? body.per_billing_period : [];
    const currentPeriod = record(periods[0]);
    return transport.sanitize({
      connected: true,
      billingPeriodImages: typeof currentPeriod.total_images === "number" ? currentPeriod.total_images : 0,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "hcti_get_usage": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/usage", method: "GET" });
        const body = record(res.body);
        if (!body.data || typeof body.data !== "object") {
          throw failure(502, "hcti_invalid_response", "Invalid HCTI usage payload.");
        }
        const data = record(body.data);
        const periods = Array.isArray(body.per_billing_period)
          ? body.per_billing_period.map((p) => {
              const item = record(p);
              return {
                totalImages: typeof item.total_images === "number" ? item.total_images : 0,
                start: typeof item.start === "string" ? item.start : null,
                end: typeof item.end === "string" ? item.end : null,
              };
            })
          : [];
        result = {
          hour: record(data.hour),
          day: record(data.day),
          month: record(data.month),
          perBillingPeriod: periods,
        };
        break;
      }

      case "hcti_list_templates": {
        const args = assertPlainObject(parameters, ["pageStart"]);
        const pageStart = optionalNonEmptyString(args.pageStart, "pageStart", 256);
        const res = await transport.send({
          path: "/template",
          method: "GET",
          query: { page_start: pageStart },
        });
        const body = record(res.body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "hcti_invalid_response", "Invalid HCTI templates payload.");
        }
        const pagination = record(body.pagination);
        result = {
          count: body.data.length,
          nextPageStart: typeof pagination.next_page_start === "string" ? pagination.next_page_start : null,
          templates: body.data.map((t) => {
            const item = record(t);
            return {
              templateId: typeof item.template_id === "string" ? item.template_id : null,
              name: typeof item.name === "string" ? item.name : null,
              version: typeof item.template_version === "number" ? item.template_version : null,
              createdAt: typeof item.created_at === "string" ? item.created_at : null,
            };
          }),
        };
        break;
      }

      case "hcti_create_image": {
        const args = assertPlainObject(parameters, [
          "html",
          "css",
          "url",
          "googleFonts",
          "selector",
          "msDelay",
          "deviceScale",
          "viewportWidth",
          "viewportHeight",
          "renderWhenReady",
        ]);
        const html = optionalNonEmptyString(args.html, "html");
        const css = optionalString(args.css, "css");
        const url = optionalHttpUrl(args.url, "url");
        if (html === undefined && url === undefined) {
          throw failure(422, "hcti_invalid_input", "Provide either html or url to render an image.");
        }
        const googleFonts = optionalNonEmptyString(args.googleFonts, "googleFonts", 512);
        const selector = optionalNonEmptyString(args.selector, "selector", 256);
        const msDelay = optionalInt(args.msDelay, "msDelay", 0, 30000);
        const deviceScale = optionalNumber(args.deviceScale, "deviceScale", 1, 3);
        const viewportWidth = optionalInt(args.viewportWidth, "viewportWidth", 100, 4096);
        const viewportHeight = optionalInt(args.viewportHeight, "viewportHeight", 100, 4096);
        const renderWhenReady = optionalBoolean(args.renderWhenReady, "renderWhenReady");

        const body: Record<string, unknown> = {};
        if (html !== undefined) body.html = html;
        if (css !== undefined) body.css = css;
        if (url !== undefined) body.url = url;
        if (googleFonts !== undefined) body.google_fonts = googleFonts;
        if (selector !== undefined) body.selector = selector;
        if (msDelay !== undefined) body.ms_delay = msDelay;
        if (deviceScale !== undefined) body.device_scale = deviceScale;
        if (viewportWidth !== undefined) body.viewport_width = viewportWidth;
        if (viewportHeight !== undefined) body.viewport_height = viewportHeight;
        if (renderWhenReady !== undefined) body.render_when_ready = renderWhenReady;

        const res = await transport.send({ path: "/image", method: "POST", jsonBody: body });
        const created = record(res.body);
        if (typeof created.url !== "string" || !created.url) {
          throw failure(
            502,
            "hcti_outcome_unknown",
            "HCTI returned an incomplete create_image response without url. Check hcti_get_usage before retrying.",
          );
        }
        result = {
          url: created.url,
          imageId: extractImageIdFromUrl(created.url),
        };
        break;
      }

      case "hcti_create_template": {
        const args = assertPlainObject(parameters, [
          "html",
          "css",
          "name",
          "googleFonts",
          "selector",
          "msDelay",
          "deviceScale",
          "viewportWidth",
          "viewportHeight",
        ]);
        const html = requireNonEmptyString(args.html, "html");
        const css = optionalString(args.css, "css");
        const tplName = optionalNonEmptyString(args.name, "name", 128);
        const googleFonts = optionalNonEmptyString(args.googleFonts, "googleFonts", 512);
        const selector = optionalNonEmptyString(args.selector, "selector", 256);
        const msDelay = optionalInt(args.msDelay, "msDelay", 0, 30000);
        const deviceScale = optionalNumber(args.deviceScale, "deviceScale", 1, 3);
        const viewportWidth = optionalInt(args.viewportWidth, "viewportWidth", 100, 4096);
        const viewportHeight = optionalInt(args.viewportHeight, "viewportHeight", 100, 4096);

        const body: Record<string, unknown> = { html };
        if (css !== undefined) body.css = css;
        if (tplName !== undefined) body.name = tplName;
        if (googleFonts !== undefined) body.google_fonts = googleFonts;
        if (selector !== undefined) body.selector = selector;
        if (msDelay !== undefined) body.ms_delay = msDelay;
        if (deviceScale !== undefined) body.device_scale = deviceScale;
        if (viewportWidth !== undefined) body.viewport_width = viewportWidth;
        if (viewportHeight !== undefined) body.viewport_height = viewportHeight;

        const res = await transport.send({ path: "/template", method: "POST", jsonBody: body });
        const created = record(res.body);
        if (typeof created.template_id !== "string" || !created.template_id) {
          throw failure(
            502,
            "hcti_outcome_unknown",
            "HCTI returned an incomplete create_template response without template_id. Call hcti_list_templates before retrying.",
          );
        }
        result = {
          templateId: created.template_id,
          version: typeof created.template_version === "number" ? created.template_version : null,
          name: typeof created.name === "string" ? created.name : tplName ?? null,
        };
        break;
      }

      case "hcti_delete_image": {
        const args = assertPlainObject(parameters, ["imageId"]);
        const imageId = requireNonEmptyString(args.imageId, "imageId", 64);
        if (!IMAGE_ID_RE.test(imageId)) {
          throw failure(422, "hcti_invalid_input", "imageId must be a valid HCTI image UUID.");
        }
        await transport.send({ path: `/image/${encodeURIComponent(imageId)}`, method: "DELETE" });
        result = { deleted: true, imageId };
        break;
      }

      default:
        throw failure(404, "hcti_unknown_tool", `Unknown HCTI tool '${name}'.`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}

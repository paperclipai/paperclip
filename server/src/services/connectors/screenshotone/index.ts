import { isIP } from "node:net";
import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  SCREENSHOTONE_BASE_URL,
  type ScreenshotOneToolName,
} from "./catalog.js";

export {
  SCREENSHOTONE_BASE_URL,
  SCREENSHOTONE_METHOD,
  SCREENSHOTONE_TOOLS,
  isCurrentScreenshotOneCatalogEntry,
  isScreenshotOneConnection,
  screenshotOneRisk,
  type ScreenshotOneToolName,
} from "./catalog.js";

const MAX_SCREENSHOTONE_BYTES = 4 * 1024 * 1024;
const MAX_URL_LENGTH = 2048;

const SCREENSHOT_FORMATS = new Set(["png", "jpg", "webp", "pdf"]);

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "screenshotone_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "screenshotone_invalid_arguments",
      });
    }
  }
}

function optionalBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpError(422, `${key} must be a boolean.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  return value;
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  return value;
}

function optionalEnum(
  obj: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<string>,
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new HttpError(422, `${key} must be one of: ${Array.from(allowed).join(", ")}.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  return value;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6MappedIpv4(lower: string): string | null {
  const prefix = "::ffff:";
  if (!lower.startsWith(prefix)) return null;
  const rest = lower.slice(prefix.length);
  if (isIP(rest) === 4) return rest;
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!hexMatch) return null;
  const hi = Number.parseInt(hexMatch[1], 16);
  const lo = Number.parseInt(hexMatch[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::" || lower === "::1") return true;
  const mapped = parseIpv6MappedIpv4(lower);
  if (mapped !== null) return isPrivateOrReservedIpv4(mapped);
  const firstSegment = lower.split(":")[0] ?? "";
  if (firstSegment.length > 0) {
    const firstWord = Number.parseInt(firstSegment, 16);
    if (!Number.isNaN(firstWord)) {
      if ((firstWord & 0xfe00) === 0xfc00) return true;
      if ((firstWord & 0xffc0) === 0xfe80) return true;
      if ((firstWord & 0xff00) === 0xff00) return true;
    }
  }
  return false;
}

function requiredPublicHttpUrl(obj: Record<string, unknown>, key: string): string {
  const raw = obj[key];
  if (typeof raw !== "string") {
    throw new HttpError(422, `${key} is required.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || /[\r\n]/.test(trimmed)) {
    throw new HttpError(422, `${key} must be a valid public http:// or https:// URL.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(422, `${key} must be a valid public http:// or https:// URL.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(422, `${key} must use http:// or https://.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(422, `${key} must not contain embedded credentials.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new HttpError(422, `${key} must point to a public host.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4 && isPrivateOrReservedIpv4(host)) {
    throw new HttpError(422, `${key} must not target a private or reserved IPv4 address.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  if (ipVersion === 6 && isPrivateOrReservedIpv6(host)) {
    throw new HttpError(422, `${key} must not target a private or reserved IPv6 address.`, {
      code: "screenshotone_invalid_arguments",
    });
  }
  return parsed.toString();
}

function screenshotOneHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(401, "ScreenshotOne Access Key was rejected.", {
      code: "screenshotone_auth_failed",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "ScreenshotOne rejected the request parameters.", {
      code: "screenshotone_invalid_request",
    });
  }
  if (status === 404) {
    return new HttpError(404, "ScreenshotOne endpoint or target resource was not found.", {
      code: "screenshotone_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "ScreenshotOne quota or rate limit was exceeded.", {
      code: "screenshotone_rate_limited",
    });
  }
  if (status >= 500) {
    return new HttpError(502, `ScreenshotOne returned HTTP ${status}.`, {
      code: "screenshotone_upstream_error",
    });
  }
  return new HttpError(502, `ScreenshotOne returned HTTP ${status}.`, {
    code: "screenshotone_upstream_error",
  });
}

function redactKey(value: unknown, accessKey: string): unknown {
  if (!accessKey) return value;
  if (typeof value === "string") {
    return value.includes(accessKey) ? value.split(accessKey).join("[REDACTED]") : value;
  }
  if (Array.isArray(value)) {
    return value.map(item => redactKey(item, accessKey));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = k.includes(accessKey) ? k.split(accessKey).join("[REDACTED]") : k;
      out[safeKey] = redactKey(v, accessKey);
    }
    return out;
  }
  return value;
}

function parseUsageResponse(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "ScreenshotOne returned an invalid usage response.", {
      code: "screenshotone_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (
    typeof record.total !== "number" ||
    !Number.isFinite(record.total) ||
    typeof record.available !== "number" ||
    !Number.isFinite(record.available) ||
    typeof record.used !== "number" ||
    !Number.isFinite(record.used)
  ) {
    throw new HttpError(502, "ScreenshotOne returned an invalid usage payload.", {
      code: "screenshotone_invalid_response",
    });
  }
  return record;
}

function parseTakeResponse(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "ScreenshotOne returned an invalid capture response.", {
      code: "screenshotone_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (typeof record.screenshot_url !== "string" || !record.screenshot_url.trim()) {
    throw new HttpError(502, "ScreenshotOne returned a capture response without screenshot_url.", {
      code: "screenshotone_invalid_response",
    });
  }
  return record;
}

export function screenshotOneClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const wireRequest: GovernedRestRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    const auth = reqHeaders.get("authorization");
    if (auth?.startsWith("Bearer ")) {
      reqHeaders.set("X-Access-Key", auth.slice("Bearer ".length));
      reqHeaders.delete("authorization");
    }
    return request(url, { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: SCREENSHOTONE_BASE_URL,
    maxBytes: MAX_SCREENSHOTONE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: {
        code: "screenshotone_credential_missing",
        message: "ScreenshotOne Access Key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "screenshotone_invalid_endpoint",
        message: "ScreenshotOne request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "screenshotone_deadline_exceeded",
        message: "ScreenshotOne request exceeded its deadline.",
      },
      inputLimit: {
        code: "screenshotone_input_limit",
        message: "ScreenshotOne request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "screenshotone_output_limit",
        message: "ScreenshotOne response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "screenshotone_outcome_unknown",
        transportMessage: () => "ScreenshotOne request failed with an unknown transport error.",
        serverErrorMessage: "ScreenshotOne returned an unexpected server error.",
        interruptedMessage: "ScreenshotOne response stream was interrupted.",
        unparseableWriteMessage: "ScreenshotOne returned an unparseable response.",
      },
      invalidResponse: {
        code: "screenshotone_invalid_response",
        message: "ScreenshotOne returned invalid JSON.",
      },
      httpError: screenshotOneHttpError,
    },
  });

  const { token: accessKey } = extractBearerAuthorization(headers, {
    code: "screenshotone_credential_missing",
    message: "ScreenshotOne Access Key is missing or invalid.",
  });

  function sanitize(value: unknown): unknown {
    return transport.sanitize(redactKey(value, accessKey));
  }

  async function probe() {
    const { body } = await transport.send({ path: "/usage", method: "GET" });
    const usage = parseUsageResponse(body);
    return sanitize({
      connected: true,
      total: usage.total,
      available: usage.available,
      used: usage.used,
    }) as Record<string, unknown>;
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as ScreenshotOneToolName) {
      case "screenshotone_get_usage": {
        assertAllowedKeys(args, []);
        const { body } = await transport.send({ path: "/usage", method: "GET" });
        return sanitize(parseUsageResponse(body));
      }

      case "screenshotone_take": {
        assertAllowedKeys(args, [
          "url",
          "format",
          "full_page",
          "viewport_width",
          "viewport_height",
          "device_scale_factor",
          "dark_mode",
          "block_ads",
          "block_cookie_banners",
          "delay",
          "metadata_image_size",
          "metadata_page_title",
          "metadata_open_graph",
          "metadata_icon",
          "metadata_fonts",
          "metadata_content",
        ]);
        const url = requiredPublicHttpUrl(args, "url");
        const format = optionalEnum(args, "format", SCREENSHOT_FORMATS) ?? "png";
        const fullPage = optionalBool(args, "full_page");
        const viewportWidth = optionalInt(args, "viewport_width", 100, 4096);
        const viewportHeight = optionalInt(args, "viewport_height", 100, 4096);
        const deviceScaleFactor = optionalInt(args, "device_scale_factor", 1, 3);
        const darkMode = optionalBool(args, "dark_mode");
        const blockAds = optionalBool(args, "block_ads");
        const blockCookieBanners = optionalBool(args, "block_cookie_banners");
        const delay = optionalInt(args, "delay", 0, 15);
        const metadataImageSize = optionalBool(args, "metadata_image_size") ?? true;
        const metadataPageTitle = optionalBool(args, "metadata_page_title") ?? true;
        const metadataOpenGraph = optionalBool(args, "metadata_open_graph");
        const metadataIcon = optionalBool(args, "metadata_icon");
        const metadataFonts = optionalBool(args, "metadata_fonts");
        const metadataContent = optionalBool(args, "metadata_content");

        const query: Record<string, unknown> = {
          url,
          format,
          response_type: "json",
          metadata_image_size: metadataImageSize,
          metadata_page_title: metadataPageTitle,
        };
        if (fullPage !== undefined) query.full_page = fullPage;
        if (viewportWidth !== undefined) query.viewport_width = viewportWidth;
        if (viewportHeight !== undefined) query.viewport_height = viewportHeight;
        if (deviceScaleFactor !== undefined) query.device_scale_factor = deviceScaleFactor;
        if (darkMode !== undefined) query.dark_mode = darkMode;
        if (blockAds !== undefined) query.block_ads = blockAds;
        if (blockCookieBanners !== undefined) query.block_cookie_banners = blockCookieBanners;
        if (delay !== undefined) query.delay = delay;
        if (metadataOpenGraph !== undefined) query.metadata_open_graph = metadataOpenGraph;
        if (metadataIcon !== undefined) query.metadata_icon = metadataIcon;
        if (metadataFonts !== undefined) query.metadata_fonts = metadataFonts;
        if (metadataContent !== undefined) query.metadata_content = metadataContent;

        const { body } = await transport.send({ path: "/take", method: "GET", query });
        return sanitize(parseTakeResponse(body));
      }

      case "screenshotone_extract_md": {
        assertAllowedKeys(args, [
          "url",
          "block_ads",
          "block_cookie_banners",
          "delay",
          "metadata_page_title",
          "metadata_open_graph",
          "metadata_icon",
        ]);
        const url = requiredPublicHttpUrl(args, "url");
        const blockAds = optionalBool(args, "block_ads");
        const blockCookieBanners = optionalBool(args, "block_cookie_banners");
        const delay = optionalInt(args, "delay", 0, 15);
        const metadataPageTitle = optionalBool(args, "metadata_page_title") ?? true;
        const metadataOpenGraph = optionalBool(args, "metadata_open_graph");
        const metadataIcon = optionalBool(args, "metadata_icon");

        const query: Record<string, unknown> = {
          url,
          format: "markdown",
          response_type: "json",
          metadata_page_title: metadataPageTitle,
        };
        if (blockAds !== undefined) query.block_ads = blockAds;
        if (blockCookieBanners !== undefined) query.block_cookie_banners = blockCookieBanners;
        if (delay !== undefined) query.delay = delay;
        if (metadataOpenGraph !== undefined) query.metadata_open_graph = metadataOpenGraph;
        if (metadataIcon !== undefined) query.metadata_icon = metadataIcon;

        const { body } = await transport.send({ path: "/take", method: "GET", query });
        return sanitize(parseTakeResponse(body));
      }

      default:
        throw new HttpError(404, `Unknown ScreenshotOne tool: ${name}`, {
          code: "screenshotone_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}

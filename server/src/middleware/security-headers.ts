import type { OutgoingHttpHeader, OutgoingHttpHeaders } from "node:http";
import type { Express, Request, RequestHandler, Response } from "express";

export const BASELINE_PERMISSIONS_POLICY =
  "accelerometer=(), bluetooth=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(self), midi=(), payment=(), serial=(), usb=(), xr-spatial-tracking=()";

export const STRICT_TRANSPORT_SECURITY_VALUE =
  "max-age=31536000; includeSubDomains";

export const API_DEFAULT_CACHE_CONTROL = "private, no-store";

export const API_JSON_CONTENT_SECURITY_POLICY =
  "default-src 'none'; frame-ancestors 'none'";

const kApiHeadersPatched = Symbol("paperclip.apiDefaultSecurityHeadersPatched");

type ExplicitWriteHeadHeaders =
  | OutgoingHttpHeaders
  | OutgoingHttpHeader[]
  | undefined;

function isHttpsPublicUrlConfigured(env: NodeJS.ProcessEnv): boolean {
  const publicUrl = env.PAPERCLIP_PUBLIC_URL?.trim().toLowerCase();
  return Boolean(publicUrl && publicUrl.startsWith("https://"));
}

function isTrustedHttpsRequest(req: Request, env: NodeJS.ProcessEnv): boolean {
  if (req.secure || req.protocol?.toLowerCase() === "https") {
    return true;
  }
  return isHttpsPublicUrlConfigured(env);
}

function findExplicitHeaderValue(
  headers: ExplicitWriteHeadHeaders,
  lowerName: string,
): unknown {
  if (!headers) return undefined;
  if (Array.isArray(headers)) {
    // Node `writeHead` accepts either `[k, v, k2, v2]` or `[[k, v], ...]`.
    for (let i = 0; i < headers.length; i += 1) {
      const entry = headers[i];
      if (Array.isArray(entry) && entry.length >= 2) {
        if (String(entry[0]).toLowerCase() === lowerName) {
          return entry[1];
        }
      } else if (typeof entry === "string" && i + 1 < headers.length) {
        if (entry.toLowerCase() === lowerName) {
          return headers[i + 1];
        }
        i += 1;
      }
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function hasHeaderCaseInsensitive(
  res: Response,
  explicitHeaders: ExplicitWriteHeadHeaders,
  lowerName: string,
): boolean {
  if (res.hasHeader(lowerName)) return true;
  return findExplicitHeaderValue(explicitHeaders, lowerName) !== undefined;
}

function getHeaderCaseInsensitive(
  res: Response,
  explicitHeaders: ExplicitWriteHeadHeaders,
  lowerName: string,
): unknown {
  const explicit = findExplicitHeaderValue(explicitHeaders, lowerName);
  if (explicit !== undefined) return explicit;
  return res.getHeader(lowerName);
}

function isJsonContentType(value: unknown): boolean {
  const raw = Array.isArray(value) ? value.join(",") : String(value ?? "");
  const lower = raw.toLowerCase();
  return lower.includes("application/json") || lower.includes("+json");
}

export interface BaselineSecurityHeadersOptions {
  env?: NodeJS.ProcessEnv;
}

export function baselineSecurityHeadersMiddleware(
  options: BaselineSecurityHeadersOptions = {},
): RequestHandler {
  const getEnv = () => options.env ?? process.env;
  return (req, res, next) => {
    res.setHeader("X-Paperclip-Response", "tenant");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", BASELINE_PERMISSIONS_POLICY);
    if (isTrustedHttpsRequest(req, getEnv())) {
      res.setHeader("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY_VALUE);
    }
    next();
  };
}

export function applyBaselineSecurityHeaders(
  app: Pick<Express, "disable" | "use">,
  options: BaselineSecurityHeadersOptions = {},
): void {
  app.disable("x-powered-by");
  app.use(baselineSecurityHeadersMiddleware(options));
}

export function apiDefaultSecurityHeadersMiddleware(): RequestHandler {
  return (_req, res, next) => {
    const marked = res as Response & { [kApiHeadersPatched]?: boolean };
    if (marked[kApiHeadersPatched]) {
      next();
      return;
    }
    marked[kApiHeadersPatched] = true;

    const originalWriteHead = res.writeHead;
    res.writeHead = function patchedApiWriteHead(
      this: Response,
      _statusCode: number,
      statusMessageOrHeaders?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
      maybeHeaders?: OutgoingHttpHeaders | OutgoingHttpHeader[],
    ) {
      if (!this.headersSent) {
        const explicitHeaders: ExplicitWriteHeadHeaders =
          typeof statusMessageOrHeaders === "object" &&
          statusMessageOrHeaders !== null
            ? statusMessageOrHeaders
            : maybeHeaders;

        if (!hasHeaderCaseInsensitive(this, explicitHeaders, "cache-control")) {
          this.setHeader("Cache-Control", API_DEFAULT_CACHE_CONTROL);
        }

        const contentType = getHeaderCaseInsensitive(
          this,
          explicitHeaders,
          "content-type",
        );
        if (
          isJsonContentType(contentType) &&
          !hasHeaderCaseInsensitive(
            this,
            explicitHeaders,
            "content-security-policy",
          )
        ) {
          this.setHeader(
            "Content-Security-Policy",
            API_JSON_CONTENT_SECURITY_POLICY,
          );
        }
      }
      return originalWriteHead.apply(
        this,
        arguments as unknown as Parameters<typeof originalWriteHead>,
      );
    } as typeof res.writeHead;

    next();
  };
}

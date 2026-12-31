import { createHash } from "node:crypto";
import type { RequestHandler } from "express";

function matchesEtag(header: string | undefined, etag: string) {
  if (!header) return false;
  const target = etag.replace(/^W\//i, "");
  return header.split(",").some((candidate) => {
    const normalized = candidate.trim();
    return normalized === "*" || normalized === etag || normalized.replace(/^W\//i, "") === target;
  });
}

export interface PrivateJsonEtagOptions {
  cacheControl?: string;
  weak?: boolean;
}

export function privateJsonEtag(options: PrivateJsonEtagOptions = {}): RequestHandler {
  const cacheControl = options.cacheControl ?? "private, must-revalidate";
  const weak = options.weak ?? false;
  const wrappedResponses = new WeakSet<object>();
  return (req, res, next) => {
    if (req.method !== "GET" || wrappedResponses.has(res)) {
      next();
      return;
    }
    wrappedResponses.add(res);

    const originalSend = res.send.bind(res);
    res.send = ((body: unknown) => {
      const contentType = res.getHeader("Content-Type");
      if (
        res.statusCode < 200
        || res.statusCode >= 300
        || typeof contentType !== "string"
        || !contentType.includes("application/json")
      ) return originalSend(body);
      const serialized = typeof body === "string" ? body : JSON.stringify(body);
      const digest = createHash("sha256").update(serialized).digest("base64url");
      const etag = weak ? `W/"${digest}"` : `"${digest}"`;
      res.setHeader("Cache-Control", cacheControl);
      res.setHeader("ETag", etag);
      if (matchesEtag(req.header("if-none-match"), etag)) {
        res.status(304).end();
        return res;
      }
      return originalSend(body);
    }) as typeof res.send;
    next();
  };
}

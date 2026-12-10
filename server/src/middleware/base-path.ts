import type { Server as HttpServer } from "node:http";

import type { RequestHandler } from "express";

import { resolveConfiguredBasePath } from "../base-path.js";

declare module "express-serve-static-core" {
  interface Request {
    paperclipBasePath?: string;
  }
}

export function stripBasePath(url: string, basePath: string): string | null {
  if (basePath === "") return url;
  if (!url.startsWith(basePath)) return null;

  const rest = url.slice(basePath.length);
  if (rest === "") return "/";
  if (rest.startsWith("/")) return rest;
  if (rest.startsWith("?") || rest.startsWith("#")) return `/${rest}`;

  return null;
}

export function prefixBasePath(path: string, basePath: string): string {
  if (basePath === "" || !path.startsWith("/") || path.startsWith("//")) return path;
  if (stripBasePath(path, basePath) !== null) return path;
  return `${basePath}${path}`;
}

export function paperclipCallbackUrl(path: string, baseUrl: string, basePath = resolveConfiguredBasePath()): string {
  return new URL(prefixBasePath(path, basePath), new URL(baseUrl).origin).toString();
}

export function basePathRewrite(basePath: string): RequestHandler {
  return (req, res, next) => {
    if (basePath === "" || req.paperclipBasePath !== undefined) {
      next();
      return;
    }

    const stripped = stripBasePath(req.url, basePath);
    if (stripped === null) {
      next();
      return;
    }

    req.paperclipBasePath = basePath;
    req.url = stripped;
    req.originalUrl = stripped;
    const location = res.location.bind(res);
    res.location = (url: string) => location(prefixBasePath(url, basePath));
    next();
  };
}

export function stripBasePathOnUpgrade(server: HttpServer, basePath: string): void {
  if (basePath === "") return;

  server.on("upgrade", (req) => {
    if (typeof req.url !== "string") return;
    const stripped = stripBasePath(req.url, basePath);
    if (stripped === null) return;
    (req as { paperclipBasePath?: string }).paperclipBasePath = basePath;
    req.url = stripped;
  });
}

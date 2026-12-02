import type { Server as HttpServer } from "node:http";

import type { RequestHandler } from "express";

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

export function basePathRewrite(basePath: string): RequestHandler {
  return (req, res, next) => {
    if (basePath === "" || req.paperclipBasePath !== undefined) {
      next();
      return;
    }

    const stripped = stripBasePath(req.url, basePath);
    if (stripped === null) {
      res.status(404).end();
      return;
    }

    req.paperclipBasePath = basePath;
    req.url = stripped;
    req.originalUrl = stripped;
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

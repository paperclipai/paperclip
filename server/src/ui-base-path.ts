import fs from "node:fs";
import path from "node:path";
import type { RequestHandler } from "express";

const BASE_PATH_BLOCK_START = "<!-- PAPERCLIP_BASE_PATH_START -->";
const BASE_PATH_BLOCK_END = "<!-- PAPERCLIP_BASE_PATH_END -->";
const ROOT_ABSOLUTE_ATTRIBUTE = /(\s(?:src|href)=")(\/[^"]*)"/g;

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function alreadyPrefixed(url: string, basePath: string): boolean {
  const end = url.search(/[?#]/);
  const pathname = end === -1 ? url : url.slice(0, end);
  if (!pathname.startsWith(basePath)) return false;
  const rest = pathname.slice(basePath.length);
  return rest === "" || rest.startsWith("/");
}

function withBasePath(url: string, basePath: string): string {
  if (!url.startsWith("/") || url.startsWith("//")) return url;
  if (alreadyPrefixed(url, basePath)) return url;
  return `${basePath}${url}`;
}

function prefixRootAbsoluteUrls(html: string, basePath: string): string {
  return html.replace(ROOT_ABSOLUTE_ATTRIBUTE, (match, attribute: string, url: string) => {
    const routed = withBasePath(url, basePath);
    return routed === url ? match : `${attribute}${routed}"`;
  });
}

function renderBasePathBlock(basePath: string): string {
  return [
    BASE_PATH_BLOCK_START,
    `<meta name="paperclip-base-path" content="${escapeHtmlAttribute(basePath)}" />`,
    BASE_PATH_BLOCK_END,
  ].join("\n");
}

function publishBasePath(html: string, basePath: string): string {
  const start = html.indexOf(BASE_PATH_BLOCK_START);
  if (start === -1) return html;
  const end = html.indexOf(BASE_PATH_BLOCK_END, start);
  if (end === -1) return html;
  return (
    html.slice(0, start)
    + renderBasePathBlock(basePath)
    + html.slice(end + BASE_PATH_BLOCK_END.length)
  );
}

export function applyBasePathToHtml(html: string, basePath: string): string {
  if (basePath === "") return html;
  return prefixRootAbsoluteUrls(publishBasePath(html, basePath), basePath);
}

export function applyBasePathToManifest(manifest: string, basePath: string): string {
  if (basePath === "") return manifest;

  const parsed = JSON.parse(manifest) as Record<string, unknown>;
  for (const key of ["id", "start_url", "scope"]) {
    if (typeof parsed[key] === "string") {
      parsed[key] = withBasePath(parsed[key] as string, basePath);
    }
  }
  for (const key of ["icons", "shortcuts", "screenshots"]) {
    const entries = parsed[key];
    if (!Array.isArray(entries)) continue;
    parsed[key] = entries.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const copy = { ...(entry as Record<string, unknown>) };
      for (const urlKey of ["src", "url"]) {
        if (typeof copy[urlKey] === "string") {
          copy[urlKey] = withBasePath(copy[urlKey] as string, basePath);
        }
      }
      return copy;
    });
  }
  return JSON.stringify(parsed, null, 2);
}

export function siteManifestHandler(directory: string, basePath: string): RequestHandler {
  return (_req, res, next) => {
    try {
      const manifest = fs.readFileSync(path.join(directory, "site.webmanifest"), "utf-8");
      res.type("application/manifest+json").set("Cache-Control", "no-cache")
        .send(applyBasePathToManifest(manifest, basePath));
    } catch (err) {
      next(err);
    }
  };
}

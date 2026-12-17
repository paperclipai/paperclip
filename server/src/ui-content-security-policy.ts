import { createHash, randomBytes } from "node:crypto";
import type { Response } from "express";
import { BROWSER_USE_LIVE_VIEW_ORIGIN } from "@paperclipai/shared";
import { resolveBrowserTracingConfig } from "./browser-tracing-config.js";
import { resolveSentryDsns } from "./sentry-dsn.js";

/**
 * Content-Security-Policy for the board UI's HTML shell.
 *
 * - Scripts: same-origin files, plus the shell's own inline scripts by hash.
 *   `blob:` is for plugin UI modules, which the plugin loader rewrites and
 *   imports from blob URLs created by the app's own scripts.
 * - Style elements: same-origin stylesheets, plus `<style>` elements carrying
 *   this response's nonce. Style attributes stay allowed: the UI and its
 *   libraries position elements with them.
 * - Images may come from any https origin: avatars, connector logos and
 *   Markdown images are hosted wherever their owners put them.
 * - Network: same origin, `wss:` for the voice media transport (its server
 *   address is assigned per call), and the browser error-reporting and
 *   performance-tracing endpoints.
 * - Frames: same origin (plugin pages, sandboxed previews) and the Browser
 *   Use live viewer.
 *
 * Operators extend the policy with `PAPERCLIP_UI_CSP_EXTRA_SOURCES`, written
 * like a policy (`connect-src https://a.example; img-src https://b.example`),
 * and choose `enforce` (default), `report-only` or `off` with
 * `PAPERCLIP_UI_CSP_MODE`. See doc/DEPLOYMENT-MODES.md.
 */

export type UiCspMode = "enforce" | "report-only" | "off";

const EXTENDABLE_DIRECTIVES = new Set([
  "connect-src",
  "font-src",
  "form-action",
  "frame-src",
  "img-src",
  "media-src",
  "script-src",
  "style-src",
  "worker-src",
]);

// A source expression: a host, scheme, keyword or hash. No separators that
// could end the directive or the header.
const SOURCE_EXPRESSION = /^(?:'[A-Za-z0-9+/=_-]+'|[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/[A-Za-z0-9*.\-[\]:]+(?:\/[A-Za-z0-9._~!$&()*+=:@%/-]*)?)?|\*\.[A-Za-z0-9.-]+(?::\d+)?|[A-Za-z0-9.-]+(?::\d+)?)$/;

export interface UiCspOptions {
  /** `<style>` nonce for this response. */
  nonce: string;
  /** Extra source expressions by directive, from configuration. */
  extraSources?: Readonly<Record<string, readonly string[]>>;
  /** Browser error-reporting DSN; its origin is added to connect-src. */
  sentryDsn?: string | null;
  /** Browser performance-tracing OTLP endpoint URL; its origin is added to connect-src. */
  browserTracesUrl?: string | null;
  /** Dev-server origins (Vite HMR websocket). */
  devConnectSources?: readonly string[];
}

export function resolveUiCspMode(env: NodeJS.ProcessEnv = process.env): UiCspMode {
  const value = env.PAPERCLIP_UI_CSP_MODE?.trim().toLowerCase();
  if (value === "off" || value === "report-only") return value;
  return "enforce";
}

/**
 * Parses `PAPERCLIP_UI_CSP_EXTRA_SOURCES`. Unknown directives and malformed
 * source expressions are dropped and reported through `onInvalid`, so a typo
 * cannot widen or break the policy.
 */
export function parseUiCspExtraSources(
  value: string | undefined,
  onInvalid: (entry: string) => void = () => {},
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  if (!value) return result;
  for (const rawDirective of value.split(";")) {
    const [name, ...sources] = rawDirective.trim().split(/\s+/).filter(Boolean);
    if (!name) continue;
    const directive = name.toLowerCase();
    if (!EXTENDABLE_DIRECTIVES.has(directive)) {
      onInvalid(rawDirective.trim());
      continue;
    }
    for (const source of sources) {
      if (!SOURCE_EXPRESSION.test(source) || /^'unsafe-/i.test(source)) {
        onInvalid(`${directive} ${source}`);
        continue;
      }
      (result[directive] ??= []).push(source);
    }
  }
  return result;
}

/** `'sha256-…'` sources for every inline `<script>` in the document. */
export function inlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>();
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (const match of html.matchAll(scriptPattern)) {
    const attributes = match[1] ?? "";
    const body = match[2] ?? "";
    if (/\ssrc\s*=/i.test(attributes) || body.length === 0) continue;
    hashes.add(`'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
  }
  return [...hashes];
}

/** `'sha256-…'` sources for every inline `<style>` in the document. */
export function inlineStyleHashes(html: string): string[] {
  const hashes = new Set<string>();
  const stylePattern = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
  for (const match of html.matchAll(stylePattern)) {
    const body = match[1] ?? "";
    if (body.length === 0) continue;
    hashes.add(`'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
  }
  return [...hashes];
}

/**
 * Builds a locked-down Content-Security-Policy for standalone HTML documents
 * (such as OAuth callback outcome pages and link-preview cards) without
 * admitting `'unsafe-inline'` scripts or `<style>` blocks.
 */
export function buildStandaloneHtmlContentSecurityPolicy(
  html: string,
  options: {
    allowInlineStyleAttributes?: boolean;
    imgSources?: readonly string[];
  } = {},
): string {
  const scriptHashes = inlineScriptHashes(html);
  const styleHashes = inlineStyleHashes(html);
  const directives = [
    "default-src 'none'",
    `script-src ${scriptHashes.length > 0 ? scriptHashes.join(" ") : "'none'"}`,
    `style-src ${styleHashes.length > 0 ? styleHashes.join(" ") : "'none'"}`,
  ];
  if (options.allowInlineStyleAttributes) {
    directives.push("style-src-attr 'unsafe-inline'");
  }
  if (options.imgSources && options.imgSources.length > 0) {
    directives.push(`img-src ${options.imgSources.join(" ")}`);
  }
  directives.push("base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'");
  return directives.join("; ");
}

function originOf(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

export function buildUiContentSecurityPolicy(html: string, options: UiCspOptions): string {
  const extra = options.extraSources ?? {};
  const sentryOrigin = originOf(options.sentryDsn);
  const browserTracesOrigin = originOf(options.browserTracesUrl);
  const directive = (name: string, ...sources: Array<string | undefined | false>) => {
    const values = [...new Set([...sources.filter((s): s is string => Boolean(s)), ...(extra[name] ?? [])])];
    return `${name} ${values.join(" ")}`;
  };
  return [
    "default-src 'self'",
    directive("script-src", "'self'", "blob:", ...inlineScriptHashes(html)),
    directive("style-src", "'self'", `'nonce-${options.nonce}'`),
    "style-src-attr 'unsafe-inline'",
    directive("img-src", "'self'", "data:", "blob:", "https:"),
    directive("font-src", "'self'", "data:"),
    directive("media-src", "'self'", "data:", "blob:"),
    // registry.npmjs.org: the adapter manager reads public package versions.
    directive(
      "connect-src",
      "'self'",
      "wss:",
      "https://registry.npmjs.org",
      sentryOrigin,
      browserTracesOrigin,
      ...(options.devConnectSources ?? []),
    ),
    directive("frame-src", "'self'", BROWSER_USE_LIVE_VIEW_ORIGIN),
    directive("worker-src", "'self'", "blob:"),
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    directive("form-action", "'self'", "https://github.com"),
    "frame-ancestors 'self'",
  ].join("; ");
}

export function createUiCspNonce(): string {
  return randomBytes(16).toString("base64");
}

/** Exposes the nonce to the app (Vite's client and our own style injection). */
export function injectUiCspNonceMeta(html: string, nonce: string): string {
  const meta = `<meta property="csp-nonce" nonce="${nonce}" />`;
  const head = /<head\b[^>]*>/i.exec(html);
  if (!head) return `${meta}${html}`;
  const at = head.index + head[0].length;
  return `${html.slice(0, at)}\n    ${meta}${html.slice(at)}`;
}

let cachedExtra: { raw: string | undefined; parsed: Record<string, string[]> } | undefined;

function configuredExtraSources(env: NodeJS.ProcessEnv): Record<string, string[]> {
  const raw = env.PAPERCLIP_UI_CSP_EXTRA_SOURCES;
  if (!cachedExtra || cachedExtra.raw !== raw) {
    cachedExtra = {
      raw,
      parsed: parseUiCspExtraSources(raw, (entry) => {
        console.warn(`[paperclip] Ignoring invalid PAPERCLIP_UI_CSP_EXTRA_SOURCES entry: ${entry}`);
      }),
    };
  }
  return cachedExtra.parsed;
}

/**
 * Sets the policy header for an HTML shell response and returns the HTML to
 * send (with the nonce meta tag when a policy applies).
 */
export function applyUiContentSecurityPolicy(
  res: Response,
  html: string,
  options: { devConnectSources?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): string {
  const env = options.env ?? process.env;
  const mode = resolveUiCspMode(env);
  if (mode === "off") return html;
  const nonce = createUiCspNonce();
  const withNonce = injectUiCspNonceMeta(html, nonce);
  const policy = buildUiContentSecurityPolicy(withNonce, {
    nonce,
    extraSources: configuredExtraSources(env),
    sentryDsn: resolveSentryDsns(env).frontend,
    // Silent warning callback: `/api/auth/get-session` logs any invalid setting once.
    browserTracesUrl: resolveBrowserTracingConfig(env, () => {})?.tracesUrl,
    devConnectSources: options.devConnectSources,
  });
  res.setHeader(
    mode === "report-only" ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy",
    policy,
  );
  return withNonce;
}

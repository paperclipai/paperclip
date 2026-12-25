import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  applyUiContentSecurityPolicy,
  buildUiContentSecurityPolicy,
  inlineScriptHashes,
  injectUiCspNonceMeta,
  parseUiCspConnectOrigins,
  parseUiCspExtraSources,
  resolveUiCspMode,
} from "../ui-content-security-policy.js";

const SHELL = `<!doctype html><html><head><title>Paperclip</title><script>window.theme = "dark";</script></head>
<body><div id="root"></div><script>console.log("guard")</script><script type="module" src="/assets/index.js"></script></body></html>`;
const CLOUD_ENV = { PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token" };
const HONEYCOMB_INGEST_KEY = "hcaik_" + "0".repeat(58);

function sha(body: string) {
  return `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`;
}

function directives(policy: string): Map<string, string[]> {
  return new Map(policy.split(";").map((part) => {
    const [name, ...sources] = part.trim().split(/\s+/);
    return [name!, sources];
  }));
}

function shellApp(env: NodeJS.ProcessEnv) {
  const app = express();
  app.get(/.*/, (_req, res) => {
    const html = applyUiContentSecurityPolicy(res, SHELL, { env });
    res.status(200).type("html").send(html);
  });
  return app;
}

describe("board UI Content-Security-Policy", () => {
  it("admits only same-origin scripts and the shell's own inline scripts by hash", () => {
    expect(inlineScriptHashes(SHELL)).toEqual([sha('window.theme = "dark";'), sha('console.log("guard")')]);
    const policy = directives(buildUiContentSecurityPolicy(SHELL, { nonce: "abc" }));
    expect(policy.get("script-src")).toEqual(["'self'", "blob:", sha('window.theme = "dark";'), sha('console.log("guard")')]);
    expect(policy.get("style-src")).toEqual(["'self'", "'nonce-abc'"]);
    expect(policy.get("object-src")).toEqual(["'none'"]);
    expect(policy.get("base-uri")).toEqual(["'self'"]);
    expect(policy.get("frame-ancestors")).toEqual(["'self'"]);
    expect(policy.get("form-action")).toEqual(["'self'", "https://github.com"]);
    for (const [name, sources] of policy) {
      if (name === "style-src-attr") continue;
      expect(sources, name).not.toContain("'unsafe-inline'");
      expect(sources, name).not.toContain("'unsafe-eval'");
      expect(sources, name).not.toContain("*");
    }
    // Scheme-wide network sources are limited to images and websocket media.
    for (const name of ["script-src", "style-src", "connect-src", "frame-src", "form-action", "font-src"]) {
      expect(policy.get(name), name).not.toContain("https:");
      expect(policy.get(name), name).not.toContain("http:");
    }
  });

  it("adds the browser error-reporting origin without its key", () => {
    const policy = directives(buildUiContentSecurityPolicy(SHELL, { nonce: "n", sentryDsn: "https://public@o1.ingest.example.io/42" }));
    expect(policy.get("connect-src")).toEqual(["'self'", "wss:", "https://registry.npmjs.org", "https://o1.ingest.example.io"]);
  });

  it("adds the browser performance-tracing origin without its OTLP path", () => {
    const policy = directives(
      buildUiContentSecurityPolicy(SHELL, {
        nonce: "n",
        sentryDsn: "https://public@o1.ingest.example.io/42",
        browserTracesUrl: "https://api.honeycomb.io/v1/traces",
      }),
    );
    expect(policy.get("connect-src")).toEqual([
      "'self'",
      "wss:",
      "https://registry.npmjs.org",
      "https://o1.ingest.example.io",
      "https://api.honeycomb.io",
    ]);
  });

  it("does not automatically widen connect-src from retired PAPERCLIP_BROWSER_TRACES_* env vars", async () => {
    const response = await request(shellApp({
      ...CLOUD_ENV,
      PAPERCLIP_BROWSER_TRACES_ENDPOINT: "https://api.honeycomb.io",
      PAPERCLIP_BROWSER_TRACES_INGEST_KEY: HONEYCOMB_INGEST_KEY,
    })).get("/");
    const policy = directives(response.headers["content-security-policy"] as string);
    expect(policy.get("connect-src")).toEqual(["'self'", "wss:", "https://registry.npmjs.org"]);
  });

  it("accepts operator sources for known directives only", () => {
    const invalid: string[] = [];
    const extra = parseUiCspExtraSources(
      "connect-src https://api.example.com wss://rt.example.com; frame-ancestors *; img-src 'unsafe-inline' https://cdn.example.com; script-src evil;x",
      (entry) => invalid.push(entry),
    );
    expect(extra).toEqual({
      "connect-src": ["https://api.example.com", "wss://rt.example.com"],
      "img-src": ["https://cdn.example.com"],
      "script-src": ["evil"],
    });
    expect(invalid).toEqual(["frame-ancestors *", "img-src 'unsafe-inline'", "x"]);
    const policy = directives(buildUiContentSecurityPolicy(SHELL, { nonce: "n", extraSources: extra }));
    expect(policy.get("connect-src")).toEqual(["'self'", "wss:", "https://registry.npmjs.org", "https://api.example.com", "wss://rt.example.com"]);
  });

  it("publishes the nonce to the app in the document head", () => {
    expect(injectUiCspNonceMeta("<html><head><title>x</title></head></html>", "N1")).toContain(
      `<head>\n    <meta property="csp-nonce" nonce="N1" /><title>`,
    );
  });

  it("sends an enforced policy with a fresh nonce on every shell response", async () => {
    const app = shellApp({});
    const first = await request(app).get("/CSP/issues");
    const second = await request(app).get("/");
    expect(first.headers["content-security-policy-report-only"]).toBeUndefined();
    const policy = first.headers["content-security-policy"] as string;
    const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
    expect(nonce).toBeTruthy();
    expect(first.text).toContain(`<meta property="csp-nonce" nonce="${nonce}" />`);
    expect(second.headers["content-security-policy"]).not.toContain(`'nonce-${nonce}'`);
  });

  it("supports report-only and off for operators", async () => {
    expect(resolveUiCspMode({})).toBe("enforce");
    expect(resolveUiCspMode({ PAPERCLIP_UI_CSP_MODE: "bogus" })).toBe("enforce");
    const reportOnly = await request(shellApp({ PAPERCLIP_UI_CSP_MODE: "report-only" })).get("/");
    expect(reportOnly.headers["content-security-policy"]).toBeUndefined();
    expect(reportOnly.headers["content-security-policy-report-only"]).toContain("script-src 'self'");
    const off = await request(shellApp({ PAPERCLIP_UI_CSP_MODE: "off" })).get("/");
    expect(off.headers["content-security-policy"]).toBeUndefined();
    expect(off.text).toBe(SHELL);
  });

  it("parses valid http(s) connect-src origins and rejects invalid origins safely", () => {
    const invalid: string[] = [];
    const parsed = parseUiCspConnectOrigins(
      "https://o1.ingest.example.io, http://localhost:4318/ https://o1.ingest.example.io * https: javascript:alert(1) ftp://files.example.com 'unsafe-inline' https://user:secret@o2.ingest.example.io https://api.example.com/v1/traces https://api.example.com?token=secret https://api.example.com#hash https://a.example;script-src not-a-url",
      (entry) => invalid.push(entry),
    );
    expect(parsed).toEqual(["https://o1.ingest.example.io", "http://localhost:4318"]);
    expect(invalid).toEqual([
      "*",
      "https:",
      "javascript:alert(1)",
      "ftp://files.example.com",
      "'unsafe-inline'",
      "https://user:secret@o2.ingest.example.io",
      "https://api.example.com/v1/traces",
      "https://api.example.com?token=secret",
      "https://api.example.com#hash",
      "https://a.example;script-src",
      "not-a-url",
    ]);
  });

  it("adds configured PAPERCLIP_UI_CSP_CONNECT_ORIGINS without Sentry DSN parsing and keeps Sentry fallback intact", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const genericOnly = await request(shellApp({
        PAPERCLIP_UI_CSP_CONNECT_ORIGINS: "https://telemetry.example.com, https://user:secret-key@bad.example.com https://ingest.example.io/",
      })).get("/");
      const genericPolicy = directives(genericOnly.headers["content-security-policy"] as string);
      expect(genericPolicy.get("connect-src")).toEqual([
        "'self'",
        "wss:",
        "https://registry.npmjs.org",
        "https://telemetry.example.com",
        "https://ingest.example.io",
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-key");

      const combined = await request(shellApp({
        PAPERCLIP_UI_CSP_CONNECT_ORIGINS: "https://o1.ingest.example.io https://telemetry.example.com",
        SENTRY_DSN_FRONTEND: "https://public@o1.ingest.example.io/42",
        PAPERCLIP_UI_CSP_EXTRA_SOURCES: "connect-src https://extra.example.com",
      })).get("/");
      const combinedPolicy = directives(combined.headers["content-security-policy"] as string);
      expect(combinedPolicy.get("connect-src")).toEqual([
        "'self'",
        "wss:",
        "https://registry.npmjs.org",
        "https://o1.ingest.example.io",
        "https://telemetry.example.com",
        "https://extra.example.com",
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("drops invalid connectOrigins passed directly to buildUiContentSecurityPolicy", () => {
    const policy = directives(buildUiContentSecurityPolicy(SHELL, {
      nonce: "n",
      connectOrigins: [
        "https://valid.example.com",
        "javascript:alert(1)",
        "*",
        "https://user@bad.example.com",
        "https://path.example.com/extra",
      ],
    }));
    expect(policy.get("connect-src")).toEqual([
      "'self'",
      "wss:",
      "https://registry.npmjs.org",
      "https://valid.example.com",
    ]);
  });
});

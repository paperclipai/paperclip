import { describe, expect, it } from "vitest";
import { stripSecretBearingUrlParts } from "../credential-names.js";
import { scrubSpanUrlAttributes, withUrlScrubbingExporter } from "../telemetry-url-scrub.js";

const URL_KEYS = ["http.url", "http.target", "url.full", "url.original", "url.path"] as const;

function referenceStripSecretBearingUrlParts(value: string): string {
  const suffixStart = value.search(/[?#]/);
  const withoutQueryOrFragment =
    (suffixStart === -1 ? value : value.slice(0, suffixStart)).replace(
      /(^|^[a-z][a-z\d+.-]*:\/\/[^/]*)(\/(?:(?:api\/)?invites\/(?![^/]+\/revoke(?:\/|$))|invite\/))[^/]+/i,
      "$1$2[REDACTED]",
    );
  try {
    const url = new URL(withoutQueryOrFragment);
    if (!url.username && !url.password) return withoutQueryOrFragment;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return withoutQueryOrFragment;
  }
}

function referenceScrub(attributes: Readonly<Record<string, unknown>>): Record<string, unknown> {
  let scrubbed: Record<string, unknown> | null = null;
  const edit = () => (scrubbed ??= { ...attributes });
  for (const key of URL_KEYS) {
    const value = attributes[key];
    if (typeof value !== "string") continue;
    const stripped = referenceStripSecretBearingUrlParts(value);
    if (stripped !== value) edit()[key] = stripped;
  }
  if ("url.query" in attributes) delete edit()["url.query"];
  return scrubbed ?? (attributes as Record<string, unknown>);
}

const URL_CORPUS = [
  "",
  "/",
  "/api/health",
  "/api/companies/c1/issues/i1",
  "https://tenant.example.test/api/companies/c1/issues",
  "https://tenant.example.test:8443/api/x",
  "/api/issues?limit=50",
  "/api/issues#section",
  "?",
  "#",
  "https://user:pass@provider.example.test/token",
  "https://user@provider.example.test/path",
  "HTTPS://U:P@HOST.example.test/",
  "http:\\\\user:pw@host.example.test\\path",
  "//user:pw@host.example.test/path",
  "mailto:someone@example.test",
  "https://host.example.test/a%40b",
  "/api/invites/abc123",
  "/API/INVITES/ABC123/accept",
  "/invites/abc/revoke",
  "/api/invites/abc/revoke/",
  "/invite/xyz",
  "https://tenant.example.test/Invite/token-canary",
  "https://tenant.example.test/api/invites/tok?x=1",
  "/api/invitesx/abc",
  "/reinvite/abc",
  "https://tenant.example.test/プロジェクト/課題",
  "not a url at all",
  "ftp://user:pw@files.example.test/file",
  "https://[::1]:3100/api/health",
];

describe("span URL attribute scrubbing", () => {
  it("reduces URL attributes to origin and path", () => {
    const scrubbed = scrubSpanUrlAttributes({
      "http.target": "/api/tools/oauth/callback?code=code-canary&state=state-canary",
      "http.url": "https://tenant.example.test/api/tools/oauth/callback?code=code-canary#frag",
      "url.full": "https://user:pass-canary@provider.example.test/token?access_token=token-canary",
      "url.query": "code=code-canary",
      "http.method": "GET",
    });
    expect(JSON.stringify(scrubbed)).not.toMatch(/canary/);
    expect(scrubbed["http.target"]).toBe("/api/tools/oauth/callback");
    expect(scrubbed["http.url"]).toBe("https://tenant.example.test/api/tools/oauth/callback");
    expect(scrubbed).not.toHaveProperty("url.query");
    expect(scrubbed["http.method"]).toBe("GET");
  });

  it("returns the original attributes when nothing needs scrubbing", () => {
    const attributes = { "http.target": "/api/health", "http.method": "GET" };
    expect(scrubSpanUrlAttributes(attributes)).toBe(attributes);
  });

  it("matches the unconditional scrubber for every URL attribute key across tricky inputs", () => {
    for (const key of URL_KEYS) {
      for (const value of URL_CORPUS) {
        const attributes = { [key]: value, "http.method": "GET" };
        const expected = referenceScrub(attributes);
        const actual = scrubSpanUrlAttributes(attributes);
        expect(actual, `${key}=${JSON.stringify(value)}`).toEqual(expected);
        expect(actual === attributes, `${key}=${JSON.stringify(value)} identity`).toBe(expected === attributes);
      }
    }
  });

  it("matches the unconditional scrubber when several URL keys and url.query appear together", () => {
    for (let i = 0; i < URL_CORPUS.length; i++) {
      const attributes: Record<string, unknown> = {
        "http.url": URL_CORPUS[i],
        "http.target": URL_CORPUS[(i + 7) % URL_CORPUS.length],
        "url.full": URL_CORPUS[(i + 13) % URL_CORPUS.length],
        "url.path": 42,
        "db.statement": "select 1",
      };
      if (i % 3 === 0) attributes["url.query"] = "code=canary";
      const expected = referenceScrub(attributes);
      const actual = scrubSpanUrlAttributes(attributes);
      expect(actual).toEqual(expected);
      expect(actual === attributes).toBe(expected === attributes);
    }
  });

  it("keeps stripSecretBearingUrlParts identical to the unconditional URL parser across tricky inputs", () => {
    for (const value of URL_CORPUS) {
      for (const suffix of ["", "?code=canary", "#frag", "?a=1#b"]) {
        const input = `${value}${suffix}`;
        expect(stripSecretBearingUrlParts(input), JSON.stringify(input)).toBe(referenceStripSecretBearingUrlParts(input));
      }
    }
  });

  it("removes url.query even when it is the only URL-shaped attribute", () => {
    const attributes = { "url.query": "", "http.method": "GET" };
    const scrubbed = scrubSpanUrlAttributes(attributes);
    expect(scrubbed).not.toBe(attributes);
    expect(scrubbed).toEqual({ "http.method": "GET" });
    expect(attributes).toHaveProperty("url.query");
  });

  it("exports scrubbed span views without changing the recorded spans", async () => {
    const exported: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const inner = {
      export(spans: Array<{ name: string; attributes: Record<string, unknown> }>, done: (result: unknown) => void) {
        exported.push(...spans);
        done({ code: 0 });
      },
      shutdownCalls: 0,
      async shutdown() { this.shutdownCalls += 1; },
    };
    const exporter = withUrlScrubbingExporter(inner);
    const span = { name: "GET", attributes: { "http.target": "/api/tools/oauth/cloud-connector/callback?state=s&claim_id=claim-canary" } };
    await new Promise((resolve) => exporter.export([span], resolve));
    expect(exported[0]?.name).toBe("GET");
    expect(exported[0]?.attributes["http.target"]).toBe("/api/tools/oauth/cloud-connector/callback");
    expect(span.attributes["http.target"]).toContain("claim-canary");
    await exporter.shutdown();
    expect(inner.shutdownCalls).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import { scrubSpanUrlAttributes, withUrlScrubbingExporter } from "../telemetry-url-scrub.js";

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

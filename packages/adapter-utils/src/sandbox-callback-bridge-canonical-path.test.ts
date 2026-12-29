import { describe, expect, it } from "vitest";
import { authorizeSandboxCallbackBridgeRequestWithRoutes } from "./sandbox-callback-bridge.js";

describe("sandbox callback bridge path canonicalization", () => {
  const routes = [
    { method: "GET", path: /^\/api\/companies\/[^/]+\/issues$/ },
    { method: "PATCH", path: /^\/api\/issues\/[^/]+$/ },
  ] as const;

  it("rejects traversal, backslash, encoded slash, scheme override, and query/fragment smuggling", () => {
    const bypasses = [
      "/api/issues/123/../../agents/self",
      "/api/issues/123/..%2f..%2fagents/self",
      "/api/issues/123/%2e%2e/%2e%2e/agents/self",
      "/api/issues/123\\..\\..\\agents\\self",
      "//attacker.example/api/issues/123",
      "/api/issues/123?foo=bar",
      "/api/issues/123#fragment",
      "/api/issues/123%00",
    ];
    for (const path of bypasses) {
      const denial = authorizeSandboxCallbackBridgeRequestWithRoutes(
        { method: "PATCH", path },
        routes,
      );
      expect(denial, `expected denial for ${path}`).not.toBeNull();
    }
  });

  it("allows clean canonical origin-form paths matching an allowlisted route", () => {
    expect(
      authorizeSandboxCallbackBridgeRequestWithRoutes(
        { method: "PATCH", path: "/api/issues/issue-123" },
        routes,
      ),
    ).toBeNull();
  });
});

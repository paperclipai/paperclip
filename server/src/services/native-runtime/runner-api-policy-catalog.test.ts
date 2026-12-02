import { describe, expect, it, vi } from "vitest";
import { buildRunnerApiCatalog } from "./runner-api-catalog.js";

// Supply a small real OpenAPI document; no routes or provider packs need loading.
vi.mock("../../routes/openapi.js", () => ({ buildOpenApiDocument: () => ({ paths: {} }) }));
vi.mock("../../vendor/paperclip-runner/index.js", () => ({ CAPABILITY_SEMANTIC_TOOL_CATALOG: [] }));

describe("runner API policy catalog guidance", () => {
  it("documents denials while preserving ordinary metadata routes", () => {
    const catalog = buildRunnerApiCatalog({ paths: {
      "/api/agents/me/secrets/{key}/value": { post: {} },
      "/api/agents/me/secrets": { get: {} },
      "/api/issues/{id}/checkout": { post: {} },
    } });
    const secret = catalog.find(x => x.path.endsWith("/value"))!;
    expect(secret.runnerRestrictions?.join(" ")).toContain("cannot return secret values");
    expect(catalog.find(x => x.path.endsWith("/checkout"))!.runnerRestrictions?.join(" ")).toContain("execution-control");
    const metadata = catalog.find(x => x.path.endsWith("/secrets"))!;
    expect(metadata.transport).toBe("rest");
    expect(metadata.runnerRestrictions?.join(" ")).not.toContain("cannot return secret values");
  });
});

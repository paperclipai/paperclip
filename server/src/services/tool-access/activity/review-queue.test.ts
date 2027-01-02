import { describe, expect, it } from "vitest";
import { aiConnectionRouterSlug } from "@paperclipai/shared";
import { resolveReviewBrandKey } from "./review-queue.js";

describe("resolveReviewBrandKey", () => {
  it("prefers application metadata sourceTemplateKey / galleryKey over connection config", () => {
    expect(
      resolveReviewBrandKey(
        { config: { sourceTemplateKey: "slack" }, transportConfig: null },
        { applicationKey: "app-gallery:linear:abc", metadata: { sourceTemplateKey: "github" }, name: "Custom Bot" },
      ),
    ).toBe("github");
  });

  it("extracts slug from app-gallery applicationKey and skips generic link key", () => {
    expect(
      resolveReviewBrandKey(
        { config: null, transportConfig: null },
        { applicationKey: "app-gallery:notion:workspace-1", metadata: null, name: "Workspace Notion" },
      ),
    ).toBe("notion");

    expect(
      resolveReviewBrandKey(
        { config: { sourceTemplateKey: "buffer" }, transportConfig: null },
        { applicationKey: "app-gallery:link:custom-mcp", metadata: null, name: "Buffer for the organization" },
      ),
    ).toBe("buffer");
  });

  it("maps plugin ai-router applicationKey and falls back to application name", () => {
    expect(
      resolveReviewBrandKey(
        { config: null, transportConfig: null },
        { applicationKey: "plugin:openrouter:ai-router", metadata: null, name: "OpenRouter" },
      ),
    ).toBe(aiConnectionRouterSlug("openrouter"));

    expect(
      resolveReviewBrandKey(
        undefined,
        { applicationKey: null, metadata: null, name: "Internal Billing" },
      ),
    ).toBe("Internal Billing");

    expect(resolveReviewBrandKey(undefined, undefined)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { targetsSliteIntegration } from "./slite-integration.js";

describe("Slite integration routing", () => {
  it("matches direct Slite connections", () => {
    expect(targetsSliteIntegration("app-gallery:slite", null, "read_note", {})).toBe(true);
    expect(targetsSliteIntegration(null, null, "SLITE_READ_NOTE", {})).toBe(true);
  });

  it("matches Slite in a Composio batch or account action", () => {
    expect(targetsSliteIntegration(null, "composio", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "LINEAR_LIST_ISSUES" }, { tool_slug: "SLITE_READ_NOTE" }],
    })).toBe(true);
    expect(targetsSliteIntegration(null, "composio", "COMPOSIO_MANAGE_CONNECTIONS", {
      toolkits: [{ name: "slite", action: "add" }],
    })).toBe(true);
  });

  it("leaves unrelated tools and text mentioning Slite alone", () => {
    expect(targetsSliteIntegration(null, "composio", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "LINEAR_CREATE_ISSUE", arguments: { title: "Slite migration" } }],
    })).toBe(false);
    expect(targetsSliteIntegration(null, "composio", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [null, "SLITE_READ_NOTE"],
    })).toBe(false);
  });
});

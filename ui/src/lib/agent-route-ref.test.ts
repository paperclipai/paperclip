import { describe, expect, it } from "vitest";
import { agentRouteRef, agentUrl } from "./utils";

describe("agentRouteRef", () => {
  it("links an agent whose key matches an agents page by its id", () => {
    for (const urlKey of ["groups", "new", "all", "paused"]) {
      expect(agentRouteRef({ id: "agent-1", urlKey, name: urlKey })).toBe("agent-1");
    }
    expect(agentUrl({ id: "agent-2", urlKey: null, name: "Groups" })).toBe("/agents/agent-2");
  });

  it("keeps the readable key for other agents", () => {
    expect(agentUrl({ id: "agent-3", urlKey: "release-bot", name: "Release bot" })).toBe("/agents/release-bot");
  });
});

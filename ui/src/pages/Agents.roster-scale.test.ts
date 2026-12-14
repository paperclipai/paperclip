import type { Agent } from "@paperclipai/shared";
import { describe, expect, it, vi } from "vitest";
import { buildAgentRosterIndex, emptyAgentRosterFilters, matchesAgentRosterFilters } from "@/lib/agent-roster-filters";
import { filterAgents } from "./Agents";

function makeAgents(count: number): Agent[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `agent-${index}`,
    companyId: "company-1",
    name: `Worker ${String(index).padStart(4, "0")}`,
    urlKey: `worker-${index}`,
    role: index % 2 === 0 ? "engineer" : "researcher",
    title: index % 5 === 0 ? "Terminated Specialist" : "Active Worker",
    status: index % 5 === 0 ? "terminated" : "idle",
    lifecycleState: index % 5 === 0 ? "terminated" : "ready",
    adapterType: "claude_local",
    adapterConfig: { model: "claude-sonnet-4-6" },
    runtimeConfig: {},
    permissions: {},
    pauseReason: null,
  })) as unknown as Agent[];
}

describe("Agents large-roster filtering with showTerminated", () => {
  it("filters 500+ agents in linear bounded work when showTerminated toggles", () => {
    const roster = makeAgents(500);
    const builtInIds = new Set<string>();
    const originalLower = String.prototype.toLocaleLowerCase;
    let normalizeCalls = 0;
    const spy = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string, ...args) {
      normalizeCalls += 1;
      if (normalizeCalls > 5_000) {
        throw new Error(`Non-linear roster filtering detected (${normalizeCalls} calls)`);
      }
      return originalLower.apply(this, args as [locales?: string | string[]]);
    });

    try {
      const hidden = filterAgents(roster, "all", builtInIds, "worker", false);
      expect(hidden).toHaveLength(400);
      expect(hidden.every((agent) => agent.status !== "terminated")).toBe(true);

      const shown = filterAgents(roster, "all", builtInIds, "worker", true);
      expect(shown).toHaveLength(500);
      expect(shown.filter((agent) => agent.status === "terminated")).toHaveLength(100);

      const index = buildAgentRosterIndex(shown, undefined);
      const idleMatches = shown.filter((agent) =>
        matchesAgentRosterFilters(index.byAgentId.get(agent.id), { ...emptyAgentRosterFilters, status: "idle" }),
      );
      expect(idleMatches).toHaveLength(400);
      expect(normalizeCalls).toBeLessThanOrEqual(2_500);
    } finally {
      spy.mockRestore();
    }
  });
});

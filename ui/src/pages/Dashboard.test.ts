import type { Agent, CompactIssue, IssueSummary } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { derivePausedAgentBanner, recentTaskIndexRows, withTaskSummaries } from "./Dashboard";

function agent(overrides: Partial<Agent>): Agent {
  return {
    id: "agent-1",
    name: "Agent",
    status: "idle",
    pauseReason: null,
    ...overrides,
  } as unknown as Agent;
}

describe("derivePausedAgentBanner", () => {
  it("returns null with no agents loaded or an empty company", () => {
    expect(derivePausedAgentBanner(undefined)).toBeNull();
    expect(derivePausedAgentBanner([])).toBeNull();
  });

  it("prefers the imported banner and lists only import-paused agents", () => {
    const banner = derivePausedAgentBanner([
      agent({ id: "a", status: "paused", pauseReason: "import" }),
      agent({ id: "b", status: "paused", pauseReason: "manual" }),
      agent({ id: "c", status: "idle" }),
    ]);
    expect(banner).toEqual({ kind: "imported", pausedImportedAgentIds: ["a"] });
  });

  it("falls back to the all-paused banner when no import pauses exist", () => {
    const banner = derivePausedAgentBanner([
      agent({ id: "a", status: "paused", pauseReason: "manual" }),
      agent({ id: "b", status: "paused", pauseReason: "system" }),
    ]);
    expect(banner).toEqual({ kind: "all-paused" });
  });

  it("shows nothing while at least one agent can run and none are import-paused", () => {
    const banner = derivePausedAgentBanner([
      agent({ id: "a", status: "paused", pauseReason: "manual" }),
      agent({ id: "b", status: "idle" }),
    ]);
    expect(banner).toBeNull();
  });

  it("ignores unfinished onboarding setup drafts and terminated agents", () => {
    expect(
      derivePausedAgentBanner([
        agent({ id: "setup-1", status: "paused", pauseReason: "setup" }),
      ]),
    ).toBeNull();
    expect(
      derivePausedAgentBanner([
        agent({ id: "setup-1", status: "paused", pauseReason: "setup" }),
        agent({ id: "term-1", status: "terminated", pauseReason: null }),
      ]),
    ).toBeNull();
  });

  it("handles a large mixed-agent organization within a bounded linear property-read budget", () => {
    const TOTAL = 500;
    const MAX_READS = TOTAL * 6;
    let reads = 0;

    const rawAgents: Agent[] = Array.from({ length: TOTAL }, (_, index) => {
      if (index % 10 === 0) return agent({ id: `setup-${index}`, status: "paused", pauseReason: "setup" });
      if (index % 10 === 1) return agent({ id: `term-${index}`, status: "terminated", pauseReason: null });
      return agent({ id: `paused-${index}`, status: "paused", pauseReason: "manual" });
    });

    const countedAgents = rawAgents.map(
      (entry) =>
        new Proxy(entry, {
          get(target, prop, receiver) {
            reads += 1;
            if (reads > MAX_READS) {
              throw new Error(`derivePausedAgentBanner exceeded property read budget (${reads} > ${MAX_READS})`);
            }
            return Reflect.get(target, prop, receiver);
          },
        }),
    );

    expect(derivePausedAgentBanner(countedAgents)).toEqual({ kind: "all-paused" });
    expect(reads).toBeLessThanOrEqual(MAX_READS);
  });
});

describe("dashboard recent tasks from the task index", () => {
  const row = (id: string, updatedAt: string): CompactIssue =>
    ({ id, identifier: id.toUpperCase(), title: id, status: "blocked", updatedAt, assigneeAgentId: "agent-1" }) as unknown as CompactIssue;

  // RAM-3348: the server's `sortField: "updated"` page is already ordered by
  // canonical last activity (not the raw `updatedAt` column — see
  // `issue-updated-candidates.ts`), so this must trust that order instead of
  // re-deriving a different one from `updatedAt`. Re-deriving caused a task
  // the server's bounded page had already excluded to never resurface, even
  // though by raw `updatedAt` it looked "recent" — see the contract test
  // guarding this call site in `task-list-bounds.contract.test.ts`.
  it("takes the first ten rows of the server's already-ordered page, unchanged", () => {
    const rows = Array.from({ length: 14 }, (_, index) => row(`t${index}`, new Date(Date.UTC(2026, 10, 1 + index)).toISOString()));
    // Deliberately NOT sorted by updatedAt: row order here stands in for the
    // server's canonical-activity order, which does not always agree with it.
    const serverOrder = [rows[5]!, rows[0]!, rows[9]!, ...rows.slice(10), ...rows.slice(1, 5), ...rows.slice(6, 9)];
    expect(recentTaskIndexRows(serverOrder).map(issue => issue.id)).toEqual(
      serverOrder.slice(0, 10).map(issue => issue.id));
  });

  it("never returns more than the display limit even when the fetched page is larger", () => {
    const rows = Array.from({ length: 20 }, (_, index) => row(`t${index}`, new Date(Date.UTC(2026, 10, 1 + index)).toISOString()));
    expect(recentTaskIndexRows(rows)).toHaveLength(10);
    expect(recentTaskIndexRows(rows).map(issue => issue.id)).toEqual(rows.slice(0, 10).map(issue => issue.id));
  });

  it("takes the status glyph fields from the task summary and the rest from the index row", () => {
    const summary = { id: "t1", displayStatus: "in_queue", externalConversationState: "waiting",
      blockerAttention: { state: "covered" } } as unknown as IssueSummary;
    const [merged] = withTaskSummaries([row("t1", "2026-11-01T00:00:00.000Z")], [summary]);
    expect(merged).toMatchObject({ id: "t1", title: "t1", assigneeAgentId: "agent-1", displayStatus: "in_queue",
      externalConversationState: "waiting", blockerAttention: { state: "covered" } });
    const [plain] = withTaskSummaries([row("t2", "2026-11-01T00:00:00.000Z")], undefined);
    expect(plain).not.toHaveProperty("displayStatus");
  });
});

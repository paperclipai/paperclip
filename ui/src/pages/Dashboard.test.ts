import type { Agent, AttentionItem, CompactIssue } from "@paperclipai/shared";
import type { LiveRunForIssue } from "../api/heartbeats";
import { describe, expect, it } from "vitest";
import { derivePausedAgentBanner, doneTodayCount, needsYouItems, recentlyDoneTasks, workingRuns } from "./Dashboard";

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
});

describe("home working now", () => {
  const run = (id: string, status: string, startedAt: string) =>
    ({ id, status, startedAt, createdAt: startedAt }) as unknown as LiveRunForIssue;

  it("keeps running and queued runs, running first, newest first", () => {
    const rows = workingRuns([
      run("q1", "queued", "2026-11-30T10:00:00Z"),
      run("r1", "running", "2026-11-30T09:00:00Z"),
      run("done", "succeeded", "2026-11-30T11:00:00Z"),
      run("r2", "running", "2026-11-30T10:30:00Z"),
    ]);
    expect(rows.map(row => row.id)).toEqual(["r2", "r1", "q1"]);
  });
});

describe("home needs you", () => {
  const item = (id: string, overrides: Partial<AttentionItem> = {}) =>
    ({ id, dismissal: null, obligationLeadId: null, ...overrides }) as unknown as AttentionItem;

  it("drops hidden cards and folded evidence, keeps leads", () => {
    const rows = needsYouItems([
      item("lead", { obligationLeadId: "lead" }),
      item("evidence", { obligationLeadId: "lead" }),
      item("hidden", { dismissal: { isActive: true } as AttentionItem["dismissal"] }),
      item("plain"),
    ]);
    expect(rows.map(row => row.id)).toEqual(["lead", "plain"]);
    expect(needsYouItems(undefined)).toEqual([]);
  });
});

describe("home recently done", () => {
  const row = (id: string, status: string, completedAt: string | null, updatedAt = "2026-01-01T00:00:00Z") =>
    ({ id, status, completedAt, updatedAt }) as unknown as CompactIssue;

  it("keeps only done tasks, newest finish first, up to the limit", () => {
    const rows = Array.from({ length: 8 }, (_, index) => row(`d${index}`, "done", new Date(Date.UTC(2026, 10, 1 + index)).toISOString()));
    rows.push(row("open", "in_progress", null, "2026-12-01T00:00:00Z"));
    expect(recentlyDoneTasks(rows).map(issue => issue.id)).toEqual(["d7", "d6", "d5", "d4", "d3"]);
  });

  it("falls back to the update time when a done task has no finish time", () => {
    const rows = [row("a", "done", null, "2026-11-02T00:00:00Z"), row("b", "done", "2026-11-01T00:00:00Z")];
    expect(recentlyDoneTasks(rows).map(issue => issue.id)).toEqual(["a", "b"]);
  });

  it("counts tasks finished since local midnight", () => {
    const now = new Date(2026, 11, 1, 15, 0, 0);
    const rows = [
      row("today", "done", new Date(2026, 11, 1, 9, 0, 0).toISOString()),
      row("yesterday", "done", new Date(2026, 10, 30, 23, 0, 0).toISOString()),
      row("open", "todo", null, new Date(2026, 11, 1, 10, 0, 0).toISOString()),
    ];
    expect(doneTodayCount(rows, now)).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import { latestDashboardTasks } from "./recent-tasks";

describe("latestDashboardTasks", () => {
  it("returns the newest tasks in order up to the limit and skips conversations", () => {
    const tasks = [
      { id: "older", scope: "agent", updatedAt: new Date("2026-11-20") },
      { id: "chat", scope: "chat", updatedAt: new Date("2026-11-30") },
      { id: "newest", scope: "agent", updatedAt: new Date("2026-11-24") },
      { id: "channel", scope: "channel", updatedAt: new Date("2026-11-30") },
      { id: "next", scope: "agent", updatedAt: new Date("2026-11-22") },
      { id: "tied", scope: "agent", updatedAt: new Date("2026-11-22") },
    ] as const;

    expect(latestDashboardTasks(tasks, 2).map((task) => task.id)).toEqual(["newest", "next"]);
    expect(latestDashboardTasks(tasks, 0)).toEqual([]);
  });
});

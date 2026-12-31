import type { RoutineListItem } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { selectRoutineRows } from "./routine-list-data";
import { defaultRoutineView } from "./routine-list-view";

describe("routine list rows", () => {
  it("bounds filtering and sorting", () => {
    const folderCount = 120;
    const routineCount = folderCount * 10;
    let rowReads = 0;
    let selectionReads = 0;
    const selectedIds = (prefix: string) => new Proxy(
      Array.from({ length: folderCount }, (_, index) => `${prefix}-${index}`),
      {
        get(target, property, receiver) {
          if (typeof property === "string" && /^\d+$/.test(property)) {
            if (++selectionReads > folderCount * 6) {
              throw new Error("Routine filtering repeatedly scans selected IDs");
            }
          }
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const date = new Date("2026-04-01T00:00:00Z");
    const routines = Array.from({ length: routineCount }, (_, index) => {
      const folder = Math.floor(index / 10);
      const slot = index % 10;
      const row: RoutineListItem = {
        id: `routine-${index}`, companyId: "company-1", folderId: slot === 9 ? null : `folder-${folder}`,
        title: `${slot === 1 ? "Maintenance" : "Weekly digest"} ${String(index).padStart(4, "0")}`,
        description: "Operations", projectId: slot === 2 ? "excluded" : `project-${folder}`,
        assigneeAgentId: slot === 3 ? "excluded" : `agent-${folder}`,
        responsibleUserId: slot === 4 ? "excluded" : `user-${folder}`,
        originKind: slot === 5 ? "built_in_agent_bundle" : "manual",
        status: slot === 6 ? "paused" : slot === 7 ? "archived" : "active",
        goalId: null, parentIssueId: null, priority: "medium",
        concurrencyPolicy: "coalesce_if_active", catchUpPolicy: "skip_missed",
        activityGatePolicy: "always", activityGateScope: "company", variables: [],
        latestRevisionId: null, latestRevisionNumber: 1,
        createdByAgentId: null, createdByUserId: null, updatedByAgentId: null, updatedByUserId: null,
        lastTriggeredAt: null, lastEnqueuedAt: null, createdAt: date, updatedAt: date,
        triggers: [], lastRun: null, activeIssue: null,
      };
      return new Proxy(row, {
        get(target, property, receiver) {
          if (++rowReads > routineCount * 64) {
            throw new Error("Routine selection exceeded its collection work limit");
          }
          return Reflect.get(target, property, receiver);
        },
      });
    }).reverse();

    const result = selectRoutineRows(routines, {
      ...defaultRoutineView, query: "weekly operations", statuses: ["active"], origins: ["manual"],
      projects: selectedIds("project"), agents: selectedIds("agent"), responsibleUsers: selectedIds("user"),
    });
    const measuredRowReads = rowReads;
    const expectedIds = Array.from({ length: folderCount }, (_, folder) =>
      [0, 8, 9].map(slot => `routine-${folder * 10 + slot}`),
    ).flat();

    expect(result.sortedRoutines.map(row => row.id)).toEqual(expectedIds);
    expect(result.visibleRoutines).toHaveLength(folderCount * 8);
    expect(selectionReads).toBeGreaterThanOrEqual(folderCount * 3);
    expect(selectionReads).toBeLessThanOrEqual(folderCount * 6);
    expect(measuredRowReads).toBeGreaterThanOrEqual(routineCount);
    expect(measuredRowReads).toBeLessThanOrEqual(routineCount * 64);
  });
});

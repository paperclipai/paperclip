import { describe, expect, it } from "vitest";
import { coordinatorAttentionTaskFilters, coordinatorTaskReadStateFilters } from "./CoordinatorTasks";

describe("coordinatorTaskReadStateFilters", () => {
  it("asks for the viewer's read state without filtering rows outside the Unread view", () => {
    for (const view of ["inbox", "blocked", "all"] as const) {
      expect(coordinatorTaskReadStateFilters(view)).toEqual({ includeReadState: true });
    }
  });

  it("filters to the viewer's unread tasks in the Unread view", () => {
    expect(coordinatorTaskReadStateFilters("unread")).toEqual({ includeReadState: true, unreadForUserId: "me" });
  });

  it("asks for the viewer's read state when loading Needs attention tasks by id", () => {
    expect(coordinatorAttentionTaskFilters({ ids: ["task-1", "task-2"] })).toEqual({
      ids: ["task-1", "task-2"], projection: "index", limit: 100, q: undefined, participantAgentId: undefined, originKind: undefined,
      includeBlockedBy: undefined, includeAgentCreatedTasks: true, includeRoutineExecutions: true, includeReadState: true,
    });
  });
});

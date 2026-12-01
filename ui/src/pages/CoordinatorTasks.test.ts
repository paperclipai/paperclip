import { describe, expect, it } from "vitest";
import { coordinatorTaskReadStateFilters } from "./CoordinatorTasks";

describe("coordinatorTaskReadStateFilters", () => {
  it("asks for the viewer's read state without filtering rows outside the Unread view", () => {
    for (const view of ["inbox", "blocked", "all"] as const) {
      expect(coordinatorTaskReadStateFilters(view)).toEqual({ includeReadState: true });
    }
  });

  it("filters to the viewer's unread tasks in the Unread view", () => {
    expect(coordinatorTaskReadStateFilters("unread")).toEqual({ includeReadState: true, unreadForUserId: "me" });
  });
});

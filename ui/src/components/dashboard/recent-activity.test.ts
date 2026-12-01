import { describe, expect, it } from "vitest";
import type { ActivityEvent } from "@paperclipai/shared";
import { groupRecentActivity, recentActivityTarget, recentActivityVerb } from "./recent-activity";

function event(id: string, fields: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    id, companyId: "company", actorType: "user", actorId: "seb", action: "issue.attachment_added",
    agentId: null, runId: null, entityType: "issue", entityId: "task-1", details: null, createdAt: new Date(), ...fields,
  };
}

describe("recent dashboard activity", () => {
  it("groups only adjacent events with the same actor, action and target", () => {
    const events = [
      event("1"), event("2"), event("3", { entityId: "task-2" }), event("4"),
      event("5", { actorType: "agent" }), event("6", { action: "issue.updated" }), event("7"),
    ];
    expect(groupRecentActivity(events).map(({ event, count }) => [event.id, count])).toEqual([
      ["1", 2], ["3", 1], ["4", 1], ["5", 1], ["6", 1], ["7", 1],
    ]);
  });

  it("uses task labels from the directory or event and removes dangling prepositions", () => {
    const activity = event("1");
    expect(recentActivityTarget(activity, new Map([["issue:task-1", "VET-123"]]), new Map())).toBe("VET-123");
    expect(recentActivityTarget(event("2", { details: { issueTitle: "Review release" } }), new Map(), new Map())).toBe("Review release");
    expect(recentActivityTarget(activity, new Map(), new Map())).toBeUndefined();
    expect(recentActivityVerb(activity, "attached file to", 8, "VET-123")).toBe("attached 8 files to");
    expect(recentActivityVerb(activity, "attached file to", 8, undefined)).toBe("attached 8 files");
    expect(recentActivityVerb(activity, "attached file to", 1, undefined)).toBe("attached a file");
  });
});

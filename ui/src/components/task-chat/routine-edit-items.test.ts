import { describe, expect, it } from "vitest";
import type { ActivityEvent } from "@paperclipai/shared";
import {
  coalesceRoutineEditReceipts,
  extractRoutineEditReceipts,
} from "./routine-edit-items";

function makeEvent(overrides: Partial<ActivityEvent> & { details: Record<string, unknown> }): ActivityEvent {
  return {
    id: overrides.id ?? "evt-1",
    companyId: "company-1",
    actorType: "agent",
    actorId: "agent-1",
    action: overrides.action ?? "routine.revision_created",
    entityType: overrides.entityType ?? "routine",
    entityId: overrides.entityId ?? "routine-1",
    agentId: "agent-1",
    runId: overrides.runId === undefined ? "run-1" : overrides.runId,
    details: overrides.details,
    createdAt: overrides.createdAt ?? new Date("2026-12-22T12:00:00Z"),
    ...(overrides as Record<string, unknown>),
  } as ActivityEvent;
}

describe("routine-edit-items", () => {
  it("extracts routine revision events and ignores unrelated activity", () => {
    const events: ActivityEvent[] = [
      makeEvent({
        id: "evt-ignore",
        entityType: "issue",
        action: "issue.updated",
        details: {},
      }),
      makeEvent({
        id: "evt-rev20",
        action: "routine.revision_created",
        details: {
          revisionId: "rev-20",
          revisionNumber: 20,
          previousRevisionId: "rev-19",
          previousRevisionNumber: 19,
          routineTitle: "Hourly PR follow-up",
        },
      }),
    ];

    const receipts = extractRoutineEditReceipts(events);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      routineId: "routine-1",
      revisionId: "rev-20",
      revisionNumber: 20,
      previousRevisionId: "rev-19",
      previousRevisionNumber: 19,
      routineTitle: "Hourly PR follow-up",
    });
  });

  it("coalesces multiple edits to the same routine in one run into a single net edit", () => {
    const events: ActivityEvent[] = [
      makeEvent({
        id: "evt-1",
        runId: "run-1",
        createdAt: new Date("2026-12-22T12:00:01Z"),
        details: {
          revisionId: "rev-19",
          revisionNumber: 19,
          previousRevisionId: "rev-18",
          previousRevisionNumber: 18,
          routineTitle: "Hourly PR follow-up",
        },
      }),
      makeEvent({
        id: "evt-2",
        runId: "run-1",
        createdAt: new Date("2026-12-22T12:00:05Z"),
        details: {
          revisionId: "rev-20",
          revisionNumber: 20,
          previousRevisionId: "rev-19",
          previousRevisionNumber: 19,
        },
      }),
      makeEvent({
        id: "evt-3",
        runId: "run-1",
        createdAt: new Date("2026-12-22T12:00:09Z"),
        details: {
          revisionId: "rev-21",
          revisionNumber: 21,
          previousRevisionId: "rev-20",
          previousRevisionNumber: 20,
        },
      }),
    ];

    const groups = coalesceRoutineEditReceipts(extractRoutineEditReceipts(events));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      kind: "updated",
      fromRevisionId: "rev-18",
      fromRevisionNumber: 18,
      toRevisionId: "rev-21",
      toRevisionNumber: 21,
      editCount: 3,
      routineTitle: "Hourly PR follow-up",
    });
  });

  it("keeps edits from different runs separate and preserves restore metadata", () => {
    const events: ActivityEvent[] = [
      makeEvent({
        id: "evt-create",
        runId: "run-1",
        createdAt: new Date("2026-12-22T12:00:00Z"),
        details: {
          revisionId: "rev-1",
          revisionNumber: 1,
          previousRevisionId: null,
          previousRevisionNumber: null,
        },
      }),
      makeEvent({
        id: "evt-restore",
        runId: "run-2",
        action: "routine.revision_restored",
        createdAt: new Date("2026-12-22T12:05:00Z"),
        details: {
          revisionId: "rev-3",
          revisionNumber: 3,
          previousRevisionId: "rev-2",
          previousRevisionNumber: 2,
          restoredFromRevisionNumber: 1,
        },
      }),
    ];

    const groups = coalesceRoutineEditReceipts(extractRoutineEditReceipts(events));
    expect(groups).toHaveLength(2);
    expect(groups[0]?.kind).toBe("created");
    expect(groups[1]).toMatchObject({
      kind: "restored",
      restoredFromRevisionNumber: 1,
      fromRevisionNumber: 2,
      toRevisionNumber: 3,
    });
  });
});

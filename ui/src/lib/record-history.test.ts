import { describe, expect, it } from "vitest";
import type { RecordChangeEntryDiff, RecordHistoryEntry } from "@paperclipai/shared";
import { groupRecordHistory } from "./record-history";

function entry(generation: number, minute: number, overrides: Partial<RecordHistoryEntry> = {}): RecordHistoryEntry {
  return {
    id: `change-${generation}`,
    companyId: "company-1",
    databaseId: "database-1",
    recordId: "record-1",
    generation,
    eventKind: "document_updated",
    actorType: "user",
    actorUserId: "sam",
    actorAgentId: null,
    actorRunId: null,
    actorLabel: "Sam",
    changes: [{ field: "document", fromRevisionNumber: generation - 1, toRevisionNumber: generation }],
    documentRevisionId: `revision-${generation}`,
    documentRevisionNumber: generation,
    createdAt: new Date(Date.UTC(2026, 3, 10, 15, minute)).toISOString(),
    ...overrides,
  };
}

const notes = (from: number, to: number, extra: object = {}): RecordChangeEntryDiff[] =>
  [{ field: "document", fromRevisionNumber: from, toRevisionNumber: to, ...extra }];

describe("groupRecordHistory", () => {
  it("shows one entry for the saves of an editing session and names everyone who typed", () => {
    const [later, session, ...rest] = groupRecordHistory([
      entry(5, 40),
      entry(4, 12, { changes: notes(3, 4, { contributorUserIds: ["sam", "dana"] }) }),
      entry(3, 5, { actorUserId: "lee" }),
      entry(2, 0),
    ]);
    expect(rest).toEqual([]);
    expect(later!.entry.generation).toBe(5);
    expect(session).toMatchObject({ entry: { id: "change-4", changes: notes(1, 4) }, editorIds: ["sam", "lee", "dana"] });
  });

  it("keeps other changes, agents' edits and restored revisions apart", () => {
    const entries = [
      entry(6, 6),
      entry(5, 5, { changes: notes(4, 5, { restoredFromRevisionNumber: 1 }) }),
      entry(4, 4),
      entry(3, 3, { eventKind: "updated", changes: [{ field: "title", from: "A", to: "B" }] }),
      entry(2, 2),
      entry(1, 1, { actorType: "agent", actorUserId: null, actorAgentId: "agent-1", actorRunId: "run-1" }),
    ];
    expect(groupRecordHistory(entries).map((item) => item.entry)).toEqual(entries);
  });
});

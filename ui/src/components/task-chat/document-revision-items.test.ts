import { describe, expect, it } from "vitest";
import type { ActivityEvent, IssueDocumentSummary } from "@paperclipai/shared";
import { buildDocumentThreadEntries } from "./document-revision-items";

function makeDoc(overrides: Partial<IssueDocumentSummary> = {}): IssueDocumentSummary {
  return {
    id: "doc-1",
    companyId: "company-1",
    issueId: "issue-1",
    key: "teams-design-v1",
    title: "Teams Feature — Design Spec (v2)",
    format: "markdown",
    latestRevisionId: "rev-2",
    latestRevisionNumber: 2,
    createdByAgentId: "agent-1",
    createdByUserId: null,
    updatedByAgentId: "agent-1",
    updatedByUserId: null,
    lockedAt: null,
    lockedByAgentId: null,
    lockedByUserId: null,
    sourceTrust: null,
    createdAt: new Date("2026-12-23T16:09:03.000Z"),
    updatedAt: new Date("2026-12-23T16:43:52.000Z"),
    ...overrides,
  };
}

function makeEvent(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    id: "evt-1",
    companyId: "company-1",
    actorType: "agent",
    actorId: "agent-1",
    action: "issue.document_created",
    entityType: "issue",
    entityId: "issue-1",
    agentId: "agent-1",
    runId: "run-1",
    details: {
      key: "teams-design-v1",
      documentId: "doc-1",
      title: "Teams Feature — Design Spec (v1)",
      revisionId: "rev-1",
      revisionNumber: 1,
    },
    createdAt: new Date("2026-12-23T16:09:03.000Z"),
    ...overrides,
  };
}

describe("buildDocumentThreadEntries", () => {
  it("emits separate revision cards anchored to their own revision and timestamp when a document is updated in a later turn", () => {
    const doc = makeDoc();
    const events: ActivityEvent[] = [
      makeEvent({
        id: "evt-1",
        action: "issue.document_created",
        runId: "run-1",
        createdAt: new Date("2026-12-23T16:09:03.000Z"),
        details: {
          key: "teams-design-v1",
          documentId: "doc-1",
          title: "Teams Feature — Design Spec (v1)",
          revisionId: "rev-1",
          revisionNumber: 1,
        },
      }),
      makeEvent({
        id: "evt-2",
        action: "issue.document_updated",
        runId: "run-2",
        createdAt: new Date("2026-12-23T16:43:52.000Z"),
        details: {
          key: "teams-design-v1",
          documentId: "doc-1",
          title: "Teams Feature — Design Spec (v2)",
          revisionId: "rev-2",
          revisionNumber: 2,
        },
      }),
    ];

    const entries = buildDocumentThreadEntries([doc], events);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      id: "resource:document:doc-1:rev:1",
      ms: new Date("2026-12-23T16:09:03.000Z").getTime(),
      item: {
        title: "Teams Feature — Design Spec (v1)",
        subtitle: "Document · rev 1",
        href: "#document-teams-design-v1&revision=rev-1",
      },
    });
    expect(entries[1]).toMatchObject({
      id: "resource:document:doc-1:rev:2",
      ms: new Date("2026-12-23T16:43:52.000Z").getTime(),
      item: {
        title: "Teams Feature — Design Spec (v2)",
        subtitle: "Document · rev 2",
        href: "#document-teams-design-v1",
      },
    });
  });

  it("uses revisionNumber in the href for older activity events that predate revisionId logging", () => {
    const doc = makeDoc();
    const events: ActivityEvent[] = [
      makeEvent({
        id: "evt-1",
        action: "issue.document_created",
        runId: "run-1",
        createdAt: new Date("2026-12-23T16:09:03.000Z"),
        details: {
          key: "teams-design-v1",
          documentId: "doc-1",
          title: "Teams Feature — Design Spec (v1)",
          revisionNumber: 1,
        },
      }),
      makeEvent({
        id: "evt-2",
        action: "issue.document_updated",
        runId: "run-2",
        createdAt: new Date("2026-12-23T16:43:52.000Z"),
        details: {
          key: "teams-design-v1",
          documentId: "doc-1",
          title: "Teams Feature — Design Spec (v2)",
          revisionNumber: 2,
        },
      }),
    ];

    const entries = buildDocumentThreadEntries([doc], events);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.item.href).toBe("#document-teams-design-v1&revisionNumber=1");
    expect(entries[1]?.item.href).toBe("#document-teams-design-v1");
  });

  it("coalesces multiple edits within the same run or human autosave burst", () => {
    const doc = makeDoc({ latestRevisionId: "rev-3", latestRevisionNumber: 3 });
    const events: ActivityEvent[] = [
      makeEvent({
        id: "evt-1",
        action: "issue.document_created",
        runId: "run-1",
        createdAt: new Date("2026-12-23T16:09:00.000Z"),
        details: { key: "teams-design-v1", documentId: "doc-1", title: "Draft 1", revisionId: "rev-1", revisionNumber: 1 },
      }),
      makeEvent({
        id: "evt-2",
        action: "issue.document_updated",
        runId: "run-1",
        createdAt: new Date("2026-12-23T16:09:15.000Z"),
        details: { key: "teams-design-v1", documentId: "doc-1", title: "Draft 1 polished", revisionId: "rev-2", revisionNumber: 2 },
      }),
      makeEvent({
        id: "evt-3",
        action: "issue.document_updated",
        runId: "run-2",
        createdAt: new Date("2026-12-23T16:43:52.000Z"),
        details: { key: "teams-design-v1", documentId: "doc-1", title: "Final v2", revisionId: "rev-3", revisionNumber: 3 },
      }),
    ];

    const entries = buildDocumentThreadEntries([doc], events);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.item.subtitle).toBe("Document · rev 2");
    expect(entries[0]?.item.href).toBe("#document-teams-design-v1&revision=rev-2");
    expect(entries[1]?.item.subtitle).toBe("Document · rev 3");
  });

  it("falls back to a single document card when no matching activity events are present and skips plan documents", () => {
    const planDoc = makeDoc({ id: "doc-plan", key: "plan", title: "Plan" });
    const designDoc = makeDoc();

    const entries = buildDocumentThreadEntries([planDoc, designDoc], []);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe("resource:document:doc-1");
    expect(entries[0]?.item.href).toBe("#document-teams-design-v1");
  });

  it("does not attach revisions from a deleted document when its key is recreated with a new documentId", () => {
    const recreatedDoc = makeDoc({
      id: "doc-new",
      latestRevisionId: "rev-new-1",
      latestRevisionNumber: 1,
      title: "Recreated Spec",
      createdAt: new Date("2026-12-23T17:00:00.000Z"),
      updatedAt: new Date("2026-12-23T17:00:00.000Z"),
    });
    const events: ActivityEvent[] = [
      makeEvent({
        id: "evt-deleted-1",
        action: "issue.document_created",
        runId: "run-1",
        createdAt: new Date("2026-12-23T16:00:00.000Z"),
        details: {
          key: "teams-design-v1",
          documentId: "doc-deleted",
          title: "Old Deleted Spec",
          revisionId: "rev-deleted-1",
          revisionNumber: 1,
        },
      }),
      makeEvent({
        id: "evt-new-1",
        action: "issue.document_created",
        runId: "run-2",
        createdAt: new Date("2026-12-23T17:00:00.000Z"),
        details: {
          key: "teams-design-v1",
          documentId: "doc-new",
          title: "Recreated Spec",
          revisionId: "rev-new-1",
          revisionNumber: 1,
        },
      }),
    ];

    const entries = buildDocumentThreadEntries([recreatedDoc], events);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe("resource:document:doc-new:rev:1");
    expect(entries[0]?.item.title).toBe("Recreated Spec");
    expect(entries[0]?.item.href).toBe("#document-teams-design-v1");
  });

  it("includes issue.document_restored events so restored revisions keep their own cards", () => {
    const doc = makeDoc({ latestRevisionId: "rev-3", latestRevisionNumber: 3 });
    const events: ActivityEvent[] = [
      makeEvent({
        id: "evt-1",
        action: "issue.document_created",
        runId: "run-1",
        createdAt: new Date("2026-12-23T16:09:03.000Z"),
        details: { key: "teams-design-v1", documentId: "doc-1", title: "Spec v1", revisionId: "rev-1", revisionNumber: 1 },
      }),
      makeEvent({
        id: "evt-2",
        action: "issue.document_updated",
        runId: "run-2",
        createdAt: new Date("2026-12-23T16:20:00.000Z"),
        details: { key: "teams-design-v1", documentId: "doc-1", title: "Spec v2", revisionId: "rev-2", revisionNumber: 2 },
      }),
      makeEvent({
        id: "evt-3",
        action: "issue.document_restored",
        actorType: "user",
        actorId: "user-1",
        runId: null,
        createdAt: new Date("2026-12-23T16:30:00.000Z"),
        details: { key: "teams-design-v1", documentId: "doc-1", title: "Spec v1", revisionId: "rev-3", revisionNumber: 3 },
      }),
    ];

    const entries = buildDocumentThreadEntries([doc], events);
    expect(entries).toHaveLength(3);
    expect(entries[2]).toMatchObject({
      id: "resource:document:doc-1:rev:3",
      item: {
        subtitle: "Document · rev 3",
        href: "#document-teams-design-v1",
      },
    });
  });

  it("shows one card per editing session, which stays in place and names everyone who edited", () => {
    const edit = (revisionNumber: number, time: string, actorId: string, details: Record<string, unknown> = {}) => makeEvent({
      id: `evt-${revisionNumber}`,
      action: "issue.document_updated",
      actorType: "user",
      actorId,
      agentId: null,
      runId: null,
      createdAt: new Date(`2026-12-23T${time}:00.000Z`),
      details: { key: "teams-design-v1", documentId: "doc-1", title: "Spec", revisionId: `rev-${revisionNumber}`, revisionNumber, ...details },
    });
    const edits = [edit(1, "10:00", "sam"), edit(2, "10:08", "sam"), edit(3, "10:15", "sam", { contributorUserIds: ["sam", "dana"] })];
    const names = (userId: string) => ({ sam: "Sam", dana: "Dana" })[userId];
    const saved = makeDoc({
      latestRevisionId: "rev-4", latestRevisionNumber: 4, updatedByAgentId: null, updatedByUserId: "sam", updatedAt: new Date("2026-12-23T10:16:00.000Z"),
    });
    const entries = buildDocumentThreadEntries([saved], edits, names);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "resource:document:doc-1:rev:1",
      ms: Date.parse("2026-12-23T10:00:00.000Z"),
      item: { byline: "Edited by Sam and Dana", href: "#document-teams-design-v1", document: { latestRevisionNumber: 4 } },
    });

    const later = makeDoc({ latestRevisionId: "rev-5", latestRevisionNumber: 5, updatedByAgentId: null, updatedByUserId: "sam" });
    const all = [...edits, edit(4, "10:17", "sam", { acceptedSuggestionCount: 1 }), edit(5, "10:18", "sam")];
    expect(buildDocumentThreadEntries([later], all, names).map(({ id, item }) => [id, item.href])).toEqual([
      ["resource:document:doc-1:rev:1", "#document-teams-design-v1&revision=rev-3"],
      ["resource:document:doc-1:rev:4", "#document-teams-design-v1&revision=rev-4"],
      ["resource:document:doc-1:rev:5", "#document-teams-design-v1"],
    ]);

    const asked = makeEvent({
      id: "evt-asked",
      action: "issue.document_annotation_comment_added",
      actorType: "user",
      actorId: "sam",
      createdAt: new Date("2026-12-23T10:10:00.000Z"),
      details: { key: "teams-design-v1", documentKey: "teams-design-v1", threadId: "thread-1", askedAgentId: "agent-1" },
    });
    expect(buildDocumentThreadEntries([saved], [...edits, asked], names).map(({ id }) => id)).toEqual([
      "resource:document:doc-1:rev:1",
      "resource:document:doc-1:rev:3",
    ]);
    const afterQuestion = makeDoc({ ...saved, latestRevisionId: "rev-3", latestRevisionNumber: 3 });
    expect(buildDocumentThreadEntries([afterQuestion], [edits[0]!, edits[1]!, asked], names)).toHaveLength(2);
  });
});

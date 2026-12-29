import type { ActivityEvent, IssueDocumentSummary } from "@paperclipai/shared";
import { buildDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import type { TaskChatProtocolItem } from "./task-chat-model";

const DOCUMENT_ACTIVITY_ACTIONS = new Set([
  "issue.document_created",
  "issue.document_updated",
  "issue.document_restored",
]);

const BURST_WINDOW_MS = 60_000;

interface DocumentRevisionEvent {
  eventId: string;
  documentId: string;
  key: string;
  title: string | null;
  revisionId: string | null;
  revisionNumber: number;
  actorKey: string;
  runId: string | null;
  createdAt: Date | string;
  timestampMs: number;
}

export interface DocumentThreadEntry {
  id: string;
  ms: number;
  order: number;
  item: Extract<TaskChatProtocolItem, { surface: "resource" }>;
}

function readString(details: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = details?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readPositiveInt(details: Record<string, unknown> | null | undefined, key: string): number | null {
  const value = details?.[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function toMs(value: Date | string): number {
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function buildRevisionHref(input: {
  documentKey: string;
  revisionId: string | null;
  revisionNumber: number | null;
}): string {
  return buildDocumentAnnotationHash({
    documentKey: input.documentKey,
    revisionId: input.revisionId ?? undefined,
    revisionNumber: !input.revisionId && input.revisionNumber != null ? input.revisionNumber : undefined,
    threadId: null,
    commentId: null,
  });
}

function coalesceDocumentEvents(events: DocumentRevisionEvent[]): DocumentRevisionEvent[] {
  const sorted = [...events].sort(
    (a, b) => a.timestampMs - b.timestampMs || a.revisionNumber - b.revisionNumber || a.eventId.localeCompare(b.eventId),
  );
  const result: DocumentRevisionEvent[] = [];
  for (const event of sorted) {
    const prev = result[result.length - 1];
    const sameRun = Boolean(prev && prev.runId && event.runId && prev.runId === event.runId);
    const sameHumanBurst = Boolean(
      prev &&
        !prev.runId &&
        !event.runId &&
        prev.actorKey === event.actorKey &&
        event.timestampMs - prev.timestampMs <= BURST_WINDOW_MS,
    );
    if (sameRun || sameHumanBurst) {
      result[result.length - 1] = event;
    } else {
      result.push(event);
    }
  }
  return result;
}

export function buildDocumentThreadEntries(
  documents: readonly IssueDocumentSummary[],
  creationActivity: readonly ActivityEvent[] = [],
): DocumentThreadEntry[] {
  const docById = new Map<string, IssueDocumentSummary>();
  const docByKey = new Map<string, IssueDocumentSummary>();
  for (const doc of documents) {
    if (doc.key === "plan") continue;
    docById.set(doc.id, doc);
    docByKey.set(doc.key, doc);
  }

  const eventsByDocId = new Map<string, DocumentRevisionEvent[]>();
  for (const event of creationActivity) {
    if (!DOCUMENT_ACTIVITY_ACTIONS.has(event.action)) continue;
    const details = event.details ?? null;
    const key = readString(details, "key");
    const documentId = readString(details, "documentId");
    // Only fall back to key matching when the activity event predates documentId.
    // If documentId is present and does not match, the event belongs to a deleted
    // document that previously used the same key.
    const doc = documentId
      ? docById.get(documentId)
      : key
        ? docByKey.get(key)
        : undefined;
    if (!doc) continue;
    const revisionNumber = readPositiveInt(details, "revisionNumber");
    if (revisionNumber == null) continue;
    const parsed: DocumentRevisionEvent = {
      eventId: event.id,
      documentId: doc.id,
      key: doc.key,
      title: readString(details, "title"),
      revisionId: readString(details, "revisionId"),
      revisionNumber,
      actorKey: `${event.actorType}:${event.actorId}`,
      runId: event.runId ?? null,
      createdAt: event.createdAt,
      timestampMs: toMs(event.createdAt),
    };
    const bucket = eventsByDocId.get(doc.id);
    if (bucket) {
      bucket.push(parsed);
    } else {
      eventsByDocId.set(doc.id, [parsed]);
    }
  }

  const entries: DocumentThreadEntry[] = [];
  for (const document of documents) {
    if (document.key === "plan") continue;
    const rawEvents = eventsByDocId.get(document.id);
    if (!rawEvents || rawEvents.length === 0) {
      const id = `resource:document:${document.id}`;
      entries.push({
        ms: toMs(document.updatedAt),
        order: 3,
        id,
        item: {
          id,
          kind: "protocol",
          surface: "resource",
          resourceKind: "document",
          title: documentDisplayTitle(document),
          subtitle: `Document · rev ${document.latestRevisionNumber}`,
          href: buildRevisionHref({
            documentKey: document.key,
            revisionId: document.latestRevisionId,
            revisionNumber: document.latestRevisionNumber,
          }),
          timestamp: new Date(document.updatedAt).toISOString(),
          document,
        },
      });
      continue;
    }

    const coalesced = coalesceDocumentEvents(rawEvents);
    let highestSeenRevision = 0;

    for (const event of coalesced) {
      highestSeenRevision = Math.max(highestSeenRevision, event.revisionNumber);
      const isLatestRevision = event.revisionNumber === document.latestRevisionNumber;
      const revisionId = event.revisionId ?? (isLatestRevision ? document.latestRevisionId : null);
      const title = event.title ?? documentDisplayTitle(document);
      const id = `resource:document:${document.id}:rev:${event.revisionNumber}`;
      const snapshotDoc: IssueDocumentSummary = {
        ...document,
        title: event.title ?? document.title,
        latestRevisionId: revisionId ?? document.latestRevisionId,
        latestRevisionNumber: event.revisionNumber,
        updatedAt: new Date(event.createdAt),
      };
      entries.push({
        ms: event.timestampMs,
        order: 3,
        id,
        item: {
          id,
          kind: "protocol",
          surface: "resource",
          resourceKind: "document",
          title,
          subtitle: `Document · rev ${event.revisionNumber}`,
          href: buildRevisionHref({
            documentKey: document.key,
            revisionId,
            revisionNumber: event.revisionNumber,
          }),
          timestamp: new Date(event.createdAt).toISOString(),
          document: snapshotDoc,
        },
      });
    }

    if (document.latestRevisionNumber > highestSeenRevision) {
      const id = `resource:document:${document.id}:rev:${document.latestRevisionNumber}`;
      entries.push({
        ms: toMs(document.updatedAt),
        order: 3,
        id,
        item: {
          id,
          kind: "protocol",
          surface: "resource",
          resourceKind: "document",
          title: documentDisplayTitle(document),
          subtitle: `Document · rev ${document.latestRevisionNumber}`,
          href: buildRevisionHref({
            documentKey: document.key,
            revisionId: document.latestRevisionId,
            revisionNumber: document.latestRevisionNumber,
          }),
          timestamp: new Date(document.updatedAt).toISOString(),
          document,
        },
      });
    }
  }

  return entries;
}

import type { ActivityEvent, IssueDocumentSummary } from "@paperclipai/shared";
import { buildDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { isSameEditingSession, joinNames } from "@/lib/document-revisions";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import type { TaskChatProtocolItem } from "./task-chat-model";

const DOCUMENT_ACTIVITY_ACTIONS = new Set([
  "issue.document_created",
  "issue.document_updated",
  "issue.document_restored",
]);

interface DocumentRevisionEvent {
  eventId: string;
  documentId: string;
  key: string;
  title: string | null;
  revisionId: string | null;
  revisionNumber: number;
  editorIds: string[];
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

function readStrings(details: Record<string, unknown> | null | undefined, key: string): string[] | null {
  const value = details?.[key];
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string") ? value : null;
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

function buildLatestHref(documentKey: string): string {
  return buildDocumentAnnotationHash({ documentKey, threadId: null, commentId: null });
}

interface DocumentEditingSession {
  first: DocumentRevisionEvent;
  latest: DocumentRevisionEvent;
  editorIds: string[];
}

function wasAskedBetween(askedAt: readonly number[], earlier: DocumentRevisionEvent, laterMs: number): boolean {
  return askedAt.some((ms) => ms >= earlier.timestampMs && ms < laterMs);
}

function groupIntoSessions(events: DocumentRevisionEvent[], askedAt: readonly number[]): DocumentEditingSession[] {
  const sorted = [...events].sort(
    (a, b) => a.timestampMs - b.timestampMs || a.revisionNumber - b.revisionNumber || a.eventId.localeCompare(b.eventId),
  );
  const sessions: DocumentEditingSession[] = [];
  for (const event of sorted) {
    const session = sessions.at(-1);
    const isSameRun = Boolean(session?.latest.runId) && session!.latest.runId === event.runId;
    if (session && isSameRun) {
      session.latest = event;
    } else if (session && session.latest.editorIds.length > 0 && event.editorIds.length > 0 && !wasAskedBetween(askedAt, session.latest, event.timestampMs) && isSameEditingSession(session.latest.createdAt, event.createdAt)) {
      session.latest = event;
      session.editorIds = [...new Set([...session.editorIds, ...event.editorIds])];
    } else {
      sessions.push({ first: event, latest: event, editorIds: event.editorIds });
    }
  }
  return sessions;
}

export function buildDocumentThreadEntries(
  documents: readonly IssueDocumentSummary[],
  creationActivity: readonly ActivityEvent[] = [],
  nameOfUser?: (userId: string) => string | undefined,
): DocumentThreadEntry[] {
  const docById = new Map<string, IssueDocumentSummary>();
  const docByKey = new Map<string, IssueDocumentSummary>();
  for (const doc of documents) {
    if (doc.key === "plan") continue;
    docById.set(doc.id, doc);
    docByKey.set(doc.key, doc);
  }

  const eventsByDocId = new Map<string, DocumentRevisionEvent[]>();
  const askedAtByKey = new Map<string, number[]>();
  for (const event of creationActivity) {
    const askedKey = readString(event.details, "askedAgentId") && readString(event.details, "documentKey");
    if (askedKey) askedAtByKey.set(askedKey, [...(askedAtByKey.get(askedKey) ?? []), toMs(event.createdAt)]);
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
      editorIds: event.actorType === "user" && !event.runId && event.action !== "issue.document_restored" && !details?.acceptedSuggestionCount
        ? readStrings(details, "contributorUserIds") ?? [event.actorId]
        : [],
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
          href: buildLatestHref(document.key),
          timestamp: new Date(document.updatedAt).toISOString(),
          document,
        },
      });
      continue;
    }

    const askedAt = askedAtByKey.get(document.key) ?? [];
    const sessions = groupIntoSessions(rawEvents, askedAt);
    const newest = sessions.at(-1)!;
    const isNewestUnreported = document.latestRevisionNumber > newest.latest.revisionNumber;
    if (
      isNewestUnreported && newest.latest.editorIds.length > 0 && document.updatedByUserId && !document.updatedByAgentId
      && isSameEditingSession(newest.latest.createdAt, document.updatedAt)
      && !wasAskedBetween(askedAt, newest.latest, toMs(document.updatedAt))
    ) {
      newest.latest = {
        ...newest.latest,
        title: document.title,
        revisionId: document.latestRevisionId,
        revisionNumber: document.latestRevisionNumber,
        createdAt: document.updatedAt,
      };
      if (!newest.editorIds.includes(document.updatedByUserId)) newest.editorIds.push(document.updatedByUserId);
    }
    let highestSeenRevision = 0;

    for (const { first, latest: event, editorIds } of sessions) {
      highestSeenRevision = Math.max(highestSeenRevision, event.revisionNumber);
      const isLatestRevision = event.revisionNumber === document.latestRevisionNumber;
      const revisionId = event.revisionId ?? (isLatestRevision ? document.latestRevisionId : null);
      const title = event.title ?? documentDisplayTitle(document);
      const anchor = editorIds.length > 0 ? first : event;
      const editors = editorIds.flatMap((userId) => nameOfUser?.(userId) ?? []);
      const byline = editors.length > 0 ? `Edited by ${joinNames(editors)}` : undefined;
      const id = `resource:document:${document.id}:rev:${anchor.revisionNumber}`;
      const snapshotDoc: IssueDocumentSummary = {
        ...document,
        title: event.title ?? document.title,
        latestRevisionId: revisionId ?? document.latestRevisionId,
        latestRevisionNumber: event.revisionNumber,
        updatedAt: new Date(event.createdAt),
      };
      entries.push({
        ms: anchor.timestampMs,
        order: 3,
        id,
        item: {
          id,
          kind: "protocol",
          surface: "resource",
          resourceKind: "document",
          title,
          subtitle: byline ?? `Document · rev ${event.revisionNumber}`,
          ...(byline ? { byline } : {}),
          href: isLatestRevision
            ? buildLatestHref(document.key)
            : buildRevisionHref({ documentKey: document.key, revisionId, revisionNumber: event.revisionNumber }),
          timestamp: new Date(anchor.createdAt).toISOString(),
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
          href: buildLatestHref(document.key),
          timestamp: new Date(document.updatedAt).toISOString(),
          document,
        },
      });
    }
  }

  return entries;
}

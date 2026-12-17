import type { ActivityEvent } from "@paperclipai/shared";
import type { RecordMutationKind } from "./chat-record-card-types";

export const RECORD_ACTIVITY_ACTIONS = new Set([
  "record.created",
  "record.upserted",
  "record.updated",
  "record.document_updated",
  "record.attachment_uploaded",
  "record.relations_linked",
  "record.relations_unlinked",
]);

export interface RecordActivityReceipt {
  eventId: string;
  recordId: string;
  databaseId: string | null;
  databasePath: string | null;
  action: string;
  runId: string | null;
  timestamp: string;
  ms: number;
  mutation: RecordMutationKind;
  fields: string[];
  propertyKeys: string[];
  generation: number | null;
  archived: boolean;
  archivedChange: boolean | null;
  redacted: boolean;
  documentUpdated: boolean;
  attachmentFilename: string | null;
}

export interface MergedRecordMutation {
  recordId: string;
  databaseId: string | null;
  databasePath: string | null;
  mutation: RecordMutationKind;
  wasCreated: boolean;
  redacted: boolean;
  fields: Set<string>;
  propertyKeys: Set<string>;
  attachmentFilenames: string[];
  documentUpdated: boolean;
  latestTimestamp: string;
  latestMs: number;
  generation: number | null;
}

const BURST_WINDOW_MS = 60_000;

export function extractRecordActivityReceipts(
  events: readonly ActivityEvent[],
): RecordActivityReceipt[] {
  const receipts: RecordActivityReceipt[] = [];
  for (const event of events) {
    if (event.entityType !== "record" || !RECORD_ACTIVITY_ACTIONS.has(event.action)) {
      continue;
    }
    const details = (event.details ?? {}) as Record<string, unknown>;
    const archivedChange = typeof details.archived === "boolean" ? details.archived : null;
    const archived = archivedChange === true;
    const redacted = details.redacted === true;
    let mutation: RecordMutationKind = "updated";
    if (archived) {
      mutation = "archived";
    } else if (
      event.action === "record.created" ||
      (event.action === "record.upserted" && details.created === true)
    ) {
      mutation = "created";
    }
    const timestamp = new Date(event.createdAt).toISOString();
    const ms = Date.parse(timestamp);
    receipts.push({
      eventId: event.id,
      recordId: event.entityId,
      databaseId: typeof details.databaseId === "string" ? details.databaseId : null,
      databasePath: typeof details.databasePath === "string" ? details.databasePath : null,
      action: event.action,
      runId: event.runId ?? null,
      timestamp,
      ms: Number.isFinite(ms) ? ms : 0,
      mutation,
      fields: Array.isArray(details.fields)
        ? details.fields.filter((f): f is string => typeof f === "string")
        : [],
      propertyKeys: (() => {
        const keys = Array.isArray(details.propertyKeys)
          ? details.propertyKeys.filter((k): k is string => typeof k === "string")
          : [];
        if (
          (event.action === "record.relations_linked" ||
            event.action === "record.relations_unlinked") &&
          typeof details.column === "string" &&
          !keys.includes(details.column)
        ) {
          keys.push(details.column);
        }
        return keys;
      })(),
      generation: typeof details.generation === "number" ? details.generation : null,
      archived,
      archivedChange,
      redacted,
      documentUpdated: event.action === "record.document_updated",
      attachmentFilename:
        event.action === "record.attachment_uploaded" && typeof details.filename === "string"
          ? details.filename
          : null,
    });
  }
  return receipts.sort((a, b) => a.ms - b.ms || a.eventId.localeCompare(b.eventId));
}

export function groupReceiptsIntoBursts(
  receipts: readonly RecordActivityReceipt[],
): RecordActivityReceipt[][] {
  if (receipts.length === 0) return [];
  const bursts: RecordActivityReceipt[][] = [];
  for (const receipt of receipts) {
    const prev = bursts[bursts.length - 1];
    if (!prev) {
      bursts.push([receipt]);
      continue;
    }
    const last = prev[prev.length - 1]!;
    const sameRun = receipt.runId !== null && receipt.runId === last.runId;
    const withinWindow =
      receipt.runId === null &&
      last.runId === null &&
      Math.abs(receipt.ms - last.ms) <= BURST_WINDOW_MS;
    if (sameRun || withinWindow) {
      prev.push(receipt);
    } else {
      bursts.push([receipt]);
    }
  }
  return bursts;
}

export function mergeBurstByRecord(
  burst: readonly RecordActivityReceipt[],
): MergedRecordMutation[] {
  const byRecord = new Map<string, MergedRecordMutation>();
  for (const r of burst) {
    const existing = byRecord.get(r.recordId);
    if (!existing) {
      byRecord.set(r.recordId, {
        recordId: r.recordId,
        databaseId: r.databaseId,
        databasePath: r.databasePath,
        mutation: r.mutation,
        wasCreated: r.mutation === "created",
        redacted: r.redacted,
        fields: new Set(r.fields),
        propertyKeys: new Set(r.propertyKeys),
        attachmentFilenames: r.attachmentFilename ? [r.attachmentFilename] : [],
        documentUpdated: r.documentUpdated,
        latestTimestamp: r.timestamp,
        latestMs: r.ms,
        generation: r.generation,
      });
    } else {
      if (r.databaseId) existing.databaseId = r.databaseId;
      if (r.databasePath) existing.databasePath = r.databasePath;
      if (r.redacted) existing.redacted = true;
      if (r.mutation === "created") {
        existing.wasCreated = true;
      }
      // Track archive and restore transitions chronologically so a restore after
      // archive in the same burst ends as active (`created` or `updated`).
      if (r.archivedChange === true) {
        existing.mutation = "archived";
      } else if (r.archivedChange === false) {
        existing.mutation = existing.wasCreated ? "created" : "updated";
      } else if (existing.mutation !== "archived" && r.mutation === "created") {
        existing.mutation = "created";
      }
      for (const f of r.fields) existing.fields.add(f);
      for (const k of r.propertyKeys) existing.propertyKeys.add(k);
      if (r.attachmentFilename) existing.attachmentFilenames.push(r.attachmentFilename);
      if (r.documentUpdated) existing.documentUpdated = true;
      if (r.ms >= existing.latestMs) {
        existing.latestTimestamp = r.timestamp;
        existing.latestMs = r.ms;
      }
      if (r.generation != null) existing.generation = r.generation;
    }
  }
  return Array.from(byRecord.values());
}

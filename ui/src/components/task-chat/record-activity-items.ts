import type {
  ActivityEvent,
  CompanyRecordDetail,
  RecordColumn,
  RecordDatabaseDetail,
} from "@paperclipai/shared";
import {
  buildColumnOptionsIndex,
  formatRecordNumber,
  getRecordAttachmentItems,
  getRecordRelationItems,
  getRecordScalarValue,
  resolveIndexedOption,
  type IndexedRecordOption,
} from "@/components/records/record-utils";
import type {
  ChatRecordBulkGroup,
  ChatRecordCleanupItem,
  ChatRecordDatabaseRef,
  ChatRecordEdgeNotice,
  ChatRecordFieldDiff,
  ChatRecordPropertyValue,
  ChatRecordSummary,
  ChatRecordTableColumn,
  ChatRecordTableRow,
  RecordMutationKind,
} from "./chat-record-card-types";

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

export type TaskChatRecordActivityPresentation =
  | {
      variant: "single";
      record: ChatRecordSummary;
    }
  | {
      variant: "updated";
      record: ChatRecordSummary;
      diffs: ChatRecordFieldDiff[];
      notesSummary?: string;
    }
  | {
      variant: "table";
      database: ChatRecordDatabaseRef;
      columns: ChatRecordTableColumn[];
      rows: ChatRecordTableRow[];
      totalCount: number;
      headline: string;
      chipLabel: string;
      chipCssVar: string;
      showMutationBadge: boolean;
    }
  | {
      variant: "bulk";
      headline: string;
      groups: ChatRecordBulkGroup[];
    }
  | {
      variant: "cleanup";
      items: ChatRecordCleanupItem[];
      totalCount: number;
    }
  | {
      variant: "redacted";
      notice: ChatRecordEdgeNotice;
    }
  | {
      variant: "error";
      recordIds: string[];
      notice: ChatRecordEdgeNotice;
    };

export interface TaskChatRecordActivityItem {
  id: string;
  kind: "record_activity";
  timestamp: string;
  presentation: TaskChatRecordActivityPresentation;
}

const BURST_WINDOW_MS = 60_000;

function humanizeDatabasePath(path: string): { name: string; singularName: string } {
  const leaf = path.split("/").filter(Boolean).pop() ?? path;
  const words = leaf
    .replace(/[-_]+/g, " ")
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
  const name = words || "Records";
  const singularName = name.endsWith("s") && name.length > 3 ? name.slice(0, -1) : name;
  return { name, singularName };
}

function toDatabaseRef(
  databaseId: string | null,
  databasePath: string | null,
  db: RecordDatabaseDetail | undefined,
): ChatRecordDatabaseRef {
  const path = db?.path ?? databasePath ?? databaseId ?? "records";
  const humanized = humanizeDatabasePath(path);
  return {
    path,
    name: db?.name ?? humanized.name,
    singularName: db?.singularName ?? humanized.singularName,
    href: `/records/${path}`,
  };
}

function recordHref(recordId: string): string {
  return `/records/item/${recordId}`;
}

function formatShortTimestamp(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function formatScalarText(value: unknown, column: RecordColumn): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  if (column.kind === "number" && typeof value === "number") {
    return formatRecordNumber(value, column.config);
  }
  if (column.kind === "boolean" && typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  if (column.kind === "date" && typeof value === "string") {
    return value.length > 10 ? value.slice(0, 10) : value;
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const joined = value.filter((item) => typeof item === "string").join(", ");
    return joined || undefined;
  }
  return undefined;
}

function excerptFromBody(body: string | null | undefined): string | undefined {
  if (!body) return undefined;
  const cleaned = body
    .replace(/^#+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 180 ? `${cleaned.slice(0, 177)}…` : cleaned;
}

function findStatusColumn(columns: readonly RecordColumn[]): RecordColumn | undefined {
  return (
    columns.find((col) => col.archivedAt == null && col.kind === "status") ??
    columns.find(
      (col) =>
        col.archivedAt == null &&
        col.kind === "select" &&
        col.key.toLowerCase() === "status",
    )
  );
}

function resolveRecordStatus(
  record: CompanyRecordDetail,
  columns: readonly RecordColumn[],
  optionsIndex: Map<string, Map<string, IndexedRecordOption>>,
): IndexedRecordOption | undefined {
  const statusCol = findStatusColumn(columns);
  if (!statusCol) return undefined;
  const raw = getRecordScalarValue(record, statusCol);
  return resolveIndexedOption(optionsIndex.get(statusCol.id), raw) ?? undefined;
}

function buildRecordSummary(
  record: CompanyRecordDetail,
  db: RecordDatabaseDetail | undefined,
): ChatRecordSummary {
  const columns = (db?.columns ?? []).filter((col) => col.archivedAt == null);
  const optionsIndex = buildColumnOptionsIndex(columns);
  const statusCol = findStatusColumn(columns);
  const status = resolveRecordStatus(record, columns, optionsIndex);

  const properties: ChatRecordPropertyValue[] = [];
  for (const col of columns) {
    if (col.id === statusCol?.id) continue;
    if (properties.length >= 6) break;

    if (col.kind === "relation") {
      const rels = getRecordRelationItems(record, col).filter((r) => !r.redacted);
      if (rels.length === 0) continue;
      properties.push({
        key: col.key,
        label: col.name,
        kind: col.kind,
        relations: rels.map((r) => ({
          id: r.id,
          title: r.title,
          href: recordHref(r.id),
        })),
      });
      continue;
    }

    if (col.kind === "files") {
      const files = getRecordAttachmentItems(record, col);
      if (files.length === 0) continue;
      properties.push({
        key: col.key,
        label: col.name,
        kind: col.kind,
        value:
          files.length === 1
            ? files[0]!.filename
            : `${files.length} files`,
        mono: true,
      });
      continue;
    }

    const raw = getRecordScalarValue(record, col);
    if (col.kind === "select" || col.kind === "status") {
      const option = resolveIndexedOption(optionsIndex.get(col.id), raw);
      if (option) {
        properties.push({ key: col.key, label: col.name, kind: col.kind, option });
        continue;
      }
    }
    if (col.kind === "multi_select" && Array.isArray(raw)) {
      const opts = raw
        .map((v) => resolveIndexedOption(optionsIndex.get(col.id), v))
        .filter((opt): opt is IndexedRecordOption => opt !== null);
      if (opts.length > 0) {
        properties.push({ key: col.key, label: col.name, kind: col.kind, options: opts });
        continue;
      }
    }
    const text = formatScalarText(raw, col);
    if (!text) continue;
    properties.push({
      key: col.key,
      label: col.name,
      kind: col.kind,
      value: text,
      mono: col.kind === "number" || col.kind === "date",
    });
  }

  // Fallback if database schema hasn't loaded yet: show non-empty projected properties.
  if (columns.length === 0 && record.properties) {
    for (const [key, raw] of Object.entries(record.properties)) {
      if (properties.length >= 6) break;
      if (raw === null || raw === undefined || raw === "") continue;
      const text =
        typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean"
          ? String(raw)
          : undefined;
      if (!text) continue;
      properties.push({
        key,
        label: key.replace(/[-_]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase()),
        kind: "text",
        value: text,
      });
    }
  }

  return {
    id: record.id,
    recordKey: record.recordKey ?? record.id.slice(0, 8),
    title: record.title,
    href: recordHref(record.id),
    database: toDatabaseRef(record.databaseId, record.databasePath ?? null, db),
    status,
    generation: record.generation,
    updatedAt: formatShortTimestamp(record.updatedAt),
    excerpt: excerptFromBody(record.body ?? record.document?.body),
    properties,
    linkedTasks: record.linkedIssues
      .filter((issue) => Boolean(issue.identifier))
      .slice(0, 3)
      .map((issue) => ({
        identifier: issue.identifier!,
        title: issue.title,
        href: `/issues/${issue.identifier}`,
      })),
  };
}

function selectTableColumns(
  db: RecordDatabaseDetail | undefined,
  records: readonly CompanyRecordDetail[],
): {
  columns: ChatRecordTableColumn[];
  sourceColumns: RecordColumn[];
  statusCol: RecordColumn | undefined;
  optionsIndex: Map<string, Map<string, IndexedRecordOption>>;
} {
  const activeCols = (db?.columns ?? []).filter((col) => col.archivedAt == null);
  const statusCol = findStatusColumn(activeCols);
  const optionsIndex = buildColumnOptionsIndex(activeCols);

  const candidates = activeCols.filter(
    (col) => col.id !== statusCol?.id && col.kind !== "json" && col.kind !== "files",
  );
  // Prefer columns that have at least one populated value across the batch.
  const populated = candidates.filter((col) =>
    records.some((rec) => {
      if (col.kind === "relation") {
        return getRecordRelationItems(rec, col).some((r) => !r.redacted);
      }
      const val = getRecordScalarValue(rec, col);
      return val !== null && val !== undefined && val !== "";
    }),
  );
  const chosen = (populated.length > 0 ? populated : candidates).slice(0, 3);
  const columns: ChatRecordTableColumn[] = chosen.map((col) => ({
    key: col.key,
    label: col.name,
    kind: col.kind,
    align: col.kind === "number" ? "right" : "left",
    mono: col.kind === "number" || col.kind === "date",
  }));
  return { columns, sourceColumns: chosen, statusCol, optionsIndex };
}

function formatMultiSelectLabels(
  raw: unknown,
  colOptions: Map<string, IndexedRecordOption> | undefined,
): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  const labels = raw
    .map((item) => {
      const resolved = resolveIndexedOption(colOptions, item);
      if (resolved) return resolved.label;
      return typeof item === "string" ? item : undefined;
    })
    .filter((label): label is string => Boolean(label));
  return labels.length > 0 ? labels.join(", ") : undefined;
}

function buildTableRow(
  record: CompanyRecordDetail,
  mutation: RecordMutationKind,
  sourceColumns: readonly RecordColumn[],
  statusCol: RecordColumn | undefined,
  optionsIndex: Map<string, Map<string, IndexedRecordOption>>,
): ChatRecordTableRow {
  const status = statusCol
    ? resolveIndexedOption(optionsIndex.get(statusCol.id), getRecordScalarValue(record, statusCol)) ?? undefined
    : undefined;
  const cells: ChatRecordTableRow["cells"] = {};
  for (const col of sourceColumns) {
    if (col.kind === "relation") {
      const first = getRecordRelationItems(record, col).find((r) => !r.redacted);
      if (first) {
        cells[col.key] = {
          relation: { id: first.id, title: first.title, href: recordHref(first.id) },
        };
      }
      continue;
    }
    const raw = getRecordScalarValue(record, col);
    if (col.kind === "select" || col.kind === "status") {
      const opt = resolveIndexedOption(optionsIndex.get(col.id), raw);
      if (opt) {
        cells[col.key] = { option: opt };
        continue;
      }
    }
    if (col.kind === "multi_select") {
      const multiLabel = formatMultiSelectLabels(raw, optionsIndex.get(col.id));
      if (multiLabel) {
        cells[col.key] = { text: multiLabel };
      }
      continue;
    }
    const text = formatScalarText(raw, col);
    if (text) {
      cells[col.key] = {
        text,
        mono: col.kind === "number" || col.kind === "date",
      };
    }
  }
  return {
    id: record.id,
    recordKey: record.recordKey ?? record.id.slice(0, 8),
    title: record.title,
    href: recordHref(record.id),
    mutation,
    status,
    cells,
  };
}

function buildUpdatedDiffs(
  record: CompanyRecordDetail,
  db: RecordDatabaseDetail | undefined,
  receipt: MergedRecordMutation,
): { diffs: ChatRecordFieldDiff[]; notesSummary?: string } {
  const columns = (db?.columns ?? []).filter((col) => col.archivedAt == null);
  const optionsIndex = buildColumnOptionsIndex(columns);
  const colByKeyOrId = new Map<string, RecordColumn>();
  for (const col of columns) {
    colByKeyOrId.set(col.key, col);
    colByKeyOrId.set(col.id, col);
  }
  const seenColumnIds = new Set<string>();
  const diffs: ChatRecordFieldDiff[] = [];

  if (receipt.fields.has("title")) {
    diffs.push({
      key: "title",
      label: "Title",
      kind: "text",
      after: { text: record.title },
    });
  }

  for (const propKey of receipt.propertyKeys) {
    const col = colByKeyOrId.get(propKey);
    if (col) {
      if (seenColumnIds.has(col.id)) continue;
      seenColumnIds.add(col.id);
      if (col.kind === "relation") {
        const relationItems = getRecordRelationItems(record, col);
        const visibleTitles = relationItems
          .filter((item) => !item.redacted)
          .map((item) => item.title);
        const relationText =
          visibleTitles.length > 0
            ? visibleTitles.join(", ")
            : relationItems.length > 0
              ? "Restricted record"
              : "Cleared";
        diffs.push({
          key: col.key,
          label: col.name,
          kind: col.kind,
          after: { text: relationText },
        });
        continue;
      }
      const raw = getRecordScalarValue(record, col);
      if (col.kind === "select" || col.kind === "status") {
        const opt = resolveIndexedOption(optionsIndex.get(col.id), raw);
        if (opt) {
          diffs.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            after: { option: opt },
          });
          continue;
        }
      }
      const text =
        col.kind === "multi_select"
          ? formatMultiSelectLabels(raw, optionsIndex.get(col.id))
          : formatScalarText(raw, col);
      const isCleared =
        raw === null ||
        raw === undefined ||
        raw === "" ||
        (Array.isArray(raw) && raw.length === 0);
      diffs.push({
        key: col.key,
        label: col.name,
        kind: col.kind,
        after: {
          text: text ?? (isCleared ? "Cleared" : "Updated"),
          mono: col.kind === "number" || col.kind === "date",
        },
      });
    } else {
      const raw = record.properties?.[propKey];
      const text =
        typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean"
          ? String(raw)
          : "Updated";
      diffs.push({
        key: propKey,
        label: propKey.replace(/[-_]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase()),
        kind: "text",
        after: { text },
      });
    }
  }

  if (receipt.attachmentFilenames.length > 0) {
    diffs.push({
      key: "attachments",
      label: "Attachments",
      kind: "files",
      deltaLabel: `+${receipt.attachmentFilenames.length} attached (${receipt.attachmentFilenames[0]})`,
    });
  }

  let notesSummary: string | undefined;
  if (receipt.documentUpdated || receipt.fields.has("body")) {
    notesSummary = "Page body updated";
  }

  return { diffs, notesSummary };
}

interface MergedRecordMutation {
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

function groupReceiptsIntoBursts(receipts: readonly RecordActivityReceipt[]): RecordActivityReceipt[][] {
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

function mergeBurstByRecord(burst: readonly RecordActivityReceipt[]): MergedRecordMutation[] {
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

/**
 * Pure mapper turning raw `record.*` activity events + authorized record/database
 * reads into rich chat thread items (matching `projectCreatedItems` / `skillCreatedItems`).
 */
export interface BuildRecordActivityOptions {
  failedRecordErrors?: ReadonlyMap<string, string>;
  omittedRecordIds?: ReadonlySet<string>;
}

export function buildRecordActivityItems(
  events: readonly ActivityEvent[],
  recordsById: ReadonlyMap<string, CompanyRecordDetail>,
  databasesById: ReadonlyMap<string, RecordDatabaseDetail>,
  redactedRecordIds: ReadonlySet<string> = new Set(),
  redactedDatabaseIds: ReadonlySet<string> = new Set(),
  options?: BuildRecordActivityOptions,
): TaskChatRecordActivityItem[] {
  const failedRecordErrors = options?.failedRecordErrors;
  const omittedRecordIds = options?.omittedRecordIds;
  const receipts = extractRecordActivityReceipts(events);
  const bursts = groupReceiptsIntoBursts(receipts);
  const items: TaskChatRecordActivityItem[] = [];

  for (const burst of bursts) {
    const merged = mergeBurstByRecord(burst);
    if (merged.length === 0) continue;
    const latestTimestamp = merged.reduce(
      (max, entry) => (entry.latestMs > max.ms ? { ms: entry.latestMs, ts: entry.latestTimestamp } : max),
      { ms: -Infinity, ts: burst[burst.length - 1]!.timestamp },
    ).ts;
    const burstKey = burst[0]!.runId
      ? `record-activity:run:${burst[0]!.runId}:${burst[0]!.eventId}`
      : `record-activity:event:${burst[0]!.eventId}`;

    // Partition into hydrated vs redacted vs unhydrated (e.g. beyond fetch cap).
    const hydrated: Array<{ entry: MergedRecordMutation; record: CompanyRecordDetail }> = [];
    const redacted: MergedRecordMutation[] = [];
    const nonRedacted: MergedRecordMutation[] = [];
    for (const entry of merged) {
      const rec = recordsById.get(entry.recordId);
      if (
        entry.redacted ||
        redactedRecordIds.has(entry.recordId) ||
        (entry.databaseId != null && redactedDatabaseIds.has(entry.databaseId)) ||
        (rec != null && redactedDatabaseIds.has(rec.databaseId))
      ) {
        redacted.push(entry);
        continue;
      }
      nonRedacted.push(entry);
      if (rec) {
        hydrated.push({ entry, record: rec });
      }
    }

    // If all records in this burst are redacted, render a single redacted notice card.
    if (hydrated.length === 0 && redacted.length > 0 && nonRedacted.length === 0) {
      items.push({
        id: burstKey,
        kind: "record_activity",
        timestamp: latestTimestamp,
        presentation: {
          variant: "redacted",
          notice: {
            kind: "redacted",
            databasePath: "Restricted database",
            message: "Restricted record",
            detail:
              redacted.length === 1
                ? "This record belongs to a restricted database. You don’t have read access to view its fields here."
                : `${redacted.length} records belong to a restricted database. You don’t have read access to view their fields here.`,
          },
        },
      });
      continue;
    }

    if (hydrated.length === 0) {
      const failedEntries: MergedRecordMutation[] = [];
      const omittedEntries: MergedRecordMutation[] = [];
      let pendingCount = 0;
      for (const entry of nonRedacted) {
        if (failedRecordErrors?.has(entry.recordId)) {
          failedEntries.push(entry);
        } else if (omittedRecordIds?.has(entry.recordId)) {
          omittedEntries.push(entry);
        } else {
          pendingCount += 1;
        }
      }

      // Still loading — wait until in-flight record reads settle before showing
      // an error or fallback summary.
      if (pendingCount > 0) continue;

      if (failedEntries.length > 0) {
        const firstEntry = failedEntries[0]!;
        const db = firstEntry.databaseId ? databasesById.get(firstEntry.databaseId) : undefined;
        const dbPath = db?.path ?? firstEntry.databasePath ?? "records";
        const firstError = failedRecordErrors?.get(firstEntry.recordId);
        items.push({
          id: burstKey,
          kind: "record_activity",
          timestamp: latestTimestamp,
          presentation: {
            variant: "error",
            recordIds: failedEntries.map((entry) => entry.recordId),
            notice: {
              kind: "error",
              databasePath: dbPath,
              message:
                failedEntries.length === 1
                  ? "Couldn’t load record"
                  : `Couldn’t load ${failedEntries.length} records`,
              detail:
                firstError && firstError.trim().length > 0
                  ? firstError
                  : "A network or server error prevented loading this record. Try again.",
            },
          },
        });
        continue;
      }

      if (omittedEntries.length === 0) continue;
    }

    // 1. All archived -> CleanupArchiveCard (requires hydrated items)
    if (hydrated.length > 0 && nonRedacted.every((entry) => entry.mutation === "archived")) {
      items.push({
        id: burstKey,
        kind: "record_activity",
        timestamp: latestTimestamp,
        presentation: {
          variant: "cleanup",
          totalCount: nonRedacted.length,
          items: hydrated.map(({ entry, record }) => ({
            id: record.id,
            title: record.title,
            databasePath:
              record.databasePath ??
              databasesById.get(record.databaseId)?.path ??
              entry.databasePath ??
              "records",
            reason: "Archived during this run",
            archivedAt: formatShortTimestamp(record.archivedAt ?? entry.latestTimestamp) ?? "Just now",
            archived: record.archivedAt != null,
          })),
        },
      });
      continue;
    }

    // 2. Single record -> SingleRecordCard (created) or UpdatedRecordDiffCard (updated)
    if (nonRedacted.length === 1 && hydrated.length === 1) {
      const { entry, record } = hydrated[0]!;
      const db = databasesById.get(record.databaseId);
      const summary = buildRecordSummary(record, db);
      if (entry.mutation === "updated") {
        const { diffs, notesSummary } = buildUpdatedDiffs(record, db, entry);
        if (diffs.length > 0 || notesSummary) {
          items.push({
            id: burstKey,
            kind: "record_activity",
            timestamp: latestTimestamp,
            presentation: {
              variant: "updated",
              record: summary,
              diffs,
              notesSummary,
            },
          });
          continue;
        }
      }
      items.push({
        id: burstKey,
        kind: "record_activity",
        timestamp: latestTimestamp,
        presentation: {
          variant: "single",
          record: summary,
        },
      });
      continue;
    }

    // 3. Multiple records: group all non-redacted receipts by database so totals
    // remain accurate even when a large burst exceeds the client hydration cap.
    const hydratedByDb = new Map<
      string,
      Array<{ entry: MergedRecordMutation; record: CompanyRecordDetail }>
    >();
    const allEntriesByDb = new Map<string, MergedRecordMutation[]>();
    const hydratedMap = new Map(hydrated.map((pair) => [pair.entry.recordId, pair]));

    for (const entry of nonRedacted) {
      const pair = hydratedMap.get(entry.recordId);
      const dbId = pair?.record.databaseId ?? entry.databaseId ?? "unknown";
      const allList = allEntriesByDb.get(dbId);
      if (allList) allList.push(entry);
      else allEntriesByDb.set(dbId, [entry]);

      if (pair) {
        const hydList = hydratedByDb.get(dbId);
        if (hydList) hydList.push(pair);
        else hydratedByDb.set(dbId, [pair]);
      }
    }

    const activeDbIds = Array.from(allEntriesByDb.keys()).filter(
      (dbId) => (hydratedByDb.get(dbId)?.length ?? 0) > 0,
    );

    if (allEntriesByDb.size === 1 && activeDbIds.length === 1) {
      const dbId = activeDbIds[0]!;
      const pairs = hydratedByDb.get(dbId)!;
      const allEntries = allEntriesByDb.get(dbId)!;
      const db = databasesById.get(dbId);
      const dbRef = toDatabaseRef(dbId, pairs[0]!.record.databasePath ?? null, db);
      const records = pairs.map((p) => p.record);
      const { columns, sourceColumns, statusCol, optionsIndex } = selectTableColumns(db, records);
      const rows = pairs.map(({ entry, record }) =>
        buildTableRow(record, entry.mutation, sourceColumns, statusCol, optionsIndex),
      );
      const totalCount = allEntries.length;
      const createdCount = allEntries.filter((e) => e.mutation === "created").length;
      const updatedCount = allEntries.filter((e) => e.mutation === "updated").length;
      const allCreated = createdCount === totalCount;
      const allUpdated = updatedCount === totalCount;
      const headline = allCreated
        ? `Created ${totalCount} ${dbRef.name.toLowerCase()}`
        : `Updated ${totalCount} ${dbRef.name.toLowerCase()}`;
      const chipLabel = allCreated
        ? `+${createdCount} created`
        : allUpdated
          ? `${updatedCount} updated`
          : `${totalCount} changed`;
      const chipCssVar = allCreated
        ? "--status-task-done"
        : "--status-task-in_progress";

      items.push({
        id: burstKey,
        kind: "record_activity",
        timestamp: latestTimestamp,
        presentation: {
          variant: "table",
          database: dbRef,
          columns,
          rows,
          totalCount,
          headline,
          chipLabel,
          chipCssVar,
          showMutationBadge: !allCreated,
        },
      });
      continue;
    }

    // 4. Multiple databases -> BulkMutationSummaryCard
    const groups: ChatRecordBulkGroup[] = Array.from(allEntriesByDb.entries())
      .map(([dbId, allEntries]) => {
        const pairs = hydratedByDb.get(dbId) ?? [];
        const db = databasesById.get(dbId);
        const fallbackPath =
          pairs[0]?.record.databasePath ??
          allEntries.find((entry) => entry.databasePath)?.databasePath ??
          null;
        const dbRef = toDatabaseRef(dbId, fallbackPath, db);
        const records = pairs.map((p) => p.record);
        const { columns, sourceColumns, statusCol, optionsIndex } = selectTableColumns(db, records);
        const rows = pairs.map(({ entry, record }) =>
          buildTableRow(record, entry.mutation, sourceColumns, statusCol, optionsIndex),
        );
        return {
          id: dbId,
          database: dbRef,
          createdCount: allEntries.filter((e) => e.mutation === "created").length,
          updatedCount: allEntries.filter((e) => e.mutation === "updated").length,
          archivedCount: allEntries.filter((e) => e.mutation === "archived").length,
          columns,
          rows,
          totalCount: allEntries.length,
        };
      });

    const allCreated = nonRedacted.every((entry) => entry.mutation === "created");
    const allArchived = nonRedacted.every((entry) => entry.mutation === "archived");
    const verb = allCreated ? "Created" : allArchived ? "Archived" : "Updated";
    const recordNoun = nonRedacted.length === 1 ? "record" : "records";
    const scopeSuffix =
      groups.length === 1
        ? `in ${groups[0]!.database.name}`
        : `across ${groups.length} databases`;

    items.push({
      id: burstKey,
      kind: "record_activity",
      timestamp: latestTimestamp,
      presentation: {
        variant: "bulk",
        headline: `${verb} ${nonRedacted.length} ${recordNoun} ${scopeSuffix}`,
        groups,
      },
    });
  }

  return items;
}

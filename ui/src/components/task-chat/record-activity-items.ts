import type {
  ActivityEvent,
  CompanyRecordDetail,
  RecordColumn,
  RecordDatabaseDetail,
} from "@paperclipai/shared";
import {
  buildColumnOptionsIndex,
  buildRecordDatabaseHref,
  getRecordScalarValue,
  isRecordUuidLike,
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
import {
  extractRecordActivityReceipts,
  groupReceiptsIntoBursts,
  mergeBurstByRecord,
  RECORD_ACTIVITY_ACTIONS,
  type MergedRecordMutation,
  type RecordActivityReceipt,
} from "./record-activity-bursts";
import {
  excerptFromBody,
  findStatusColumn,
  formatRecordColumnValue,
  formatShortTimestamp,
  recordHref,
  resolveRecordStatus,
  toDatabaseRef,
} from "./record-activity-format";
import { extractRecordMediaPreview } from "./record-activity-media";

export {
  extractRecordActivityReceipts,
  RECORD_ACTIVITY_ACTIONS,
  type RecordActivityReceipt,
};

export type TaskChatRecordActivityCompanionNotice =
  | {
      variant: "redacted";
      notice: ChatRecordEdgeNotice;
    }
  | {
      variant: "error";
      recordIds: string[];
      notice: ChatRecordEdgeNotice;
    };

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
      tableHref?: string;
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
  | TaskChatRecordActivityCompanionNotice;

export interface TaskChatRecordActivityItem {
  id: string;
  kind: "record_activity";
  timestamp: string;
  presentation: TaskChatRecordActivityPresentation;
  supplementaryNotices?: TaskChatRecordActivityCompanionNotice[];
  onRetry?: () => Promise<void> | void;
}

export interface BuildRecordActivityOptions {
  failedRecordErrors?: ReadonlyMap<string, string>;
  omittedRecordIds?: ReadonlySet<string>;
  /**
   * Record IDs currently in flight in an updated batch hydration while
   * placeholder data from the previous batch keeps earlier cards stable.
   * Excluded from `readableEntries` until hydrated so existing cards do not
   * briefly morph into "Limited preview" states mid-fetch.
   */
  pendingRecordIds?: ReadonlySet<string>;
  onRetry?: () => Promise<void> | void;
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

    const formatted = formatRecordColumnValue(record, col, optionsIndex);
    switch (formatted.kind) {
      case "relation":
        if (formatted.visible.length > 0) {
          properties.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            relations: formatted.visible,
          });
        }
        break;
      case "files":
        properties.push({
          key: col.key,
          label: col.name,
          kind: col.kind,
          value:
            formatted.filenames.length === 1
              ? formatted.filenames[0]!
              : `${formatted.filenames.length} files`,
          mono: true,
        });
        break;
      case "option":
        properties.push({
          key: col.key,
          label: col.name,
          kind: col.kind,
          option: formatted.option,
        });
        break;
      case "options":
        if (formatted.allResolved && formatted.options.length > 0) {
          properties.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            options: formatted.options,
          });
        } else {
          properties.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            value: formatted.text,
          });
        }
        break;
      case "text":
        properties.push({
          key: col.key,
          label: col.name,
          kind: col.kind,
          value: formatted.text,
          mono: formatted.mono,
        });
        break;
      case "empty":
      case "opaque":
        break;
    }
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
    media: extractRecordMediaPreview(record, db),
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
      const formatted = formatRecordColumnValue(rec, col, optionsIndex);
      if (formatted.kind === "relation") return formatted.visible.length > 0;
      return formatted.kind !== "empty";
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

function buildTableRow(
  record: CompanyRecordDetail,
  db: RecordDatabaseDetail | undefined,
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
    const formatted = formatRecordColumnValue(record, col, optionsIndex);
    switch (formatted.kind) {
      case "relation":
        if (formatted.visible[0]) {
          cells[col.key] = { relation: formatted.visible[0] };
        }
        break;
      case "option":
        cells[col.key] = { option: formatted.option };
        break;
      case "options":
        cells[col.key] = { text: formatted.text };
        break;
      case "text":
        cells[col.key] = { text: formatted.text, mono: formatted.mono };
        break;
      case "files":
        cells[col.key] = {
          text:
            formatted.filenames.length === 1
              ? formatted.filenames[0]!
              : `${formatted.filenames.length} files`,
          mono: true,
        };
        break;
      case "empty":
      case "opaque":
        break;
    }
  }
  return {
    id: record.id,
    recordKey: record.recordKey ?? record.id.slice(0, 8),
    title: record.title,
    href: recordHref(record.id),
    mutation,
    status,
    media: extractRecordMediaPreview(record, db),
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
      const formatted = formatRecordColumnValue(record, col, optionsIndex);
      switch (formatted.kind) {
        case "relation": {
          const relationText =
            formatted.visible.length > 0
              ? formatted.visible.map((item) => item.title).join(", ")
              : formatted.hasRedacted
                ? "Restricted record"
                : "Cleared";
          diffs.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            after: { text: relationText },
          });
          break;
        }
        case "option":
          diffs.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            after: { option: formatted.option },
          });
          break;
        case "options":
          diffs.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            after: { text: formatted.text, mono: false },
          });
          break;
        case "files":
          diffs.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            after: {
              text:
                formatted.filenames.length === 1
                  ? formatted.filenames[0]!
                  : `${formatted.filenames.length} files`,
              mono: true,
            },
          });
          break;
        case "text":
          diffs.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            after: { text: formatted.text, mono: formatted.mono },
          });
          break;
        case "empty":
          diffs.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            after: { text: "Cleared", mono: col.kind === "number" || col.kind === "date" },
          });
          break;
        case "opaque":
          diffs.push({
            key: col.key,
            label: col.name,
            kind: col.kind,
            after: { text: "Updated", mono: col.kind === "number" || col.kind === "date" },
          });
          break;
      }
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

function buildRedactedCompanionNotice(
  count: number,
  isCompanion: boolean,
): Extract<TaskChatRecordActivityCompanionNotice, { variant: "redacted" }> {
  const detail = isCompanion
    ? count === 1
      ? "1 additional record belongs to a restricted database. You don’t have read access to view its fields here."
      : `${count} additional records belong to a restricted database. You don’t have read access to view their fields here.`
    : count === 1
      ? "This record belongs to a restricted database. You don’t have read access to view its fields here."
      : `${count} records belong to a restricted database. You don’t have read access to view their fields here.`;
  return {
    variant: "redacted",
    notice: {
      kind: "redacted",
      databasePath: "Restricted database",
      message: "Restricted record",
      detail,
    },
  };
}

function buildErrorCompanionNotice(
  failedEntries: readonly MergedRecordMutation[],
  databasesById: ReadonlyMap<string, RecordDatabaseDetail>,
  failedRecordErrors: ReadonlyMap<string, string> | undefined,
): Extract<TaskChatRecordActivityCompanionNotice, { variant: "error" }> {
  const firstEntry = failedEntries[0]!;
  const db = firstEntry.databaseId ? databasesById.get(firstEntry.databaseId) : undefined;
  const dbPath = db?.path ?? firstEntry.databasePath ?? "records";
  const firstError = failedRecordErrors?.get(firstEntry.recordId);
  return {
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
  };
}

function buildReadablePresentation(
  readableEntries: readonly MergedRecordMutation[],
  hydrated: readonly { entry: MergedRecordMutation; record: CompanyRecordDetail }[],
  databasesById: ReadonlyMap<string, RecordDatabaseDetail>,
): TaskChatRecordActivityPresentation {
  if (hydrated.length > 0 && readableEntries.every((entry) => entry.mutation === "archived")) {
    return {
      variant: "cleanup",
      totalCount: readableEntries.length,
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
    };
  }

  if (readableEntries.length === 1 && hydrated.length === 1) {
    const { entry, record } = hydrated[0]!;
    const db = databasesById.get(record.databaseId);
    const summary = buildRecordSummary(record, db);
    if (entry.mutation === "updated") {
      const { diffs, notesSummary } = buildUpdatedDiffs(record, db, entry);
      if (diffs.length > 0 || notesSummary) {
        return {
          variant: "updated",
          record: summary,
          diffs,
          notesSummary,
        };
      }
    }
    return {
      variant: "single",
      record: summary,
    };
  }

  const hydratedByDb = new Map<
    string,
    Array<{ entry: MergedRecordMutation; record: CompanyRecordDetail }>
  >();
  const allEntriesByDb = new Map<string, MergedRecordMutation[]>();
  const hydratedMap = new Map(hydrated.map((pair) => [pair.entry.recordId, pair]));
  const isEntryVisibleInTable = (entry: MergedRecordMutation): boolean => {
    const hydratedRecord = hydratedMap.get(entry.recordId)?.record;
    if (hydratedRecord) return hydratedRecord.archivedAt == null;
    return entry.mutation !== "archived";
  };

  for (const entry of readableEntries) {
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
      buildTableRow(record, db, entry.mutation, sourceColumns, statusCol, optionsIndex),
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

    const recordIds = allEntries
      .filter(isEntryVisibleInTable)
      .map((entry) => entry.recordId)
      .filter(isRecordUuidLike);
    const tableHref = buildRecordDatabaseHref(dbRef.path, {
      ids: recordIds,
      overrideFilters: recordIds.length > 0,
    });

    return {
      variant: "table",
      database: dbRef,
      tableHref,
      columns,
      rows,
      totalCount,
      headline,
      chipLabel,
      chipCssVar,
      showMutationBadge: !allCreated,
    };
  }

  const groups: ChatRecordBulkGroup[] = Array.from(allEntriesByDb.entries()).map(
    ([dbId, allEntries]) => {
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
        buildTableRow(record, db, entry.mutation, sourceColumns, statusCol, optionsIndex),
      );
      const visibleEntries = allEntries.filter(isEntryVisibleInTable);
      const recordIds = visibleEntries
        .map((entry) => entry.recordId)
        .filter(isRecordUuidLike);
      return {
        id: dbId,
        database: dbRef,
        tableHref: buildRecordDatabaseHref(dbRef.path, {
          ids: recordIds,
          overrideFilters: recordIds.length > 0,
        }),
        createdCount: allEntries.filter((e) => e.mutation === "created").length,
        updatedCount: allEntries.filter((e) => e.mutation === "updated").length,
        archivedCount: allEntries.filter((e) => e.mutation === "archived").length,
        visibleCount: visibleEntries.length,
        columns,
        rows,
        totalCount: allEntries.length,
      };
    },
  );

  const allCreated = readableEntries.every((entry) => entry.mutation === "created");
  const allArchived = readableEntries.every((entry) => entry.mutation === "archived");
  const verb = allCreated ? "Created" : allArchived ? "Archived" : "Updated";
  const recordNoun = readableEntries.length === 1 ? "record" : "records";
  const scopeSuffix =
    groups.length === 1
      ? `in ${groups[0]!.database.name}`
      : `across ${groups.length} databases`;

  return {
    variant: "bulk",
    headline: `${verb} ${readableEntries.length} ${recordNoun} ${scopeSuffix}`,
    groups,
  };
}

/**
 * Pure mapper turning raw `record.*` activity events + authorized record/database
 * reads into rich chat thread items (matching `projectCreatedItems` / `skillCreatedItems`).
 */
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
  const pendingRecordIds = options?.pendingRecordIds;
  const onRetry = options?.onRetry;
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

    const hydrated: Array<{ entry: MergedRecordMutation; record: CompanyRecordDetail }> = [];
    const redacted: MergedRecordMutation[] = [];
    const failedEntries: MergedRecordMutation[] = [];
    const omittedEntries: MergedRecordMutation[] = [];
    const pendingEntries: MergedRecordMutation[] = [];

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
      if (rec) {
        hydrated.push({ entry, record: rec });
      } else if (failedRecordErrors?.has(entry.recordId)) {
        failedEntries.push(entry);
      } else if (omittedRecordIds?.has(entry.recordId)) {
        omittedEntries.push(entry);
      } else {
        pendingEntries.push(entry);
      }
    }

    if (hydrated.length === 0 && pendingEntries.length > 0) {
      continue;
    }

    const unhydratedCountedEntries = pendingRecordIds
      ? pendingEntries.filter((entry) => !pendingRecordIds.has(entry.recordId))
      : pendingEntries;
    const readableEntries: MergedRecordMutation[] =
      hydrated.length > 0
        ? [...hydrated.map((pair) => pair.entry), ...omittedEntries, ...unhydratedCountedEntries]
        : omittedEntries;

    if (readableEntries.length > 0) {
      const supplementaryNotices: TaskChatRecordActivityCompanionNotice[] = [];
      if (failedEntries.length > 0) {
        supplementaryNotices.push(
          buildErrorCompanionNotice(failedEntries, databasesById, failedRecordErrors),
        );
      }
      if (redacted.length > 0) {
        supplementaryNotices.push(buildRedactedCompanionNotice(redacted.length, true));
      }
      items.push({
        id: burstKey,
        kind: "record_activity",
        timestamp: latestTimestamp,
        presentation: buildReadablePresentation(readableEntries, hydrated, databasesById),
        ...(supplementaryNotices.length > 0 ? { supplementaryNotices } : {}),
        ...(failedEntries.length > 0 && onRetry ? { onRetry } : {}),
      });
      continue;
    }

    if (failedEntries.length > 0) {
      const supplementaryNotices: TaskChatRecordActivityCompanionNotice[] =
        redacted.length > 0 ? [buildRedactedCompanionNotice(redacted.length, true)] : [];
      items.push({
        id: burstKey,
        kind: "record_activity",
        timestamp: latestTimestamp,
        presentation: buildErrorCompanionNotice(failedEntries, databasesById, failedRecordErrors),
        ...(supplementaryNotices.length > 0 ? { supplementaryNotices } : {}),
        ...(onRetry ? { onRetry } : {}),
      });
      continue;
    }

    if (redacted.length > 0) {
      items.push({
        id: burstKey,
        kind: "record_activity",
        timestamp: latestTimestamp,
        presentation: buildRedactedCompanionNotice(redacted.length, false),
      });
    }
  }

  return items;
}

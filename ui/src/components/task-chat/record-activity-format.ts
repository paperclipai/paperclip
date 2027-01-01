import type {
  CompanyRecordDetail,
  RecordColumn,
  RecordDatabaseDetail,
} from "@paperclipai/shared";
import {
  formatRecordNumber,
  getRecordAttachmentItems,
  getRecordRelationItems,
  getRecordScalarValue,
  resolveIndexedOption,
  type IndexedRecordOption,
} from "@/components/records/record-utils";
import type {
  ChatRecordDatabaseRef,
  ChatRecordRelationChip,
} from "./chat-record-card-types";

export type FormattedRecordColumnValue =
  | { kind: "empty" }
  | { kind: "opaque" }
  | { kind: "relation"; visible: ChatRecordRelationChip[]; hasRedacted: boolean }
  | { kind: "files"; filenames: string[] }
  | { kind: "option"; option: IndexedRecordOption }
  | { kind: "options"; options: IndexedRecordOption[]; text: string; allResolved: boolean }
  | { kind: "text"; text: string; mono: boolean };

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

export function toDatabaseRef(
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
    href: `/databases/${path}`,
  };
}

export function recordHref(recordId: string): string {
  return `/databases/item/${recordId}`;
}

export function formatShortTimestamp(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function excerptFromBody(body: string | null | undefined): string | undefined {
  if (!body) return undefined;
  const cleaned = body
    .replace(/^#+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 180 ? `${cleaned.slice(0, 177)}…` : cleaned;
}

export function findStatusColumn(columns: readonly RecordColumn[]): RecordColumn | undefined {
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

export function resolveRecordStatus(
  record: CompanyRecordDetail,
  columns: readonly RecordColumn[],
  optionsIndex: Map<string, Map<string, IndexedRecordOption>>,
): IndexedRecordOption | undefined {
  const statusCol = findStatusColumn(columns);
  if (!statusCol) return undefined;
  const raw = getRecordScalarValue(record, statusCol);
  return resolveIndexedOption(optionsIndex.get(statusCol.id), raw) ?? undefined;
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

export function formatRecordColumnValue(
  record: CompanyRecordDetail,
  col: RecordColumn,
  optionsIndex: Map<string, Map<string, IndexedRecordOption>>,
): FormattedRecordColumnValue {
  if (col.kind === "relation") {
    const relationItems = getRecordRelationItems(record, col);
    const visible = relationItems
      .filter((item) => !item.redacted)
      .map((item) => ({
        id: item.id,
        title: item.title,
        href: recordHref(item.id),
      }));
    const hasRedacted = relationItems.some((item) => item.redacted);
    return { kind: "relation", visible, hasRedacted };
  }

  if (col.kind === "files") {
    const filenames = getRecordAttachmentItems(record, col).map((file) => file.filename);
    return filenames.length > 0 ? { kind: "files", filenames } : { kind: "empty" };
  }

  const raw = getRecordScalarValue(record, col);
  if (col.kind === "select" || col.kind === "status") {
    const option = resolveIndexedOption(optionsIndex.get(col.id), raw);
    if (option) {
      return { kind: "option", option };
    }
  }

  if (col.kind === "multi_select") {
    if (!Array.isArray(raw) || raw.length === 0) {
      return raw === null || raw === undefined || raw === "" || Array.isArray(raw)
        ? { kind: "empty" }
        : { kind: "opaque" };
    }
    const colOptions = optionsIndex.get(col.id);
    const resolvedOptions: IndexedRecordOption[] = [];
    const labels: string[] = [];
    let allResolved = true;
    for (const item of raw) {
      const resolved = resolveIndexedOption(colOptions, item);
      if (resolved) {
        resolvedOptions.push(resolved);
        labels.push(resolved.label);
      } else if (typeof item === "string" && item.length > 0) {
        allResolved = false;
        labels.push(item);
      } else {
        allResolved = false;
      }
    }
    if (labels.length === 0) {
      return { kind: "opaque" };
    }
    return {
      kind: "options",
      options: resolvedOptions,
      text: labels.join(", "),
      allResolved,
    };
  }

  const text = formatScalarText(raw, col);
  if (text) {
    return {
      kind: "text",
      text,
      mono: col.kind === "number" || col.kind === "date",
    };
  }

  const isEmpty =
    raw === null ||
    raw === undefined ||
    raw === "" ||
    (Array.isArray(raw) && raw.length === 0);
  return isEmpty ? { kind: "empty" } : { kind: "opaque" };
}

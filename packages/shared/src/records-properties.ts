import type {
  RecordColumnConfig,
  RecordColumnKind,
  RecordSelectOption,
  RecordStatusOption,
} from "./types/records.js";

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export interface RecordSchemaColumnLike {
  id: string;
  key: string;
  name: string;
  description?: string | null;
  kind: RecordColumnKind;
  config?: RecordColumnConfig | null;
  required?: boolean;
  position?: number;
  relationTargetDatabaseId?: string | null;
  archivedAt?: string | Date | null;
}

export type RecordPropertiesWriteMode = "create" | "patch";

export type RecordRelationInputOperation =
  | { mode: "replace"; targets: string[] }
  | { mode: "patch"; add: string[]; remove: string[] };

export type RecordPropertyValidationErrorCode =
  | "unknown_column"
  | "archived_column"
  | "duplicate_column_input"
  | "required"
  | "invalid_type"
  | "invalid_option"
  | "invalid_url"
  | "invalid_email"
  | "invalid_date"
  | "cardinality_exceeded";

export interface RecordPropertyValidationIssue {
  path: string;
  columnKey: string;
  columnId: string | null;
  code: RecordPropertyValidationErrorCode;
  message: string;
}

export type NormalizeRecordPropertiesResult =
  | {
      ok: true;
      /** Normalized scalar values keyed by immutable `column.id`. */
      values: Record<string, unknown>;
      /** Normalized relation mutations keyed by immutable `column.id`. */
      relations: Record<string, RecordRelationInputOperation>;
      /** Column IDs explicitly cleared with `null`. */
      clearedColumnIds: string[];
    }
  | {
      ok: false;
      errors: RecordPropertyValidationIssue[];
    };

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function isValidIsoDateOrTimestamp(value: string): boolean {
  const dateOnly = DATE_ONLY_RE.exec(value);
  if (dateOnly) {
    return isValidCalendarDate(
      Number(dateOnly[1]),
      Number(dateOnly[2]),
      Number(dateOnly[3]),
    );
  }
  const dtMatch = ISO_DATETIME_RE.exec(value);
  if (!dtMatch) return false;
  if (
    !isValidCalendarDate(
      Number(dtMatch[1]),
      Number(dtMatch[2]),
      Number(dtMatch[3]),
    )
  ) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isJsonSafeValue(value: unknown): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(isJsonSafeValue);
  }
  if (isPlainRecordObject(value)) {
    return Object.values(value).every(isJsonSafeValue);
  }
  return false;
}

function resolveOptionId(
  options: ReadonlyArray<RecordSelectOption | RecordStatusOption>,
  rawInput: string,
): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  for (const opt of options) {
    if (opt.id === trimmed) return opt.id;
  }
  const lower = trimmed.toLowerCase();
  for (const opt of options) {
    if (opt.key.toLowerCase() === lower) return opt.id;
  }
  for (const opt of options) {
    if (opt.label.trim().toLowerCase() === lower) return opt.id;
  }
  return null;
}

function normalizeStringTargetList(
  raw: unknown,
  basePath: string,
  col: RecordSchemaColumnLike,
  errors: RecordPropertyValidationIssue[],
): string[] | null {
  const items = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
  if (!items) {
    errors.push({
      path: basePath,
      columnKey: col.key,
      columnId: col.id,
      code: "invalid_type",
      message: `Column "${col.name}" (${col.key}) expects a record identifier or array of record identifiers`,
    });
    return null;
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      errors.push({
        path: Array.isArray(raw) ? `${basePath}[${i}]` : basePath,
        columnKey: col.key,
        columnId: col.id,
        code: "invalid_type",
        message: `Relation target in "${col.name}" (${col.key}) must be a non-empty string`,
      });
      return null;
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  return deduped;
}

export function activeSortedRecordColumns(
  columns: readonly RecordSchemaColumnLike[],
): RecordSchemaColumnLike[] {
  return columns
    .filter((col) => col.archivedAt == null)
    .slice()
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.key.localeCompare(b.key));
}

/**
 * Validates and normalizes incoming record `properties` against active `record_columns`:
 * - Accepts properties keyed by either `column.key` or `column.id`.
 * - Resolves `select`/`multi_select`/`status` values passed by option `id`, `key`, or exact case-insensitive `label` into canonical option `id`s.
 * - Extracts `relation` column inputs separately from scalar JSONB `values`.
 * - Enforces field types and `required` rules across `"create"` and `"patch"` modes.
 */
export function normalizeRecordPropertiesInput(
  columns: readonly RecordSchemaColumnLike[],
  inputProperties: Readonly<Record<string, unknown>> | null | undefined,
  opts?: { mode?: RecordPropertiesWriteMode },
): NormalizeRecordPropertiesResult {
  const mode: RecordPropertiesWriteMode = opts?.mode ?? "create";
  const activeColumns = activeSortedRecordColumns(columns);
  const archivedColumns = columns.filter((col) => col.archivedAt != null);

  const activeByKey = new Map<string, RecordSchemaColumnLike>();
  const activeById = new Map<string, RecordSchemaColumnLike>();
  for (const col of activeColumns) {
    activeByKey.set(col.key, col);
    activeById.set(col.id, col);
  }

  const archivedByKeyOrId = new Map<string, RecordSchemaColumnLike>();
  for (const col of archivedColumns) {
    archivedByKeyOrId.set(col.key, col);
    archivedByKeyOrId.set(col.id, col);
  }

  const errors: RecordPropertyValidationIssue[] = [];
  const resolvedInputs = new Map<
    string,
    { rawKey: string; rawValue: unknown; col: RecordSchemaColumnLike }
  >();

  for (const [rawKey, rawValue] of Object.entries(inputProperties ?? {})) {
    const col = activeByKey.get(rawKey) ?? activeById.get(rawKey);
    if (!col) {
      const archived = archivedByKeyOrId.get(rawKey);
      if (archived) {
        errors.push({
          path: `properties.${rawKey}`,
          columnKey: archived.key,
          columnId: archived.id,
          code: "archived_column",
          message: `Column "${archived.name}" (${archived.key}) is archived`,
        });
      } else {
        errors.push({
          path: `properties.${rawKey}`,
          columnKey: rawKey,
          columnId: null,
          code: "unknown_column",
          message: `Unknown column "${rawKey}"`,
        });
      }
      continue;
    }

    if (resolvedInputs.has(col.id)) {
      errors.push({
        path: `properties.${rawKey}`,
        columnKey: col.key,
        columnId: col.id,
        code: "duplicate_column_input",
        message: `Column "${col.name}" (${col.key}) was provided more than once (by key and id)`,
      });
      continue;
    }

    resolvedInputs.set(col.id, { rawKey, rawValue, col });
  }

  const values: Record<string, unknown> = {};
  const relations: Record<string, RecordRelationInputOperation> = {};
  const clearedColumnIds: string[] = [];

  for (const col of activeColumns) {
    const entry = resolvedInputs.get(col.id);
    const fieldPath = `properties.${entry?.rawKey ?? col.key}`;
    const config = col.config ?? {};

    if (!entry || entry.rawValue === undefined) {
      if (mode === "create" && col.kind === "status" && config.defaultOptionId) {
        const optsList = config.options ?? [];
        const resolvedDefault = resolveOptionId(optsList, config.defaultOptionId);
        if (resolvedDefault) {
          values[col.id] = resolvedDefault;
          continue;
        }
      }
      if (mode === "create" && col.required) {
        errors.push({
          path: `properties.${col.key}`,
          columnKey: col.key,
          columnId: col.id,
          code: "required",
          message: `Column "${col.name}" (${col.key}) is required`,
        });
      }
      continue;
    }

    const { rawValue } = entry;

    if (rawValue === null) {
      if (col.required) {
        errors.push({
          path: fieldPath,
          columnKey: col.key,
          columnId: col.id,
          code: "required",
          message: `Column "${col.name}" (${col.key}) is required and cannot be null`,
        });
        continue;
      }
      clearedColumnIds.push(col.id);
      if (col.kind === "relation") {
        relations[col.id] = { mode: "replace", targets: [] };
      } else if (mode === "patch") {
        values[col.id] = null;
      }
      continue;
    }

    switch (col.kind) {
      case "text": {
        if (typeof rawValue !== "string") {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Column "${col.name}" (${col.key}) expects a string`,
          });
          break;
        }
        if (col.required && rawValue.trim().length === 0) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "required",
            message: `Column "${col.name}" (${col.key}) is required and cannot be empty`,
          });
          break;
        }
        values[col.id] = rawValue;
        break;
      }

      case "number": {
        if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Column "${col.name}" (${col.key}) expects a finite number`,
          });
          break;
        }
        if (config.format === "integer" && !Number.isInteger(rawValue)) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Column "${col.name}" (${col.key}) expects an integer`,
          });
          break;
        }
        values[col.id] = rawValue;
        break;
      }

      case "boolean": {
        if (typeof rawValue !== "boolean") {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Column "${col.name}" (${col.key}) expects a boolean`,
          });
          break;
        }
        values[col.id] = rawValue;
        break;
      }

      case "select":
      case "status": {
        if (typeof rawValue !== "string") {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Column "${col.name}" (${col.key}) expects an option string`,
          });
          break;
        }
        const options = config.options ?? [];
        const optionId = resolveOptionId(options, rawValue);
        if (!optionId) {
          const allowed = options.map((o) => o.key).join(", ");
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_option",
            message: allowed
              ? `Invalid option "${rawValue}" for "${col.name}" (${col.key}); expected one of: ${allowed}`
              : `Column "${col.name}" (${col.key}) has no configured options`,
          });
          break;
        }
        values[col.id] = optionId;
        break;
      }

      case "multi_select": {
        if (!Array.isArray(rawValue)) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Column "${col.name}" (${col.key}) expects an array of option strings`,
          });
          break;
        }
        const options = config.options ?? [];
        const resolvedIds: string[] = [];
        const seen = new Set<string>();
        let hadItemError = false;

        for (let i = 0; i < rawValue.length; i += 1) {
          const item = rawValue[i];
          if (typeof item !== "string") {
            errors.push({
              path: `${fieldPath}[${i}]`,
              columnKey: col.key,
              columnId: col.id,
              code: "invalid_type",
              message: `Option in "${col.name}" (${col.key}) must be a string`,
            });
            hadItemError = true;
            continue;
          }
          const optionId = resolveOptionId(options, item);
          if (!optionId) {
            const allowed = options.map((o) => o.key).join(", ");
            errors.push({
              path: `${fieldPath}[${i}]`,
              columnKey: col.key,
              columnId: col.id,
              code: "invalid_option",
              message: allowed
                ? `Invalid option "${item}" for "${col.name}" (${col.key}); expected one of: ${allowed}`
                : `Column "${col.name}" (${col.key}) has no configured options`,
            });
            hadItemError = true;
            continue;
          }
          if (!seen.has(optionId)) {
            seen.add(optionId);
            resolvedIds.push(optionId);
          }
        }

        if (hadItemError) break;
        if (col.required && resolvedIds.length === 0) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "required",
            message: `Column "${col.name}" (${col.key}) requires at least one selected option`,
          });
          break;
        }
        values[col.id] = resolvedIds;
        break;
      }

      case "date": {
        if (typeof rawValue !== "string" || !isValidIsoDateOrTimestamp(rawValue.trim())) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_date",
            message: `Column "${col.name}" (${col.key}) expects an ISO-8601 date (YYYY-MM-DD) or timestamp`,
          });
          break;
        }
        values[col.id] = rawValue.trim();
        break;
      }

      case "url": {
        if (typeof rawValue !== "string" || !isValidHttpUrl(rawValue.trim())) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_url",
            message: `Column "${col.name}" (${col.key}) expects a valid HTTP(S) URL`,
          });
          break;
        }
        values[col.id] = rawValue.trim();
        break;
      }

      case "email": {
        if (typeof rawValue !== "string" || !EMAIL_RE.test(rawValue.trim())) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_email",
            message: `Column "${col.name}" (${col.key}) expects a valid email address`,
          });
          break;
        }
        values[col.id] = rawValue.trim();
        break;
      }

      case "user":
      case "agent": {
        if (config.multiple) {
          if (!Array.isArray(rawValue)) {
            errors.push({
              path: fieldPath,
              columnKey: col.key,
              columnId: col.id,
              code: "invalid_type",
              message: `Column "${col.name}" (${col.key}) expects an array of ${col.kind} IDs`,
            });
            break;
          }
          const ids: string[] = [];
          const seen = new Set<string>();
          let bad = false;
          for (let i = 0; i < rawValue.length; i += 1) {
            const item = rawValue[i];
            if (typeof item !== "string" || item.trim().length === 0) {
              errors.push({
                path: `${fieldPath}[${i}]`,
                columnKey: col.key,
                columnId: col.id,
                code: "invalid_type",
                message: `Entry in "${col.name}" (${col.key}) must be a non-empty ${col.kind} ID`,
              });
              bad = true;
              continue;
            }
            const trimmed = item.trim();
            if (!seen.has(trimmed)) {
              seen.add(trimmed);
              ids.push(trimmed);
            }
          }
          if (bad) break;
          if (col.required && ids.length === 0) {
            errors.push({
              path: fieldPath,
              columnKey: col.key,
              columnId: col.id,
              code: "required",
              message: `Column "${col.name}" (${col.key}) requires at least one ${col.kind}`,
            });
            break;
          }
          values[col.id] = ids;
        } else {
          if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
            errors.push({
              path: fieldPath,
              columnKey: col.key,
              columnId: col.id,
              code: "invalid_type",
              message: `Column "${col.name}" (${col.key}) expects a non-empty ${col.kind} ID string`,
            });
            break;
          }
          values[col.id] = rawValue.trim();
        }
        break;
      }

      case "files": {
        const rawItems = Array.isArray(rawValue)
          ? rawValue
          : typeof rawValue === "string" || isPlainRecordObject(rawValue)
            ? [rawValue]
            : null;
        if (!rawItems) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Column "${col.name}" (${col.key}) expects an asset ID or array of asset IDs`,
          });
          break;
        }
        const assetIds: string[] = [];
        const seen = new Set<string>();
        let bad = false;
        for (let i = 0; i < rawItems.length; i += 1) {
          const item = rawItems[i];
          const candidateId =
            typeof item === "string"
              ? item.trim()
              : isPlainRecordObject(item) && typeof item.assetId === "string"
                ? item.assetId.trim()
                : "";
          if (!UUID_LIKE_RE.test(candidateId)) {
            errors.push({
              path: Array.isArray(rawValue) ? `${fieldPath}[${i}]` : fieldPath,
              columnKey: col.key,
              columnId: col.id,
              code: "invalid_type",
              message: `File entry in "${col.name}" (${col.key}) must be a valid asset UUID`,
            });
            bad = true;
            continue;
          }
          const lower = candidateId.toLowerCase();
          if (!seen.has(lower)) {
            seen.add(lower);
            assetIds.push(lower);
          }
        }
        if (bad) break;
        if (config.multiple === false && assetIds.length > 1) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "cardinality_exceeded",
            message: `Column "${col.name}" (${col.key}) accepts at most one file`,
          });
          break;
        }
        if (col.required && assetIds.length === 0) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "required",
            message: `Column "${col.name}" (${col.key}) requires at least one file`,
          });
          break;
        }
        values[col.id] = assetIds;
        break;
      }

      case "relation": {
        const cardinality = config.cardinality ?? "many";
        if (
          isPlainRecordObject(rawValue) &&
          (Object.prototype.hasOwnProperty.call(rawValue, "add") ||
            Object.prototype.hasOwnProperty.call(rawValue, "remove"))
        ) {
          const unknownKeys = Object.keys(rawValue).filter(
            (k) => k !== "add" && k !== "remove",
          );
          if (unknownKeys.length > 0) {
            errors.push({
              path: fieldPath,
              columnKey: col.key,
              columnId: col.id,
              code: "invalid_type",
              message: `Relation patch object for "${col.name}" (${col.key}) only supports "add" and "remove"`,
            });
            break;
          }
          const addList =
            rawValue.add !== undefined
              ? normalizeStringTargetList(rawValue.add, `${fieldPath}.add`, col, errors)
              : [];
          const removeList =
            rawValue.remove !== undefined
              ? normalizeStringTargetList(rawValue.remove, `${fieldPath}.remove`, col, errors)
              : [];
          if (!addList || !removeList) break;
          if (cardinality === "one" && addList.length > 1) {
            errors.push({
              path: `${fieldPath}.add`,
              columnKey: col.key,
              columnId: col.id,
              code: "cardinality_exceeded",
              message: `Relation column "${col.name}" (${col.key}) has cardinality "one" and cannot link multiple records`,
            });
            break;
          }
          relations[col.id] = { mode: "patch", add: addList, remove: removeList };
          break;
        }

        const targets = normalizeStringTargetList(rawValue, fieldPath, col, errors);
        if (!targets) break;
        if (cardinality === "one" && targets.length > 1) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "cardinality_exceeded",
            message: `Relation column "${col.name}" (${col.key}) has cardinality "one" and accepts at most one target record`,
          });
          break;
        }
        if (col.required && targets.length === 0) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "required",
            message: `Relation column "${col.name}" (${col.key}) requires at least one linked record`,
          });
          break;
        }
        relations[col.id] = { mode: "replace", targets };
        break;
      }

      case "json": {
        if (
          (!isPlainRecordObject(rawValue) && !Array.isArray(rawValue)) ||
          !isJsonSafeValue(rawValue)
        ) {
          errors.push({
            path: fieldPath,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Column "${col.name}" (${col.key}) expects a JSON object or array`,
          });
          break;
        }
        values[col.id] = rawValue;
        break;
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    values,
    relations,
    clearedColumnIds,
  };
}

/**
 * Merges normalized scalar patch values into stored JSONB `values`,
 * removing keys cleared with `null`.
 */
export function mergeNormalizedRecordValues(
  existingValues: Readonly<Record<string, unknown>> | null | undefined,
  patchValues: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(existingValues ?? {}) };
  for (const [columnId, val] of Object.entries(patchValues)) {
    if (val === null || val === undefined) {
      delete merged[columnId];
    } else {
      merged[columnId] = val;
    }
  }
  return merged;
}

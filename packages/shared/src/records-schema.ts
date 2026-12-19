import type {
  RecordAttachmentMediaKind,
  RecordDatabaseFolderNode,
  RecordDatabaseJsonSchema,
  RecordFilterClause,
  RecordHydratedAttachment,
  RecordHydratedRelationItem,
  RecordSelectOption,
  RecordSortClause,
  RecordStatusOption,
  RecordViewLayout,
} from "./types/records.js";
import {
  activeSortedRecordColumns,
  isPlainRecordObject,
  type RecordSchemaColumnLike,
} from "./records-properties.js";

export * from "./records-properties.js";

export function classifyRecordAttachmentMediaKind(
  contentType: string | null | undefined,
): RecordAttachmentMediaKind {
  const ct = (contentType ?? "").split(";", 1)[0]!.trim().toLowerCase();
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("video/")) return "video";
  if (ct.startsWith("audio/")) return "audio";
  if (
    ct === "application/pdf" ||
    ct.startsWith("text/") ||
    ct === "application/json" ||
    ct.endsWith("+json") ||
    ct.endsWith("+xml") ||
    ct === "application/msword" ||
    ct.startsWith("application/vnd.ms-") ||
    ct.startsWith("application/vnd.openxmlformats-") ||
    ct.startsWith("application/vnd.oasis.opendocument.")
  ) {
    return "document";
  }
  return "file";
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/**
 * Pure TypeScript FIPS 180-4 SHA-256 over UTF-8 strings.
 * Browser-safe (uses standard `TextEncoder` only, with zero `node:crypto` imports).
 */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const bitLenHigh = Math.floor(bitLength / 0x1_0000_0000) >>> 0;
  const bitLenLow = bitLength >>> 0;

  const paddedLength = ((bytes.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, bitLenHigh, false);
  view.setUint32(paddedLength - 4, bitLenLow, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let t = 0; t < 16; t += 1) {
      w[t] = view.getUint32(offset + t * 4, false);
    }
    for (let t = 16; t < 64; t += 1) {
      const w15 = w[t - 15]!;
      const w2 = w[t - 2]!;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let t = 0; t < 64; t += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[t]! + w[t]!) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

function normalizeSlashPathLoose(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
}

/**
 * Enforces POSIX-style prefix exclusivity across Record Database slash-paths:
 * - Exact duplicate: `"aeo/competitors"` vs `"aeo/competitors"`
 * - Leaf-vs-folder collision: `"aeo"` cannot coexist with `"aeo/competitors"`
 * Returns the first colliding path from `existingPaths`, or `null` when valid.
 */
export function findRecordDatabasePathCollision(
  existingPaths: readonly string[],
  candidatePath: string,
  opts?: { ignorePath?: string },
): string | null {
  const candidate = normalizeSlashPathLoose(candidatePath);
  if (!candidate) return null;
  const ignore = opts?.ignorePath ? normalizeSlashPathLoose(opts.ignorePath) : null;

  for (const rawExisting of existingPaths) {
    const existing = normalizeSlashPathLoose(rawExisting);
    if (!existing) continue;
    if (ignore && existing === ignore) continue;
    if (
      existing === candidate ||
      candidate.startsWith(`${existing}/`) ||
      existing.startsWith(`${candidate}/`)
    ) {
      return existing;
    }
  }
  return null;
}

/**
 * Derives a nested lazy folder tree from active Record Database slash-paths.
 * Root-level databases (`"competitors"`) have no folder prefix; nested paths
 * (`"aeo/competitors"`, `"aeo/content/blog-posts"`) materialize folder nodes
 * automatically with rolled-up database and record counts.
 */
export function deriveRecordDatabaseFolders(
  databases: ReadonlyArray<{ path: string; recordCount?: number }>,
): RecordDatabaseFolderNode[] {
  const nodesByPath = new Map<string, RecordDatabaseFolderNode>();

  const ensureNode = (folderPath: string): RecordDatabaseFolderNode => {
    const existing = nodesByPath.get(folderPath);
    if (existing) return existing;

    const segments = folderPath.split("/");
    const name = segments[segments.length - 1]!;
    const parentPath = segments.length > 1 ? segments.slice(0, -1).join("/") : null;
    const node: RecordDatabaseFolderNode = {
      path: folderPath,
      name,
      parentPath,
      depth: segments.length,
      directDatabaseCount: 0,
      databaseCount: 0,
      recordCount: 0,
      children: [],
    };
    nodesByPath.set(folderPath, node);

    if (parentPath) {
      const parent = ensureNode(parentPath);
      parent.children.push(node);
    }
    return node;
  };

  for (const db of databases) {
    const normalizedPath = normalizeSlashPathLoose(db.path);
    if (!normalizedPath) continue;
    const segments = normalizedPath.split("/");
    if (segments.length <= 1) continue;

    const count =
      typeof db.recordCount === "number" && Number.isFinite(db.recordCount) && db.recordCount > 0
        ? Math.floor(db.recordCount)
        : 0;

    const folderSegments = segments.slice(0, -1);
    for (let i = 0; i < folderSegments.length; i += 1) {
      const prefix = folderSegments.slice(0, i + 1).join("/");
      const node = ensureNode(prefix);
      node.databaseCount += 1;
      node.recordCount += count;
      if (i === folderSegments.length - 1) {
        node.directDatabaseCount += 1;
      }
    }
  }

  const sortChildren = (nodes: RecordDatabaseFolderNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name));
    for (const node of nodes) {
      sortChildren(node.children);
    }
  };

  const roots = Array.from(nodesByPath.values()).filter((node) => node.parentPath === null);
  sortChildren(roots);
  return roots;
}

/**
 * Flattens a `deriveRecordDatabaseFolders` tree in pre-order depth-first order.
 */
export function flattenRecordDatabaseFolders(
  nodes: readonly RecordDatabaseFolderNode[],
): RecordDatabaseFolderNode[] {
  const result: RecordDatabaseFolderNode[] = [];
  const visit = (list: readonly RecordDatabaseFolderNode[]) => {
    for (const node of list) {
      result.push(node);
      visit(node.children);
    }
  };
  visit(nodes);
  return result;
}

/**
 * Projects stored `values` (keyed by immutable `column.id`) plus hydrated relation
 * summaries into human/agent-readable `properties` keyed by active `column.key`
 * (converting option `id`s to option `key`s).
 */
export function projectRecordPropertiesOutput(
  columns: readonly RecordSchemaColumnLike[],
  rawValues: Readonly<Record<string, unknown>> | null | undefined,
  relationsByColumnId?: Readonly<Record<string, readonly RecordHydratedRelationItem[]>> | null,
  attachmentsByColumnId?: Readonly<Record<string, readonly RecordHydratedAttachment[]>> | null,
): Record<string, unknown> {
  const activeColumns = activeSortedRecordColumns(columns);
  const values = rawValues ?? {};
  const projected: Record<string, unknown> = {};

  for (const col of activeColumns) {
    const config = col.config ?? {};

    if (col.kind === "relation") {
      const items = relationsByColumnId?.[col.id] ?? [];
      projected[col.key] =
        config.cardinality === "one" ? (items[0] ?? null) : [...items];
      continue;
    }

    if (col.kind === "files") {
      const hydratedItems = attachmentsByColumnId?.[col.id];
      const raw = values[col.id];
      const fallbackIds = Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === "string")
        : typeof raw === "string" && raw
          ? [raw]
          : [];
      const items: RecordHydratedAttachment[] = hydratedItems
        ? [...hydratedItems]
        : fallbackIds.map((assetId) => ({
            id: assetId,
            assetId,
            columnId: col.id,
            filename: assetId,
            contentType: "application/octet-stream",
            byteSize: 0,
            mediaKind: "file" as const,
            contentPath: `/api/assets/${assetId}/content`,
            createdAt: "",
          }));
      projected[col.key] =
        config.multiple === false ? (items[0] ?? null) : items;
      continue;
    }

    const raw = values[col.id];

    if (col.kind === "select" || col.kind === "status") {
      if (typeof raw === "string") {
        const match = (config.options ?? []).find(
          (opt) => opt.id === raw || opt.key === raw,
        );
        projected[col.key] = match ? match.key : null;
      } else {
        projected[col.key] = null;
      }
      continue;
    }

    if (col.kind === "multi_select") {
      if (Array.isArray(raw)) {
        const options = config.options ?? [];
        const keys: string[] = [];
        for (const item of raw) {
          if (typeof item !== "string") continue;
          const match = options.find((opt) => opt.id === item || opt.key === item);
          if (match) keys.push(match.key);
        }
        projected[col.key] = keys;
      } else {
        projected[col.key] = [];
      }
      continue;
    }

    if ((col.kind === "user" || col.kind === "agent") && config.multiple) {
      projected[col.key] = Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === "string")
        : [];
      continue;
    }

    projected[col.key] = raw !== undefined ? raw : null;
  }

  return projected;
}

export interface ComputeRecordNaturalKeyHashInput {
  useTitleInNaturalKey: boolean;
  naturalKeyColumnIds: readonly string[];
  title: string | null | undefined;
  /** Normalized scalar values keyed by `column.id`. */
  values: Readonly<Record<string, unknown>>;
  columns?: readonly RecordSchemaColumnLike[];
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (isPlainRecordObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeJsonValue(value[key]);
    }
    return sorted;
  }
  if (typeof value === "number" && Object.is(value, -0)) {
    return 0;
  }
  if (typeof value === "string") {
    return value.normalize("NFC");
  }
  return value;
}

function canonicalizeNaturalKeyFieldValue(
  rawValue: unknown,
  column?: RecordSchemaColumnLike,
): { present: true; canonical: unknown } | { present: false } {
  if (rawValue === null || rawValue === undefined) {
    return { present: false };
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim().normalize("NFC");
    if (trimmed.length === 0) return { present: false };
    const canonical = column?.kind === "email" ? trimmed.toLowerCase() : trimmed;
    return { present: true, canonical };
  }
  if (typeof rawValue === "number") {
    if (!Number.isFinite(rawValue)) return { present: false };
    return { present: true, canonical: Object.is(rawValue, -0) ? 0 : rawValue };
  }
  if (typeof rawValue === "boolean") {
    return { present: true, canonical: rawValue };
  }
  if (Array.isArray(rawValue)) {
    if (rawValue.length === 0) return { present: false };
    if (
      column?.kind === "multi_select" ||
      column?.kind === "user" ||
      column?.kind === "agent"
    ) {
      const normalized = rawValue
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim().normalize("NFC"))
        .sort();
      if (normalized.length === 0) return { present: false };
      return { present: true, canonical: normalized };
    }
    return { present: true, canonical: canonicalizeJsonValue(rawValue) };
  }
  if (isPlainRecordObject(rawValue)) {
    return { present: true, canonical: canonicalizeJsonValue(rawValue) };
  }
  return { present: false };
}

/**
 * Computes a deterministic 64-char SHA-256 hex digest over a record's configured
 * natural key (`useTitleInNaturalKey` + ordered `naturalKeyColumnIds`).
 * Returns `null` if the database defines no natural key or any constituent field is null/empty.
 */
export function computeRecordNaturalKeyHash(
  input: ComputeRecordNaturalKeyHashInput,
): string | null {
  const { useTitleInNaturalKey, naturalKeyColumnIds, title, values, columns } = input;
  if (!useTitleInNaturalKey && naturalKeyColumnIds.length === 0) {
    return null;
  }

  let canonicalTitle: string | null = null;
  if (useTitleInNaturalKey) {
    const trimmedTitle = typeof title === "string" ? title.trim().normalize("NFC") : "";
    if (trimmedTitle.length === 0) {
      return null;
    }
    canonicalTitle = trimmedTitle;
  }

  const colById = new Map<string, RecordSchemaColumnLike>();
  for (const col of columns ?? []) {
    colById.set(col.id, col);
  }

  const canonicalFields: Array<[string, unknown]> = [];
  for (const columnId of naturalKeyColumnIds) {
    const resolved = canonicalizeNaturalKeyFieldValue(
      values[columnId],
      colById.get(columnId),
    );
    if (!resolved.present) {
      return null;
    }
    canonicalFields.push([columnId, resolved.canonical]);
  }

  const canonicalPayload = JSON.stringify({
    v: 1,
    title: canonicalTitle,
    fields: canonicalFields,
  });
  return sha256Hex(canonicalPayload);
}

/**
 * Generates a Draft 2020-12 JSON Schema for active columns of a Record Database,
 * keyed by `column.key`.
 */
export function deriveRecordDatabaseJsonSchema(
  database: {
    path: string;
    name: string;
    description?: string | null;
    instructions?: string | null;
    schemaVersion?: number;
  },
  columns: readonly RecordSchemaColumnLike[],
): RecordDatabaseJsonSchema {
  const activeColumns = activeSortedRecordColumns(columns);
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];

  for (const col of activeColumns) {
    const config = col.config ?? {};
    const baseMeta: Record<string, unknown> = {
      title: col.name,
      ...(col.description ? { description: col.description } : {}),
      "x-column-id": col.id,
      "x-column-kind": col.kind,
    };

    let fieldSchema: Record<string, unknown>;

    switch (col.kind) {
      case "text":
        fieldSchema = {
          ...baseMeta,
          type: "string",
          ...(col.required ? { minLength: 1 } : {}),
        };
        break;

      case "number":
        fieldSchema = {
          ...baseMeta,
          type: config.format === "integer" ? "integer" : "number",
        };
        break;

      case "boolean":
        fieldSchema = {
          ...baseMeta,
          type: "boolean",
        };
        break;

      case "select":
      case "status": {
        const options = config.options ?? [];
        const defaultOpt =
          col.kind === "status" && config.defaultOptionId
            ? options.find(
                (o) => o.id === config.defaultOptionId || o.key === config.defaultOptionId,
              )
            : undefined;
        fieldSchema = {
          ...baseMeta,
          type: "string",
          enum: options.map((o) => o.key),
          ...(defaultOpt ? { default: defaultOpt.key } : {}),
        };
        break;
      }

      case "multi_select": {
        const options = config.options ?? [];
        fieldSchema = {
          ...baseMeta,
          type: "array",
          items: {
            type: "string",
            enum: options.map((o) => o.key),
          },
          uniqueItems: true,
          ...(col.required ? { minItems: 1 } : {}),
        };
        break;
      }

      case "date":
        fieldSchema = {
          ...baseMeta,
          type: "string",
          format: config.includeTime ? "date-time" : "date",
        };
        break;

      case "url":
        fieldSchema = {
          ...baseMeta,
          type: "string",
          format: "uri",
        };
        break;

      case "email":
        fieldSchema = {
          ...baseMeta,
          type: "string",
          format: "email",
        };
        break;

      case "user":
      case "agent":
        fieldSchema = config.multiple
          ? {
              ...baseMeta,
              type: "array",
              items: { type: "string", minLength: 1 },
              uniqueItems: true,
              ...(col.required ? { minItems: 1 } : {}),
            }
          : {
              ...baseMeta,
              type: "string",
              minLength: 1,
            };
        break;

      case "files":
        fieldSchema =
          config.multiple === false
            ? {
                ...baseMeta,
                type: "string",
                format: "uuid",
                "x-asset-reference": true,
              }
            : {
                ...baseMeta,
                type: "array",
                items: { type: "string", format: "uuid" },
                uniqueItems: true,
                ...(col.required ? { minItems: 1 } : {}),
                "x-asset-reference": true,
              };
        break;

      case "relation": {
        const cardinality = config.cardinality ?? "many";
        fieldSchema =
          cardinality === "one"
            ? {
                ...baseMeta,
                type: "string",
                minLength: 1,
                "x-relation-cardinality": "one",
                ...(col.relationTargetDatabaseId
                  ? { "x-relation-target-database-id": col.relationTargetDatabaseId }
                  : {}),
              }
            : {
                ...baseMeta,
                type: "array",
                items: { type: "string", minLength: 1 },
                uniqueItems: true,
                ...(col.required ? { minItems: 1 } : {}),
                "x-relation-cardinality": "many",
                ...(col.relationTargetDatabaseId
                  ? { "x-relation-target-database-id": col.relationTargetDatabaseId }
                  : {}),
              };
        break;
      }

      case "json":
        fieldSchema = {
          ...baseMeta,
          type: ["object", "array"],
        };
        break;
    }

    properties[col.key] = fieldSchema;
    if (col.required) {
      required.push(col.key);
    }
  }

  const descriptionParts = [database.description?.trim(), database.instructions?.trim()].filter(
    (part): part is string => Boolean(part && part.length > 0),
  );

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `paperclip://record-databases/${database.path}/schema/v${database.schemaVersion ?? 1}`,
    title: database.name,
    ...(descriptionParts.length > 0 ? { description: descriptionParts.join("\n\n") } : {}),
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

export const BUILTIN_RECORD_ID_FILTER_FIELD = "recordId" as const;

const RECORD_ID_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRecordIdFilterField(
  field: string,
  activeColumns?: readonly Pick<RecordSchemaColumnLike, "id" | "key">[],
): boolean {
  const trimmed = field.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower !== "id" && lower !== "recordid" && lower !== "record_id") return false;
  if (
    activeColumns?.some(
      (col) => col.id === trimmed || col.key.toLowerCase() === lower,
    )
  ) {
    return false;
  }
  return true;
}

export function resolveBuiltinRecordIdFilterField(
  activeColumns?: readonly Pick<RecordSchemaColumnLike, "id" | "key">[],
): "recordId" | "record_id" | "id" {
  if (!activeColumns?.length) return BUILTIN_RECORD_ID_FILTER_FIELD;
  const keys = new Set(activeColumns.map((col) => col.key.toLowerCase()));
  if (!keys.has("recordid")) return BUILTIN_RECORD_ID_FILTER_FIELD;
  if (!keys.has("record_id")) return "record_id";
  return "id";
}

export function matchesRecordIdFilterClause(
  recordId: string,
  clause: Pick<RecordFilterClause, "operator" | "value">,
): boolean {
  const actualId = recordId.trim().toLowerCase();
  switch (clause.operator) {
    case "is_empty":
      return false;
    case "is_not_empty":
      return true;
    case "eq": {
      if (clause.value === null) return false;
      const target = String(clause.value ?? "").trim().toLowerCase();
      return RECORD_ID_UUID_RE.test(target) && actualId === target;
    }
    case "neq": {
      if (clause.value === null) return true;
      const target = String(clause.value ?? "").trim().toLowerCase();
      return !RECORD_ID_UUID_RE.test(target) || actualId !== target;
    }
    case "in":
      return (
        Array.isArray(clause.value) &&
        clause.value.some((v) => {
          const target = String(v ?? "").trim().toLowerCase();
          return RECORD_ID_UUID_RE.test(target) && actualId === target;
        })
      );
    case "not_in":
      return (
        !Array.isArray(clause.value) ||
        !clause.value.some((v) => {
          const target = String(v ?? "").trim().toLowerCase();
          return RECORD_ID_UUID_RE.test(target) && actualId === target;
        })
      );
    default:
      return false;
  }
}

const BUILTIN_FILTER_FIELD_MAP: Readonly<Record<string, string>> = {
  title: "title",
  recordkey: "recordKey",
  record_key: "recordKey",
  createdat: "createdAt",
  created_at: "createdAt",
  updatedat: "updatedAt",
  updated_at: "updatedAt",
  haslinkedtasks: "hasLinkedTasks",
  has_linked_tasks: "hasLinkedTasks",
};

const BUILTIN_SORT_FIELD_MAP: Readonly<Record<string, string>> = {
  position: "position",
  title: "title",
  recordkey: "recordKey",
  record_key: "recordKey",
  createdat: "createdAt",
  created_at: "createdAt",
  updatedat: "updatedAt",
  updated_at: "updatedAt",
};

function mapOptionValueForViewRule(
  options: ReadonlyArray<RecordSelectOption | RecordStatusOption> | undefined,
  rawValue: unknown,
  target: "id" | "key",
): unknown {
  if (!options || options.length === 0 || rawValue === undefined || rawValue === null) {
    return rawValue;
  }
  const mapSingle = (item: unknown): unknown => {
    if (typeof item !== "string") return item;
    const trimmed = item.trim();
    if (!trimmed) return item;
    const byId = options.find((opt) => opt.id === trimmed);
    if (byId) return target === "id" ? byId.id : byId.key;
    const lower = trimmed.toLowerCase();
    const byKey = options.find((opt) => opt.key.toLowerCase() === lower);
    if (byKey) return target === "id" ? byKey.id : byKey.key;
    const byLabel = options.find((opt) => opt.label.trim().toLowerCase() === lower);
    if (byLabel) return target === "id" ? byLabel.id : byLabel.key;
    return item;
  };
  return Array.isArray(rawValue) ? rawValue.map(mapSingle) : mapSingle(rawValue);
}

export function canonicalizeRecordViewFilters(
  filters: readonly RecordFilterClause[],
  activeColumns: readonly RecordSchemaColumnLike[],
): { ok: true; filters: RecordFilterClause[] } | { ok: false; message: string } {
  const out: RecordFilterClause[] = [];
  for (const clause of filters) {
    const field = clause.field.trim();
    const lower = field.toLowerCase();
    if (isRecordIdFilterField(field, activeColumns)) {
      out.push({ ...clause, field: resolveBuiltinRecordIdFilterField(activeColumns) });
      continue;
    }
    const builtin = BUILTIN_FILTER_FIELD_MAP[lower];
    if (builtin) {
      out.push({ ...clause, field: builtin });
      continue;
    }
    const col = activeColumns.find(
      (c) => c.id === field || c.key.toLowerCase() === lower,
    );
    if (!col) {
      return { ok: false, message: `Unknown filter field "${clause.field}"` };
    }
    const isOptionKind =
      col.kind === "select" || col.kind === "status" || col.kind === "multi_select";
    if (
      isOptionKind &&
      clause.value !== undefined &&
      clause.value !== null &&
      (clause.operator === "eq" ||
        clause.operator === "neq" ||
        clause.operator === "in" ||
        clause.operator === "not_in")
    ) {
      const opts = col.config?.options ?? [];
      const items = Array.isArray(clause.value) ? clause.value : [clause.value];
      for (const item of items) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (!trimmed) continue;
        const lowerOpt = trimmed.toLowerCase();
        const exists = opts.some(
          (o) =>
            o.id === trimmed ||
            o.key.toLowerCase() === lowerOpt ||
            o.label.trim().toLowerCase() === lowerOpt,
        );
        if (!exists) {
          return {
            ok: false,
            message: `Unknown option "${item}" for column "${col.key}"`,
          };
        }
      }
    }
    const nextValue = isOptionKind
      ? mapOptionValueForViewRule(col.config?.options, clause.value, "id")
      : clause.value;
    out.push({
      ...clause,
      field: col.id,
      ...(clause.value !== undefined ? { value: nextValue } : {}),
    });
  }
  return { ok: true, filters: out };
}

export function canonicalizeRecordViewSorts(
  sorts: readonly RecordSortClause[],
  activeColumns: readonly RecordSchemaColumnLike[],
): { ok: true; sorts: RecordSortClause[] } | { ok: false; message: string } {
  const out: RecordSortClause[] = [];
  for (const sort of sorts) {
    const field = sort.field.trim();
    const lower = field.toLowerCase();
    const builtin = BUILTIN_SORT_FIELD_MAP[lower];
    if (builtin) {
      out.push({ ...sort, field: builtin });
      continue;
    }
    const col = activeColumns.find(
      (c) => c.id === field || c.key.toLowerCase() === lower,
    );
    if (!col) {
      return { ok: false, message: `Unknown sort field "${sort.field}"` };
    }
    if (col.kind === "relation" || col.kind === "files") {
      return {
        ok: false,
        message: `Cannot sort directly by ${col.kind} column "${col.key}"`,
      };
    }
    out.push({ ...sort, field: col.id });
  }
  return { ok: true, sorts: out };
}

export function projectRecordViewFilters(
  filters: readonly RecordFilterClause[],
  activeColumns: readonly RecordSchemaColumnLike[],
): RecordFilterClause[] {
  const out: RecordFilterClause[] = [];
  for (const clause of filters) {
    const field = clause.field.trim();
    const lower = field.toLowerCase();
    if (isRecordIdFilterField(field, activeColumns)) {
      out.push({ ...clause, field: resolveBuiltinRecordIdFilterField(activeColumns) });
      continue;
    }
    const builtin = BUILTIN_FILTER_FIELD_MAP[lower];
    if (builtin) {
      out.push({ ...clause, field: builtin });
      continue;
    }
    const col = activeColumns.find(
      (c) => c.id === field || c.key.toLowerCase() === lower,
    );
    if (!col) continue;
    const isOptionKind =
      col.kind === "select" || col.kind === "status" || col.kind === "multi_select";
    const nextValue = isOptionKind
      ? mapOptionValueForViewRule(col.config?.options, clause.value, "key")
      : clause.value;
    out.push({
      ...clause,
      field: col.key,
      ...(clause.value !== undefined ? { value: nextValue } : {}),
    });
  }
  return out;
}

export function projectRecordViewSorts(
  sorts: readonly RecordSortClause[],
  activeColumns: readonly RecordSchemaColumnLike[],
): RecordSortClause[] {
  const out: RecordSortClause[] = [];
  for (const sort of sorts) {
    const field = sort.field.trim();
    const lower = field.toLowerCase();
    const builtin = BUILTIN_SORT_FIELD_MAP[lower];
    if (builtin) {
      out.push({ ...sort, field: builtin });
      continue;
    }
    const col = activeColumns.find(
      (c) => c.id === field || c.key.toLowerCase() === lower,
    );
    if (!col) continue;
    out.push({ ...sort, field: col.key });
  }
  return out;
}

export function pruneArchivedColumnsFromRecordView(params: {
  layout: RecordViewLayout;
  groupByColumnId: string | null;
  filters: readonly RecordFilterClause[];
  sorts: readonly RecordSortClause[];
  visibleColumnIds: readonly string[] | null;
  archivedColumns: ReadonlyArray<{ id: string; key: string }>;
  remainingActiveColumns: readonly RecordSchemaColumnLike[];
}): {
  changed: boolean;
  layout: RecordViewLayout;
  groupByColumnId: string | null;
  filters: RecordFilterClause[];
  sorts: RecordSortClause[];
  visibleColumnIds: string[] | null;
} {
  const archivedIds = new Set(params.archivedColumns.map((c) => c.id));
  const archivedKeys = new Set(params.archivedColumns.map((c) => c.key.toLowerCase()));
  const matchesArchived = (rawField: string) => {
    const trimmed = rawField.trim();
    return archivedIds.has(trimmed) || archivedKeys.has(trimmed.toLowerCase());
  };

  const nextFilters = params.filters.filter((f) => !matchesArchived(f.field));
  const nextSorts = params.sorts.filter((s) => !matchesArchived(s.field));
  const nextVisible =
    params.visibleColumnIds !== null
      ? params.visibleColumnIds.filter((id) => !archivedIds.has(id))
      : null;

  let nextLayout = params.layout;
  let nextGroupBy = params.groupByColumnId;
  if (nextGroupBy && archivedIds.has(nextGroupBy)) {
    if (nextLayout === "board") {
      const fallback = params.remainingActiveColumns.find(
        (c) => c.kind === "status" || c.kind === "select",
      );
      if (fallback) {
        nextGroupBy = fallback.id;
      } else {
        nextLayout = "table";
        nextGroupBy = null;
      }
    } else {
      nextGroupBy = null;
    }
  }

  const changed =
    nextFilters.length !== params.filters.length ||
    nextSorts.length !== params.sorts.length ||
    (nextVisible !== null &&
      params.visibleColumnIds !== null &&
      nextVisible.length !== params.visibleColumnIds.length) ||
    nextGroupBy !== params.groupByColumnId ||
    nextLayout !== params.layout;

  return {
    changed,
    layout: nextLayout,
    groupByColumnId: nextGroupBy,
    filters: [...nextFilters],
    sorts: [...nextSorts],
    visibleColumnIds: nextVisible,
  };
}

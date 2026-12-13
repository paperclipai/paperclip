import pc from "picocolors";
import {
  RECORD_COLUMN_KINDS,
  RECORD_NUMBER_FORMATS,
  RECORD_RELATION_CARDINALITIES,
  RECORD_STATUS_GROUPS,
  slugifyRecordColumnKey,
  type CompanyRecordDetail,
  type CreateRecordColumnDto,
  type CreateRecordSelectOptionInput,
  type ListRecordDatabasesResponse,
  type QueryCompanyRecordsResponse,
  type RecordColumn,
  type RecordColumnConfigInput,
  type RecordColumnKind,
  type RecordDatabaseDetail,
  type RecordDatabaseFolderNode,
  type RecordExternalRef,
  type RecordFilterClause,
  type RecordFilterOperator,
  type RecordNumberFormat,
  type RecordRelationCardinality,
  type RecordSortClause,
  type RecordStatusGroup,
} from "@paperclipai/shared";
import { parseJsonArg } from "./client.js";

const RECORD_COLUMN_KIND_SET = new Set<string>(RECORD_COLUMN_KINDS);
const RECORD_STATUS_GROUP_SET = new Set<string>(RECORD_STATUS_GROUPS);
const RECORD_CARDINALITY_SET = new Set<string>(RECORD_RELATION_CARDINALITIES);
const RECORD_NUMBER_FORMAT_SET = new Set<string>(RECORD_NUMBER_FORMATS);

export function humanizeSlugLabel(raw: string): string {
  const leaf = raw.trim().split("/").pop() ?? raw.trim();
  const words = leaf
    .split(/[_-\s]+/)
    .map((w) => w.trim())
    .filter(Boolean);
  if (words.length === 0) return "Untitled";
  return words
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function slugifyOptionKey(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[^a-z0-9]+|[_-]+$/g, "")
    .slice(0, 64);
  return slug || "option";
}

function inferStatusGroupForOption(key: string, index: number): RecordStatusGroup {
  if (
    ["not_started", "backlog", "todo", "candidate", "idea", "draft", "queued", "new", "open", "pending"].includes(
      key,
    )
  ) {
    return "not_started";
  }
  if (
    ["done", "won", "published", "completed", "complete", "shipped", "closed", "resolved", "live"].includes(
      key,
    )
  ) {
    return "done";
  }
  if (["cancelled", "canceled", "archived", "dropped", "rejected", "lost"].includes(key)) {
    return "cancelled";
  }
  return index === 0 ? "not_started" : "active";
}

export function parseSelectOptionTokens(
  rawCsv: string,
  kind: "select" | "multi_select" | "status",
): CreateRecordSelectOptionInput[] {
  const parts = rawCsv
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Column kind "${kind}" requires at least one option after "="`);
  }

  return parts.map((token, idx) => {
    let working = token;
    let explicitGroup: RecordStatusGroup | undefined;

    if (kind === "status" && working.includes("@")) {
      const atIdx = working.lastIndexOf("@");
      const groupCandidate = working.slice(atIdx + 1).trim().toLowerCase();
      if (!RECORD_STATUS_GROUP_SET.has(groupCandidate)) {
        throw new Error(
          `Invalid status group "${groupCandidate}" in option "${token}" (expected one of: ${RECORD_STATUS_GROUPS.join(", ")})`,
        );
      }
      explicitGroup = groupCandidate as RecordStatusGroup;
      working = working.slice(0, atIdx).trim();
    }

    let key: string;
    let label: string;
    if (working.includes("|")) {
      const pipeIdx = working.indexOf("|");
      key = slugifyOptionKey(working.slice(0, pipeIdx));
      label = working.slice(pipeIdx + 1).trim() || humanizeSlugLabel(key);
    } else {
      key = slugifyOptionKey(working);
      const hasUpperOrSpace = /[A-Z\s]/.test(working);
      label = hasUpperOrSpace ? working.trim() : humanizeSlugLabel(working);
    }

    return {
      key,
      label,
      ...(kind === "status"
        ? { group: explicitGroup ?? inferStatusGroupForOption(key, idx) }
        : {}),
    };
  });
}

export interface ColumnSpecOverrides {
  name?: string;
  description?: string;
  required?: boolean;
  reverseColumnName?: string;
  reverseColumnKey?: string;
  reverseCardinality?: RecordRelationCardinality;
}

/**
 * Parses ergonomic CLI column specs:
 * - `"intent:select=informational,commercial,transactional"`
 * - `"status:status=candidate,tracking,paused,won"`
 * - `"volume:number"` / `"price:number=currency:USD"` / `"rank:number=integer"`
 * - `"target_queries:relation=aeo/search-queries:many"`
 * - `"published:boolean"`
 */
export function parseRecordColumnSpec(
  rawSpec: string,
  overrides: ColumnSpecOverrides = {},
): CreateRecordColumnDto {
  const trimmed = rawSpec.trim();
  if (!trimmed) {
    throw new Error("Column specification must not be empty");
  }

  const eqIdx = trimmed.indexOf("=");
  const lhs = eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx).trim();
  const rhs = eqIdx === -1 ? undefined : trimmed.slice(eqIdx + 1).trim();

  const colonIdx = lhs.indexOf(":");
  let rawKeyPart = colonIdx === -1 ? lhs : lhs.slice(0, colonIdx).trim();
  let rawKindPart = colonIdx === -1 ? "text" : lhs.slice(colonIdx + 1).trim().toLowerCase();

  let required = Boolean(overrides.required);
  if (rawKeyPart.endsWith("!")) {
    required = true;
    rawKeyPart = rawKeyPart.slice(0, -1).trim();
  }
  if (rawKindPart.endsWith("!")) {
    required = true;
    rawKindPart = rawKindPart.slice(0, -1).trim();
  }

  if (!rawKeyPart) {
    throw new Error(`Invalid column spec "${rawSpec}": missing column key`);
  }
  if (!RECORD_COLUMN_KIND_SET.has(rawKindPart)) {
    throw new Error(
      `Invalid column kind "${rawKindPart}" in "${rawSpec}" (expected one of: ${RECORD_COLUMN_KINDS.join(", ")})`,
    );
  }

  const kind = rawKindPart as RecordColumnKind;
  const key = slugifyRecordColumnKey(rawKeyPart);
  const name = overrides.name?.trim() || humanizeSlugLabel(rawKeyPart);

  const config: RecordColumnConfigInput = {};
  let relationTargetDatabase: string | undefined;

  if (kind === "select" || kind === "multi_select" || kind === "status") {
    if (!rhs) {
      throw new Error(
        `Column spec "${rawSpec}" of kind "${kind}" requires options after "=" (e.g. "${key}:${kind}=opt1,opt2")`,
      );
    }
    const options = parseSelectOptionTokens(rhs, kind);
    config.options = options;
    if (kind === "status" && options[0]?.key) {
      config.defaultOptionKey = options[0].key;
    }
  } else if (kind === "relation") {
    if (!rhs) {
      throw new Error(
        `Relation column spec "${rawSpec}" requires target database after "=" (e.g. "${key}:relation=aeo/search-queries:many")`,
      );
    }
    const relColonIdx = rhs.lastIndexOf(":");
    if (relColonIdx !== -1) {
      const maybeCard = rhs.slice(relColonIdx + 1).trim().toLowerCase();
      if (RECORD_CARDINALITY_SET.has(maybeCard)) {
        relationTargetDatabase = rhs.slice(0, relColonIdx).trim();
        config.cardinality = maybeCard as RecordRelationCardinality;
      } else {
        throw new Error(
          `Invalid relation cardinality "${maybeCard}" in "${rawSpec}" (expected "one" or "many")`,
        );
      }
    } else {
      relationTargetDatabase = rhs.trim();
      config.cardinality = "many";
    }
    if (!relationTargetDatabase) {
      throw new Error(`Relation column spec "${rawSpec}" requires a target database path or ID`);
    }
  } else if (rhs !== undefined && rhs.length > 0) {
    const lowerRhs = rhs.toLowerCase();
    if (kind === "text" && lowerRhs === "multiline") {
      config.multiline = true;
    } else if (kind === "date" && (lowerRhs === "datetime" || lowerRhs === "time" || lowerRhs === "includetime")) {
      config.includeTime = true;
    } else if ((kind === "user" || kind === "agent") && (lowerRhs === "multiple" || lowerRhs === "many")) {
      config.multiple = true;
    } else if (kind === "files") {
      for (const part of lowerRhs.split(",").map((p) => p.trim()).filter(Boolean)) {
        if (part === "single" || part === "one") {
          config.multiple = false;
        } else if (part === "multiple" || part === "many") {
          config.multiple = true;
        } else if (part === "all" || part === "images" || part === "videos" || part === "documents") {
          config.accept = part;
        } else {
          throw new Error(
            `Unexpected files modifier "${part}" in "${rawSpec}" (expected single, multiple, all, images, videos, or documents)`,
          );
        }
      }
    } else if (kind === "number") {
      const [fmtPart, extraPart] = rhs.split(":");
      const fmtLower = (fmtPart ?? "").trim().toLowerCase();
      if (!RECORD_NUMBER_FORMAT_SET.has(fmtLower)) {
        throw new Error(
          `Invalid number format "${fmtPart}" in "${rawSpec}" (expected one of: ${RECORD_NUMBER_FORMATS.join(", ")})`,
        );
      }
      config.format = fmtLower as RecordNumberFormat;
      if (config.format === "currency" && extraPart) {
        config.currencyCode = extraPart.trim().toUpperCase();
      }
    } else {
      throw new Error(`Unexpected modifier "=${rhs}" for column kind "${kind}" in "${rawSpec}"`);
    }
  }

  return {
    key,
    name,
    kind,
    ...(overrides.description !== undefined ? { description: overrides.description } : {}),
    ...(Object.keys(config).length > 0 ? { config } : {}),
    ...(required ? { required: true } : {}),
    ...(relationTargetDatabase ? { relationTargetDatabase } : {}),
    ...(overrides.reverseColumnName ? { reverseColumnName: overrides.reverseColumnName } : {}),
    ...(overrides.reverseColumnKey ? { reverseColumnKey: overrides.reverseColumnKey } : {}),
    ...(overrides.reverseCardinality ? { reverseCardinality: overrides.reverseCardinality } : {}),
  };
}

export function parseNaturalKeyFlag(raw: string): {
  useTitleInNaturalKey: boolean;
  naturalKeyColumns: string[];
} {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") {
    return { useTitleInNaturalKey: false, naturalKeyColumns: [] };
  }
  let useTitleInNaturalKey = false;
  const naturalKeyColumns: string[] = [];
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token.toLowerCase() === "title") {
      useTitleInNaturalKey = true;
    } else {
      naturalKeyColumns.push(token);
    }
  }
  return { useTitleInNaturalKey, naturalKeyColumns };
}

function coerceWhereLiteral(raw: string): unknown {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

const WHERE_OPERATORS: ReadonlyArray<{ token: string; operator: RecordFilterOperator }> = [
  { token: "!~=", operator: "not_contains" },
  { token: "~=", operator: "contains" },
  { token: "!=", operator: "neq" },
  { token: ">=", operator: "gte" },
  { token: "<=", operator: "lte" },
  { token: "=", operator: "eq" },
  { token: ">", operator: "gt" },
  { token: "<", operator: "lt" },
];

export function parseRecordWhereClause(raw: string): RecordFilterClause {
  const expr = raw.trim();
  if (!expr) {
    throw new Error("--where expression must not be empty");
  }
  if (expr.endsWith(":empty")) {
    const field = expr.slice(0, -":empty".length).trim();
    if (!field) throw new Error(`Invalid --where "${raw}"`);
    return { field, operator: "is_empty" };
  }
  if (expr.endsWith(":not_empty")) {
    const field = expr.slice(0, -":not_empty".length).trim();
    if (!field) throw new Error(`Invalid --where "${raw}"`);
    return { field, operator: "is_not_empty" };
  }

  let bestIdx = -1;
  let bestOp: { token: string; operator: RecordFilterOperator } | null = null;
  for (const candidate of WHERE_OPERATORS) {
    const idx = expr.indexOf(candidate.token);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestOp = candidate;
    }
  }

  if (!bestOp || bestIdx <= 0) {
    throw new Error(
      `Invalid --where "${raw}": expected <field><op><value> using =, !=, >=, <=, >, <, or ~=`,
    );
  }

  const field = expr.slice(0, bestIdx).trim();
  const rawVal = expr.slice(bestIdx + bestOp.token.length).trim();
  if (!field) {
    throw new Error(`Invalid --where "${raw}": field name must not be empty`);
  }
  if (rawVal.length === 0) {
    if (bestOp.operator === "eq") return { field, operator: "is_empty" };
    if (bestOp.operator === "neq") return { field, operator: "is_not_empty" };
    throw new Error(`Invalid --where "${raw}": operator "${bestOp.token}" requires a value`);
  }

  return {
    field,
    operator: bestOp.operator,
    value: coerceWhereLiteral(rawVal),
  };
}

export function parseRecordWhereClauses(rawClauses: readonly string[] | undefined): RecordFilterClause[] {
  return (rawClauses ?? []).map(parseRecordWhereClause);
}

export function parseRecordSortClauses(rawSorts: readonly string[] | undefined): RecordSortClause[] {
  const out: RecordSortClause[] = [];
  for (const entry of rawSorts ?? []) {
    for (const part of entry.split(",")) {
      const token = part.trim();
      if (!token) continue;
      if (token.startsWith("-")) {
        const field = token.slice(1).trim();
        if (!field) throw new Error(`Invalid --sort "${entry}"`);
        out.push({ field, direction: "desc" });
      } else if (token.startsWith("+")) {
        const field = token.slice(1).trim();
        if (!field) throw new Error(`Invalid --sort "${entry}"`);
        out.push({ field, direction: "asc" });
      } else if (token.toLowerCase().endsWith(":desc")) {
        const field = token.slice(0, -5).trim();
        if (!field) throw new Error(`Invalid --sort "${entry}"`);
        out.push({ field, direction: "desc" });
      } else if (token.toLowerCase().endsWith(":asc")) {
        const field = token.slice(0, -4).trim();
        if (!field) throw new Error(`Invalid --sort "${entry}"`);
        out.push({ field, direction: "asc" });
      } else {
        out.push({ field: token, direction: "asc" });
      }
    }
  }
  return out;
}

export function parseRecordExternalRefFlag(raw: string): RecordExternalRef {
  const trimmed = raw.trim();
  let url: string | undefined;
  let core = trimmed;

  const urlMatch = /^(.*?)@(https?:\/\/\S+)$/i.exec(trimmed);
  if (urlMatch) {
    core = urlMatch[1]!.trim();
    url = urlMatch[2]!.trim();
  }

  const firstColon = core.indexOf(":");
  const secondColon = firstColon === -1 ? -1 : core.indexOf(":", firstColon + 1);
  if (firstColon <= 0 || secondColon === -1) {
    throw new Error(
      `Invalid --external-ref "${raw}": expected <provider>:<type>:<id>[@<https://url>]`,
    );
  }
  const provider = core.slice(0, firstColon).trim();
  const objectType = core.slice(firstColon + 1, secondColon).trim();
  const externalId = core.slice(secondColon + 1).trim();
  if (!provider || !externalId) {
    throw new Error(
      `Invalid --external-ref "${raw}": provider and external id must be non-empty`,
    );
  }
  return {
    provider,
    objectType: objectType || null,
    externalId,
    ...(url ? { url } : {}),
  };
}

export function parseRecordRelationFlag(raw: string): {
  column: string;
  targetRecords: string[];
} {
  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0) {
    throw new Error(`Invalid --relation "${raw}": expected <column>=<target1,target2>`);
  }
  const column = raw.slice(0, eqIdx).trim();
  const rhs = raw.slice(eqIdx + 1).trim();
  if (!column || !rhs) {
    throw new Error(`Invalid --relation "${raw}": expected non-empty <column>=<target1,target2>`);
  }
  let targetRecords: string[];
  if (rhs.startsWith("[") && rhs.endsWith("]")) {
    const parsed = parseJsonArg(rhs, "--relation targets");
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string" && x.trim().length > 0)) {
      throw new Error(`Invalid --relation "${raw}": JSON array must contain non-empty strings`);
    }
    targetRecords = parsed.map((x) => x.trim());
  } else {
    targetRecords = rhs
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }
  if (targetRecords.length === 0) {
    throw new Error(`Invalid --relation "${raw}": specify at least one target record`);
  }
  return { column, targetRecords };
}

function parseCsvOrJsonArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((x) => String(x).trim()).filter(Boolean);
    }
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function coerceRecordPropertyValue(
  rawVal: string,
  column?: Pick<RecordColumn, "kind" | "config">,
): unknown {
  const trimmed = rawVal.trim();
  if (trimmed === "" || trimmed === "null") {
    return null;
  }

  if (column) {
    switch (column.kind) {
      case "number": {
        const num = Number(trimmed);
        if (!Number.isFinite(num)) {
          throw new Error(`Invalid number "${rawVal}"`);
        }
        return num;
      }
      case "boolean": {
        const lower = trimmed.toLowerCase();
        if (lower === "true" || lower === "1" || lower === "yes") return true;
        if (lower === "false" || lower === "0" || lower === "no") return false;
        throw new Error(`Invalid boolean "${rawVal}" (expected true or false)`);
      }
      case "multi_select":
        return parseCsvOrJsonArray(rawVal);
      case "relation": {
        const card = column.config?.cardinality ?? "many";
        if (card === "one") {
          return trimmed;
        }
        return parseCsvOrJsonArray(rawVal);
      }
      case "user":
      case "agent":
        return column.config?.multiple ? parseCsvOrJsonArray(rawVal) : trimmed;
      case "files":
        return column.config?.multiple === false ? trimmed : parseCsvOrJsonArray(rawVal);
      case "json":
        return parseJsonArg(trimmed, "JSON column value");
      default:
        return rawVal;
    }
  }

  // Schema-less fallback coercion
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      // keep as string
    }
  }
  return rawVal;
}

export function buildRecordPropertiesFromFlags(opts: {
  setFlags?: readonly string[];
  propsJson?: string;
  columns?: readonly RecordColumn[];
}): Record<string, unknown> {
  const properties: Record<string, unknown> = {};

  if (opts.propsJson !== undefined) {
    const parsed = parseJsonArg(opts.propsJson, "--props-json");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("--props-json must be a JSON object");
    }
    Object.assign(properties, parsed);
  }

  for (const item of opts.setFlags ?? []) {
    const eqIdx = item.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Invalid --set "${item}": expected <column>=<value>`);
    }
    const key = item.slice(0, eqIdx).trim();
    const rawVal = item.slice(eqIdx + 1);
    if (!key) {
      throw new Error(`Invalid --set "${item}": column key must not be empty`);
    }
    const col = opts.columns?.find(
      (c) => c.key === key.toLowerCase() || c.id === key,
    );
    properties[col?.key ?? key] = coerceRecordPropertyValue(rawVal, col);
  }

  return properties;
}

function renderFolderNodes(nodes: readonly RecordDatabaseFolderNode[], indent = "  "): void {
  for (const node of nodes) {
    console.log(
      `${indent}${pc.bold(`${node.path}/`)}  ${pc.dim(`(${node.databaseCount} databases, ${node.recordCount} records)`)}`,
    );
    if (node.children.length > 0) {
      renderFolderNodes(node.children, `${indent}  `);
    }
  }
}

export function formatDatabaseListOutput(res: ListRecordDatabasesResponse): void {
  if (res.databases.length === 0) {
    console.log(pc.dim("(no record databases)"));
    return;
  }
  if (res.folders.length > 0) {
    console.log(pc.bold("Folders:"));
    renderFolderNodes(res.folders);
    console.log("");
  }
  console.log(pc.bold(`Databases (${res.databases.length}):`));
  for (const db of res.databases) {
    const recCount = db.recordCount ?? 0;
    const colCount = db.columnCount ?? db.columns?.length ?? 0;
    const archived = db.archivedAt ? pc.yellow(" [archived]") : "";
    const desc = db.description ? pc.dim(` — ${db.description}`) : "";
    console.log(
      `  ${pc.cyan(db.path)}${archived}  ${pc.bold(db.name)}  ${pc.dim(`(${recCount} records, ${colCount} cols)`)}${desc}`,
    );
  }
}

export function formatDatabaseDetailOutput(db: RecordDatabaseDetail): void {
  const archived = db.archivedAt ? pc.yellow(" [archived]") : "";
  console.log(
    `${pc.cyan(pc.bold(db.path))}${archived}  ${pc.bold(db.name)}  ${pc.dim(`(id=${db.id}, v${db.schemaVersion}, ${db.recordCount} records, ${db.accessMode})`)}`,
  );
  const nkParts: string[] = [];
  if (db.useTitleInNaturalKey) nkParts.push("title");
  for (const colId of db.naturalKeyColumnIds) {
    const col = db.columns.find((c) => c.id === colId);
    nkParts.push(col?.key ?? colId);
  }
  if (nkParts.length > 0) {
    console.log(`  naturalKey: ${pc.cyan(nkParts.join(", "))}`);
  }
  if (db.description) {
    console.log(`  description: ${db.description}`);
  }
  if (db.instructions) {
    console.log(`  instructions: ${db.instructions}`);
  }

  console.log("");
  console.log(pc.bold(`Columns (${db.columns.length}):`));
  if (db.columns.length === 0) {
    console.log(pc.dim("  (only built-in title column)"));
  } else {
    for (const col of db.columns) {
      const reqBadge = col.required ? pc.yellow(" *required") : "";
      let detail = "";
      if (col.kind === "select" || col.kind === "multi_select" || col.kind === "status") {
        const opts = (col.config.options ?? []).map((o) => o.key).join(", ");
        detail = pc.dim(` [${opts}]`);
      } else if (col.kind === "relation") {
        const target = col.relationTargetDatabasePath ?? col.relationTargetDatabaseId ?? "?";
        const card = col.config.cardinality ?? "many";
        const paired = col.pairedColumnKey ? ` <-> ${col.pairedColumnKey}` : "";
        detail = pc.dim(` -> ${target} (${card}${paired})`);
      }
      console.log(`  ${pc.cyan(col.key)} (${col.kind})${reqBadge}  ${col.name}${detail}`);
    }
  }

  if (db.views.length > 0) {
    console.log("");
    console.log(pc.bold(`Views (${db.views.length}):`));
    for (const view of db.views) {
      const def = view.isDefault ? pc.dim(" [default]") : "";
      console.log(`  ${view.name} (${view.layout})${def}`);
    }
  }
}

function formatPropertyPreview(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === "object" && item !== null && "title" in item) {
          const r = item as { recordKey?: string | null; title: string; id: string };
          return r.recordKey ?? r.title ?? r.id;
        }
        if (typeof item === "object" && item !== null && "filename" in item && "assetId" in item) {
          const a = item as { filename: string; assetId: string };
          return a.filename || a.assetId;
        }
        return String(item);
      })
      .join(",");
  }
  if (typeof val === "object") {
    if ("title" in (val as Record<string, unknown>) && "id" in (val as Record<string, unknown>)) {
      const r = val as { recordKey?: string | null; title: string; id: string };
      return r.recordKey ?? r.title ?? r.id;
    }
    if ("filename" in (val as Record<string, unknown>) && "assetId" in (val as Record<string, unknown>)) {
      const a = val as { filename: string; assetId: string };
      return a.filename || a.assetId;
    }
    return JSON.stringify(val);
  }
  return String(val);
}

export function formatRecordsQueryOutput(res: QueryCompanyRecordsResponse): void {
  if (res.records.length === 0) {
    console.log(pc.dim("(no records)"));
    return;
  }
  for (const rec of res.records) {
    const keyBadge = rec.recordKey ? pc.cyan(rec.recordKey) : pc.dim(rec.id.slice(0, 8));
    const propPairs = Object.entries(rec.properties)
      .filter(([, v]) => v !== null && v !== undefined && (!Array.isArray(v) || v.length > 0))
      .map(([k, v]) => `${k}=${formatPropertyPreview(v)}`)
      .join(" ");
    const tasks = rec.linkedIssueCount ? pc.dim(` [tasks=${rec.linkedIssueCount}]`) : "";
    console.log(
      `  ${keyBadge}  ${pc.bold(rec.title)}  ${pc.dim(`(v${rec.generation})`)}${propPairs ? `  ${pc.dim(propPairs)}` : ""}${tasks}`,
    );
    if (rec.body) {
      console.log(`    ${pc.dim(rec.body.split("\n")[0] ?? "")}`);
    }
  }
  if (res.nextCursor) {
    console.log(pc.dim(`nextCursor: ${res.nextCursor}  (use --cursor ${res.nextCursor})`));
  }
}

export function formatRecordDetailOutput(rec: CompanyRecordDetail): void {
  const pathPrefix = rec.databasePath ? `${rec.databasePath}  ` : "";
  const keyPart = rec.recordKey ? `key=${rec.recordKey}  ` : "";
  const archived = rec.archivedAt ? pc.yellow(" [archived]") : "";
  console.log(
    `${pc.bold(rec.title)}${archived}  ${pc.dim(`(${pathPrefix}${keyPart}id=${rec.id}  v${rec.generation})`)}`,
  );
  if (rec.externalRef) {
    const urlPart = rec.externalRef.url ? ` (${rec.externalRef.url})` : "";
    console.log(
      `  externalRef: ${rec.externalRef.provider}:${rec.externalRef.objectType ?? ""}:${rec.externalRef.externalId}${urlPart}`,
    );
  }

  const propEntries = Object.entries(rec.properties);
  if (propEntries.length > 0) {
    console.log("");
    console.log(pc.bold("Properties:"));
    for (const [k, v] of propEntries) {
      console.log(`  ${pc.cyan(k)}: ${formatPropertyPreview(v)}`);
    }
  }

  const relEntries = Object.entries(rec.relationsByColumnId ?? {}).filter(
    ([, items]) => items.length > 0,
  );
  if (relEntries.length > 0) {
    console.log("");
    console.log(pc.bold("Relations:"));
    for (const [, items] of relEntries) {
      for (const item of items) {
        const dbPart = item.databasePath ? `${item.databasePath}:` : "";
        const refPart = item.recordKey ?? item.id;
        console.log(`  -> ${pc.cyan(`${dbPart}${refPart}`)}  ${item.title}`);
      }
    }
  }

  if (rec.linkedIssues.length > 0) {
    console.log("");
    console.log(pc.bold(`Linked Tasks (${rec.linkedIssues.length}):`));
    for (const issue of rec.linkedIssues) {
      const ref = issue.identifier ?? issue.issueId;
      const note = issue.note ? pc.dim(` — ${issue.note}`) : "";
      console.log(`  ${pc.cyan(ref)} [${issue.status}] (${issue.relationship})  ${issue.title}${note}`);
    }
  }

  if (rec.body !== null && rec.body.length > 0) {
    const rev = rec.document ? ` (rev ${rec.document.latestRevisionNumber})` : "";
    console.log("");
    console.log(pc.bold(`Body${rev}:`));
    console.log(rec.body);
  }
}

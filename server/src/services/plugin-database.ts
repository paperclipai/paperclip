import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  pluginDatabaseNamespaces,
  pluginMigrations,
  plugins,
} from "@paperclipai/db";
import type {
  PaperclipPluginManifestV1,
  PluginDatabaseCoreReadTable,
  PluginMigrationRecord,
} from "@paperclipai/shared";

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_POSTGRES_IDENTIFIER_LENGTH = 63;

type SqlRef = { schema: string; table: string; keyword: string };
type QualifiedRefPattern =
  | { pattern: RegExp; groups: "keyword-schema-table" }
  | { pattern: RegExp; groups: "schema-table"; keyword: string };

export type PluginDatabaseRuntimeResult<T = Record<string, unknown>> = {
  rows?: T[];
  rowCount?: number;
};

export function derivePluginDatabaseNamespace(
  pluginKey: string,
  namespaceSlug?: string,
): string {
  const hash = createHash("sha256").update(pluginKey).digest("hex").slice(0, 10);
  const slug = (namespaceSlug ?? pluginKey)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_")
    .slice(0, 36) || "plugin";
  const namespace = `plugin_${slug}_${hash}`;
  return namespace.slice(0, MAX_POSTGRES_IDENTIFIER_LENGTH);
}

function assertIdentifier(value: string, label = "identifier"): string {
  if (!IDENTIFIER_RE.test(value)) {
    throw new Error(`Unsafe SQL ${label}: ${value}`);
  }
  return value;
}

function quoteIdentifier(value: string): string {
  return `"${assertIdentifier(value).replaceAll("\"", "\"\"")}"`;
}

function splitSqlStatements(input: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let quote: "'" | "\"" | null = null;
  let lineComment = false;
  let blockComment = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    const next = input[i + 1];

    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (char === quote) {
        if (next === quote) {
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "-" && next === "-") {
      lineComment = true;
      i += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      i += 1;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      continue;
    }
    if (char === ";") {
      const statement = input.slice(start, i).trim();
      if (statement) statements.push(statement);
      start = i + 1;
    }
  }

  const trailing = input.slice(start).trim();
  if (trailing) statements.push(trailing);
  return statements;
}

function lexSqlForScan(input: string, preserveQuotedIdentifiers: boolean): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i += 1;
      out += " ";
      continue;
    }

    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < input.length && depth > 0) {
        if (input[i] === "/" && input[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (input[i] === "*" && input[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth > 0) {
        throw new Error("Plugin SQL contains an unterminated block comment");
      }
      out += " ";
      continue;
    }

    if (ch === "'" || ((ch === "E" || ch === "e") && next === "'")) {
      const isEscape = ch !== "'";
      i += isEscape ? 2 : 1;
      let closed = false;
      while (i < input.length) {
        if (isEscape && input[i] === "\\") {
          i += 2;
          continue;
        }
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new Error("Plugin SQL contains an unterminated string literal");
      }
      out += "''";
      continue;
    }

    if (ch === "\"") {
      let ident = "\"";
      i += 1;
      let closed = false;
      while (i < input.length) {
        if (input[i] === "\"") {
          if (input[i + 1] === "\"") {
            ident += "\"\"";
            i += 2;
            continue;
          }
          ident += "\"";
          i += 1;
          closed = true;
          break;
        }
        ident += input[i];
        i += 1;
      }
      if (!closed) {
        throw new Error("Plugin SQL contains an unterminated quoted identifier");
      }
      out += preserveQuotedIdentifiers ? ident : "\"\"";
      continue;
    }

    if (ch === "$") {
      const rest = input.slice(i);
      const dollarTag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
      if (dollarTag) {
        throw new Error("Plugin SQL contains a disallowed dollar-quoted literal");
      }
    }

    if ((ch === "U" || ch === "u") && next === "&" && (input[i + 2] === "\"" || input[i + 2] === "'")) {
      throw new Error("Plugin SQL contains a disallowed Unicode-escaped literal or identifier");
    }

    out += ch;
    i += 1;
  }
  return out;
}

function stripSqlForKeywordScan(input: string): string {
  return lexSqlForScan(input, false);
}

function stripSqlCommentsAndLiterals(input: string): string {
  return lexSqlForScan(input, true);
}

function normaliseSql(input: string): string {
  return stripSqlForKeywordScan(input).replace(/\s+/g, " ").trim().toLowerCase();
}

const ALLOWED_UNQUALIFIED_TABLE_FUNCS = new Set([
  "unnest",
  "generate_series",
  "json_each",
  "json_each_text",
  "jsonb_each",
  "jsonb_each_text",
  "json_array_elements",
  "json_array_elements_text",
  "jsonb_array_elements",
  "jsonb_array_elements_text",
  "json_object_keys",
  "jsonb_object_keys",
  "json_to_record",
  "jsonb_to_record",
  "json_populate_record",
  "jsonb_populate_record",
  "json_to_recordset",
  "jsonb_to_recordset",
  "json_populate_recordset",
  "jsonb_populate_recordset",
  "regexp_matches",
  "regexp_split_to_table",
  "string_to_table",
  "generate_subscripts",
  "lateral",
  "values",
  "only",
  "rows",
  "default",
]);

function extractCteNames(cleanedStatement: string): Set<string> {
  const names = new Set<string>();
  const ctePattern = /(?:\bwith\s+(?:recursive\s+)?|,)\s*(?:"((?:""|[^"])+)"|([A-Za-z_][A-Za-z0-9_]*))\s*(?:\([^)]*\))?\s+as\s*(?:(?:not\s+)?materialized\s*)?\(/gi;
  for (const match of cleanedStatement.matchAll(ctePattern)) {
    const raw = match[1] !== undefined ? match[1].replace(/""/g, "\"") : match[2];
    if (raw) names.add(raw.toLowerCase());
  }
  return names;
}

function splitTopLevelCommas(clause: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < clause.length; i += 1) {
    const ch = clause[i]!;
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(clause.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(clause.slice(start));
  return parts;
}

function isNonClauseFrom(cleaned: string, fromIndex: number): boolean {
  const before = cleaned.slice(Math.max(0, fromIndex - 32), fromIndex).toLowerCase();
  if (/\bis\s+(?:not\s+)?distinct\s+$/.test(before)) {
    return true;
  }
  let depth = 0;
  for (let i = fromIndex - 1; i >= 0; i -= 1) {
    const ch = cleaned[i]!;
    if (ch === ")") {
      depth += 1;
      continue;
    }
    if (ch === "(") {
      if (depth === 0) {
        const prefix = cleaned.slice(Math.max(0, i - 32), i).toLowerCase();
        return /\b(?:extract|trim|substring|overlay|position)\s*$/.test(prefix);
      }
      depth -= 1;
    }
  }
  return false;
}

function extractFromClauses(cleaned: string): string[] {
  const clauses: string[] = [];
  const fromRe = /\bfrom\b/gi;
  for (const match of cleaned.matchAll(fromRe)) {
    const startIdx = match.index! + match[0].length;
    if (isNonClauseFrom(cleaned, match.index!)) {
      continue;
    }
    let depth = 0;
    let endIdx = cleaned.length;
    for (let i = startIdx; i < cleaned.length; i += 1) {
      const ch = cleaned[i]!;
      if (ch === "(") {
        depth += 1;
        continue;
      }
      if (ch === ")") {
        if (depth === 0) {
          endIdx = i;
          break;
        }
        depth -= 1;
        continue;
      }
      if (depth === 0) {
        const rest = cleaned.slice(i);
        if (/^(?:where|group\s+by|having|order\s+by|limit|offset|union|intersect|except|for\s+|window|returning|set)\b/i.test(rest)) {
          endIdx = i;
          break;
        }
      }
    }
    clauses.push(cleaned.slice(startIdx, endIdx));
  }
  return clauses;
}

function extractQualifiedRefs(statement: string): SqlRef[] {
  const cleaned = stripSqlCommentsAndLiterals(statement);
  const refs: SqlRef[] = [];
  const patterns: QualifiedRefPattern[] = [
    {
      pattern: /\b(from|join|references|into|update)\s+(?:only\s+)?(?:\(\s*)*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\.\s*"?([A-Za-z_][A-Za-z0-9_]*)"?/gi,
      groups: "keyword-schema-table",
    },
    {
      pattern: /\b(alter\s+table|create\s+table|create\s+view|drop\s+table|truncate\s+table)\s+(?:if\s+(?:not\s+)?exists\s+)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\.\s*"?([A-Za-z_][A-Za-z0-9_]*)"?/gi,
      groups: "keyword-schema-table",
    },
    {
      pattern: /\bcreate\s+(?:unique\s+)?index(?:\s+concurrently)?\s+(?:if\s+not\s+exists\s+)?"?[A-Za-z_][A-Za-z0-9_]*"?\s+on\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\.\s*"?([A-Za-z_][A-Za-z0-9_]*)"?/gi,
      groups: "schema-table",
      keyword: "create index",
    },
    {
      pattern: /\btable\s+(?:only\s+)?(?:\(\s*)*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\.\s*"?([A-Za-z_][A-Za-z0-9_]*)"?/gi,
      groups: "schema-table",
      keyword: "table",
    },
    {
      pattern: /[(,]\s*like\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\.\s*"?([A-Za-z_][A-Za-z0-9_]*)"?/gi,
      groups: "schema-table",
      keyword: "like",
    },
  ];

  for (const { pattern, ...mapping } of patterns) {
    for (const match of cleaned.matchAll(pattern)) {
      if (mapping.groups === "keyword-schema-table") {
        refs.push({ keyword: match[1]!.toLowerCase(), schema: match[2]!, table: match[3]! });
      } else {
        refs.push({ keyword: mapping.keyword, schema: match[1]!, table: match[2]! });
      }
    }
  }
  for (const clause of extractFromClauses(cleaned)) {
    const items = splitTopLevelCommas(clause);
    for (let idx = 1; idx < items.length; idx += 1) {
      const item = items[idx]!.trim();
      const qualified = /^(?:only\s+)?(?:\(\s*)*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\.\s*"?([A-Za-z_][A-Za-z0-9_]*)"?/i.exec(item);
      if (qualified) {
        refs.push({ keyword: "from", schema: qualified[1]!, table: qualified[2]! });
      }
    }
  }
  return refs;
}

function assertNoUnqualifiedTableRefs(statement: string): void {
  const cleaned = stripSqlCommentsAndLiterals(statement);
  const cteNames = extractCteNames(cleaned);
  const unqualifiedPattern = /\b(from|join|references|into|update|table)\s+(?:only\s+)?(?:\(\s*)*(?:"((?:""|[^"])+)"|([A-Za-z_][A-Za-z0-9_]*))(?![A-Za-z0-9_"])(?!\s*\.)/gi;
  for (const match of cleaned.matchAll(unqualifiedPattern)) {
    const keyword = match[1]!.toLowerCase();
    const rawIdent = match[2] !== undefined ? match[2].replace(/""/g, "\"") : (match[3] ?? "");
    const ident = rawIdent.toLowerCase();
    if (
      (keyword === "from" || keyword === "join") &&
      match[2] === undefined &&
      match[0].includes("(") &&
      ["select", "with", "values"].includes(ident)
    ) {
      continue;
    }
    if (keyword === "from" && isNonClauseFrom(cleaned, match.index!)) {
      continue;
    }
    if (keyword === "update") {
      if (ident === "set") continue;
      const before = cleaned.slice(Math.max(0, match.index! - 16), match.index!).toLowerCase();
      if (/\bon\s+$/.test(before) && ["cascade", "restrict", "no", "set"].includes(ident)) {
        continue;
      }
    }
    if (keyword === "table" && ident === "if") {
      continue;
    }
    if (cteNames.has(ident) || ALLOWED_UNQUALIFIED_TABLE_FUNCS.has(ident)) {
      continue;
    }
    throw new Error(`Plugin SQL must use fully qualified schema names (found unqualified "${rawIdent}")`);
  }
  for (const clause of extractFromClauses(cleaned)) {
    const items = splitTopLevelCommas(clause);
    for (let idx = 1; idx < items.length; idx += 1) {
      const item = items[idx]!.trim();
      if (!item || item.startsWith("(")) continue;
      const unqualified = /^(?:only\s+)?(?:\(\s*)*(?:"((?:""|[^"])+)"|([A-Za-z_][A-Za-z0-9_]*))(?![A-Za-z0-9_"])(?!\s*\.)/i.exec(item);
      if (!unqualified) continue;
      const rawIdent = unqualified[1] !== undefined ? unqualified[1].replace(/""/g, "\"") : (unqualified[2] ?? "");
      const ident = rawIdent.toLowerCase();
      if (cteNames.has(ident) || ALLOWED_UNQUALIFIED_TABLE_FUNCS.has(ident)) {
        continue;
      }
      throw new Error(`Plugin SQL must use fully qualified schema names (found unqualified "${rawIdent}")`);
    }
  }
  const unqualifiedLikePattern = /[(,]\s*like\s+(?:"((?:""|[^"])+)"|([A-Za-z_][A-Za-z0-9_]*))(?![A-Za-z0-9_"])(?!\s*\.)/gi;
  for (const match of cleaned.matchAll(unqualifiedLikePattern)) {
    const rawIdent = match[1] !== undefined ? match[1].replace(/""/g, "\"") : (match[2] ?? "");
    throw new Error(`Plugin SQL must use fully qualified schema names (found unqualified "${rawIdent}")`);
  }
}

function assertAllowedPublicRead(
  ref: SqlRef,
  allowedCoreReadTables: ReadonlySet<string>,
): void {
  if (ref.schema !== "public") return;
  if (!allowedCoreReadTables.has(ref.table)) {
    throw new Error(`Plugin SQL references public.${ref.table}, which is not whitelisted`);
  }
  if (!["from", "join", "references"].includes(ref.keyword)) {
    throw new Error(`Plugin SQL cannot mutate or define objects in public.${ref.table}`);
  }
}

function assertNoBannedSql(statement: string): void {
  const normalized = normaliseSql(statement);
  const banned = [
    /\bcreate\s+extension\b/,
    /\bcreate\s+(?:event\s+)?trigger\b/,
    /\bcreate\s+(?:or\s+replace\s+)?function\b/,
    /\bcreate\s+language\b/,
    /\bgrant\b/,
    /\brevoke\b/,
    /\bsecurity\s+definer\b/,
    /\bcopy\b/,
    /\bcall\b/,
    /\bdo\s+(?:\$\$|language\b)/,
    /^(?:set|reset)\s+(?:local\s+|session\s+)?(?:role|session\s+authorization|search_path)\b/,
    /\b(?:load|listen|notify|prepare|execute|deallocate|lock\s+table|vacuum)\b/,
    /\binherits\s*\(/,
    /\balter\s+table\b[\s\S]*\binherit\b/,
    /\b(?:attach|detach)\s+partition\b/,
    /\bpartition\s+of\b/,
  ];
  const matched = banned.find((pattern) => pattern.test(normalized));
  if (matched) {
    throw new Error(`Plugin SQL contains a disallowed statement or clause: ${matched.source}`);
  }
  const withIdentifiers = stripSqlCommentsAndLiterals(statement).replace(/\s+/g, " ").toLowerCase();
  const bannedFunctionPattern =
    /(?:\b|")(?:(?:query|table|schema|database|cursor)_to_xml(?:schema|_and_xmlschema)?|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_ls_logdir|pg_ls_waldir|pg_ls_tmpdir|pg_ls_archive_statusdir|pg_ls_logicalmapdir|pg_ls_logicalsnapdir|pg_ls_replslotdir|pg_stat_file|pg_stat_activity|pg_stat_get_activity|pg_get_viewdef|pg_get_functiondef|pg_get_ruledef|pg_get_triggerdef|pg_get_indexdef|pg_export_snapshot|pg_current_logfile|pg_relation_filepath|pg_tablespace_location|lo_(?:import|export|get|put|open|read|write|create|unlink|from_bytea|truncate|truncate64|lseek|lseek64|tell|tell64|close)|dblink(?:_[a-z0-9_]+)?|set_config|current_setting|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile)"?\s*\(/;
  if (bannedFunctionPattern.test(withIdentifiers)) {
    throw new Error("Plugin SQL contains a disallowed database function call");
  }
}

function assertNamespaceScopedCommentStatement(statement: string, namespace: string): void {
  const cleaned = stripSqlCommentsAndLiterals(statement).replace(/\s+/g, " ").trim();
  const ident = `(?:[A-Za-z_][A-Za-z0-9_]*|"(?:""|[^"])+")`;
  const patterns = [
    new RegExp(
      `^comment\\s+on\\s+(?:table|view|materialized\\s+view|index|sequence|type)\\s+(${ident})\\s*\\.\\s*${ident}\\s+is\\s+(?:''|null)$`,
      "i",
    ),
    new RegExp(
      `^comment\\s+on\\s+column\\s+(${ident})\\s*\\.\\s*${ident}\\s*\\.\\s*${ident}\\s+is\\s+(?:''|null)$`,
      "i",
    ),
    new RegExp(
      `^comment\\s+on\\s+constraint\\s+${ident}\\s+on\\s+(?:domain\\s+)?(${ident})\\s*\\.\\s*${ident}\\s+is\\s+(?:''|null)$`,
      "i",
    ),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(cleaned);
    if (match) {
      const rawSchema = match[1]!;
      const schema = rawSchema.startsWith("\"")
        ? rawSchema.slice(1, -1).replace(/""/g, "\"")
        : rawSchema.toLowerCase();
      if (schema !== namespace) {
        throw new Error(`Plugin SQL COMMENT ON references schema "${schema}" outside namespace "${namespace}"`);
      }
      return;
    }
  }
  throw new Error(`Plugin COMMENT ON statements must target a qualified object inside namespace "${namespace}"`);
}

export function validatePluginMigrationStatement(
  statement: string,
  namespace: string,
  coreReadTables: readonly PluginDatabaseCoreReadTable[] = [],
): void {
  assertIdentifier(namespace, "namespace");
  const statements = splitSqlStatements(statement);
  if (statements.length !== 1) {
    throw new Error("Plugin migration statement must contain exactly one SQL statement");
  }
  const singleStatement = statements[0]!;
  assertNoBannedSql(singleStatement);
  assertNoUnqualifiedTableRefs(singleStatement);

  const normalized = normaliseSql(singleStatement);
  if (/^\s*(drop|truncate)\b/.test(normalized)) {
    throw new Error("Destructive plugin migrations are not allowed in Phase 1");
  }

  if (/\bdelete\s+from\b/.test(normalized)) {
    throw new Error("Plugin migrations cannot delete data");
  }

  if (normalized.startsWith("comment ")) {
    assertNamespaceScopedCommentStatement(singleStatement, namespace);
    return;
  }

  const ddlOrBackfillAllowed =
    /^(create|alter)\b/.test(normalized) ||
    /^(insert\s+into|update)\b/.test(normalized) ||
    (normalized.startsWith("with ") && /\b(insert\s+into|update)\b/.test(normalized));
  if (!ddlOrBackfillAllowed) {
    throw new Error("Plugin migrations may contain DDL or namespace-scoped backfill statements only");
  }

  const refs = extractQualifiedRefs(singleStatement);
  if (refs.length === 0) {
    throw new Error("Plugin migration objects must use fully qualified schema names");
  }

  const objectRefKeywords = new Set([
    "alter table",
    "create index",
    "create table",
    "create view",
    "drop table",
    "into",
    "truncate table",
    "update",
  ]);
  const hasQualifiedObjectRef = refs.some((ref) => objectRefKeywords.has(ref.keyword));
  if (!hasQualifiedObjectRef) {
    throw new Error("Plugin migration objects must use fully qualified schema names");
  }

  const allowedCoreReadTables = new Set(coreReadTables);
  for (const ref of refs) {
    if (ref.schema === namespace) continue;
    if (ref.schema === "public") {
      assertAllowedPublicRead(ref, allowedCoreReadTables);
      continue;
    }
    throw new Error(`Plugin SQL references schema "${ref.schema}" outside namespace "${namespace}"`);
  }
}

export function validatePluginRuntimeQuery(
  query: string,
  namespace: string,
  coreReadTables: readonly PluginDatabaseCoreReadTable[] = [],
): void {
  const statements = splitSqlStatements(query);
  if (statements.length !== 1) {
    throw new Error("Plugin runtime SQL must contain exactly one statement");
  }
  const statement = statements[0]!;
  assertNoBannedSql(statement);
  assertNoUnqualifiedTableRefs(statement);
  const normalized = normaliseSql(statement);
  if (!normalized.startsWith("select ") && !normalized.startsWith("with ")) {
    throw new Error("ctx.db.query only allows SELECT statements");
  }
  if (/\b(insert|update|delete|alter|create|drop|truncate)\b/.test(normalized)) {
    throw new Error("ctx.db.query cannot contain mutation or DDL keywords");
  }
  if (/\bselect\b[\s\S]*\binto\b/.test(normalized)) {
    throw new Error("ctx.db.query cannot use SELECT INTO");
  }
  if (/\bfor\s+(?:no\s+key\s+update|key\s+share|update|share)\b/.test(normalized)) {
    throw new Error("ctx.db.query cannot use row-locking FOR UPDATE/SHARE clauses");
  }

  const allowedCoreReadTables = new Set(coreReadTables);
  for (const ref of extractQualifiedRefs(statement)) {
    if (ref.schema === namespace) continue;
    if (ref.schema === "public") {
      assertAllowedPublicRead(ref, allowedCoreReadTables);
      continue;
    }
    throw new Error(`ctx.db.query cannot read schema "${ref.schema}"`);
  }
}

export function validatePluginRuntimeExecute(query: string, namespace: string): void {
  const statements = splitSqlStatements(query);
  if (statements.length !== 1) {
    throw new Error("Plugin runtime SQL must contain exactly one statement");
  }
  const statement = statements[0]!;
  assertNoBannedSql(statement);
  assertNoUnqualifiedTableRefs(statement);
  const normalized = normaliseSql(statement);
  if (!/^(insert\s+into|update|delete\s+from)\b/.test(normalized)) {
    throw new Error("ctx.db.execute only allows INSERT, UPDATE, or DELETE");
  }
  if (/\b(alter|create|drop|truncate)\b/.test(normalized)) {
    throw new Error("ctx.db.execute cannot contain DDL keywords");
  }

  const refs = extractQualifiedRefs(statement);
  const target = refs.find((ref) => ["into", "update", "from"].includes(ref.keyword));
  if (!target || target.schema !== namespace) {
    throw new Error(`ctx.db.execute target must be inside plugin namespace "${namespace}"`);
  }
  for (const ref of refs) {
    if (ref.schema !== namespace) {
      throw new Error("ctx.db.execute cannot reference public or other non-plugin schemas");
    }
  }
}

function bindSql(statement: string, params: readonly unknown[] = []): SQL {
  // Safe only after callers run the plugin SQL validators above.
  if (params.length === 0) return sql.raw(statement);
  const chunks: SQL[] = [];
  let cursor = 0;
  const placeholderPattern = /\$(\d+)/g;
  const seen = new Set<number>();

  for (const match of statement.matchAll(placeholderPattern)) {
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 1 || index > params.length) {
      throw new Error(`SQL placeholder $${match[1]} has no matching parameter`);
    }
    chunks.push(sql.raw(statement.slice(cursor, match.index)));
    chunks.push(sql`${sql.param(params[index - 1])}`);
    seen.add(index);
    cursor = match.index! + match[0].length;
  }
  chunks.push(sql.raw(statement.slice(cursor)));
  if (seen.size !== params.length) {
    throw new Error("Every ctx.db parameter must be referenced by a $n placeholder");
  }
  return sql.join(chunks, sql.raw(""));
}

async function listSqlMigrationFiles(migrationsDir: string): Promise<string[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

function resolveMigrationsDir(packageRoot: string, migrationsDir: string): string {
  const resolvedRoot = path.resolve(packageRoot);
  const resolvedDir = path.resolve(resolvedRoot, migrationsDir);
  const relative = path.relative(resolvedRoot, resolvedDir);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Plugin migrationsDir escapes package root: ${migrationsDir}`);
  }
  return resolvedDir;
}

type PluginDatabaseClient = Pick<Db, "select" | "insert" | "update" | "execute">;
type PluginDatabaseRootClient = PluginDatabaseClient & Partial<Pick<Db, "transaction">>;

export interface ApplyPluginMigrationsOptions {
  /**
   * Persist failed migration ledger rows. Fresh install uses false because the
   * caller owns a larger transaction and must roll back the plugin row and
   * namespace together.
   */
  persistFailure?: boolean;
}

export function pluginDatabaseService(db: PluginDatabaseRootClient) {
  async function getPluginRecord(pluginId: string) {
    const rows = await db.select().from(plugins).where(eq(plugins.id, pluginId)).limit(1);
    const plugin = rows[0];
    if (!plugin) throw new Error(`Plugin not found: ${pluginId}`);
    return plugin;
  }

  async function ensureNamespaceWithClient(
    client: PluginDatabaseClient,
    pluginId: string,
    manifest: PaperclipPluginManifestV1,
  ) {
    if (!manifest.database) return null;
    const namespaceName = derivePluginDatabaseNamespace(
      manifest.id,
      manifest.database.namespaceSlug,
    );
    await client.execute(sql.raw(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(namespaceName)}`));
    const rows = await client
      .insert(pluginDatabaseNamespaces)
      .values({
        pluginId,
        pluginKey: manifest.id,
        namespaceName,
        namespaceMode: "schema",
        status: "active",
      })
      .onConflictDoUpdate({
        target: pluginDatabaseNamespaces.pluginId,
        set: {
          pluginKey: manifest.id,
          namespaceName,
          namespaceMode: "schema",
          status: "active",
          updatedAt: new Date(),
        },
      })
      .returning();
    return rows[0] ?? null;
  }

  async function ensureNamespace(pluginId: string, manifest: PaperclipPluginManifestV1) {
    return ensureNamespaceWithClient(db, pluginId, manifest);
  }

  async function getNamespace(pluginId: string) {
    const rows = await db
      .select()
      .from(pluginDatabaseNamespaces)
      .where(eq(pluginDatabaseNamespaces.pluginId, pluginId))
      .limit(1);
    return rows[0] ?? null;
  }

  async function getRuntimeNamespace(pluginId: string) {
    const namespace = await getNamespace(pluginId);
    if (!namespace || namespace.status !== "active") {
      throw new Error("Plugin database namespace is not active");
    }
    return namespace.namespaceName;
  }

  async function recordMigrationFailure(client: PluginDatabaseClient, input: {
    pluginId: string;
    pluginKey: string;
    namespaceName: string;
    migrationKey: string;
    checksum: string;
    pluginVersion: string;
    error: unknown;
  }): Promise<void> {
    const message = input.error instanceof Error ? input.error.message : String(input.error);
    await client
      .insert(pluginMigrations)
      .values({
        pluginId: input.pluginId,
        pluginKey: input.pluginKey,
        namespaceName: input.namespaceName,
        migrationKey: input.migrationKey,
        checksum: input.checksum,
        pluginVersion: input.pluginVersion,
        status: "failed",
        errorMessage: message,
      })
      .onConflictDoUpdate({
        target: [pluginMigrations.pluginId, pluginMigrations.migrationKey],
        set: {
          checksum: input.checksum,
          pluginVersion: input.pluginVersion,
          status: "failed",
          errorMessage: message,
          startedAt: new Date(),
          appliedAt: null,
        },
      });
    await client
      .update(pluginDatabaseNamespaces)
      .set({ status: "migration_failed", updatedAt: new Date() })
      .where(eq(pluginDatabaseNamespaces.pluginId, input.pluginId));
  }

  return {
    ensureNamespace,

    async applyMigrations(
      pluginId: string,
      manifest: PaperclipPluginManifestV1,
      packageRoot: string,
      options: ApplyPluginMigrationsOptions = {},
    ) {
      if (!manifest.database) return null;
      const namespace = await ensureNamespace(pluginId, manifest);
      if (!namespace) return null;

      const migrationDir = resolveMigrationsDir(packageRoot, manifest.database.migrationsDir);
      const migrationFiles = await listSqlMigrationFiles(migrationDir);
      const coreReadTables = manifest.database.coreReadTables ?? [];
      const lockKey = Number.parseInt(createHash("sha256").update(pluginId).digest("hex").slice(0, 12), 16);
      const persistFailure = options.persistFailure ?? true;

      const applyWithClient = async (client: PluginDatabaseClient) => {
        await client.execute(sql`SELECT pg_advisory_xact_lock(${lockKey})`);
        for (const migrationKey of migrationFiles) {
          const content = await readFile(path.join(migrationDir, migrationKey), "utf8");
          const checksum = createHash("sha256").update(content).digest("hex");
          const existingRows = await client
            .select()
            .from(pluginMigrations)
            .where(and(eq(pluginMigrations.pluginId, pluginId), eq(pluginMigrations.migrationKey, migrationKey)))
            .limit(1);
          const existing = existingRows[0] as PluginMigrationRecord | undefined;
          if (existing?.status === "applied") {
            if (existing.checksum !== checksum) {
              throw new Error(`Plugin migration checksum mismatch for ${migrationKey}`);
            }
            continue;
          }

          const statements = splitSqlStatements(content);
          try {
            if (statements.length === 0) {
              throw new Error(`Plugin migration ${migrationKey} is empty`);
            }
            for (const statement of statements) {
              validatePluginMigrationStatement(statement, namespace.namespaceName, coreReadTables);
              await client.execute(sql.raw(statement));
            }
            await client
              .insert(pluginMigrations)
              .values({
                pluginId,
                pluginKey: manifest.id,
                namespaceName: namespace.namespaceName,
                migrationKey,
                checksum,
                pluginVersion: manifest.version,
                status: "applied",
                appliedAt: new Date(),
              })
              .onConflictDoUpdate({
                target: [pluginMigrations.pluginId, pluginMigrations.migrationKey],
                set: {
                  checksum,
                  pluginVersion: manifest.version,
                  status: "applied",
                  errorMessage: null,
                  startedAt: new Date(),
                  appliedAt: new Date(),
                },
              });
          } catch (error) {
            if (persistFailure) {
              await recordMigrationFailure(db, {
                pluginId,
                pluginKey: manifest.id,
                namespaceName: namespace.namespaceName,
                migrationKey,
                checksum,
                pluginVersion: manifest.version,
                error,
              });
            }
            throw error;
          }
        }
      };

      if (typeof db.transaction === "function") {
        await db.transaction(async (tx) => applyWithClient(tx as PluginDatabaseClient));
      } else {
        await applyWithClient(db);
      }

      return namespace;
    },

    getRuntimeNamespace,

    async query<T = Record<string, unknown>>(pluginId: string, statement: string, params?: unknown[]): Promise<T[]> {
      const plugin = await getPluginRecord(pluginId);
      const namespace = await getRuntimeNamespace(pluginId);
      assertIdentifier(namespace, "namespace");
      validatePluginRuntimeQuery(statement, namespace, plugin.manifestJson.database?.coreReadTables ?? []);
      const bound = bindSql(statement, params);
      if (typeof db.transaction === "function") {
        return db.transaction(async (tx) => {
          await tx.execute(sql.raw("SET TRANSACTION READ ONLY"));
          await tx.execute(sql.raw(`SET LOCAL search_path = "${namespace}"`));
          const result = await tx.execute(bound);
          return Array.from(result as Iterable<T>);
        });
      }
      const result = await db.execute(bound);
      return Array.from(result as Iterable<T>);
    },

    async execute(pluginId: string, statement: string, params?: unknown[]): Promise<{ rowCount: number }> {
      const namespace = await getRuntimeNamespace(pluginId);
      assertIdentifier(namespace, "namespace");
      validatePluginRuntimeExecute(statement, namespace);
      const bound = bindSql(statement, params);
      if (typeof db.transaction === "function") {
        return db.transaction(async (tx) => {
          await tx.execute(sql.raw(`SET LOCAL search_path = "${namespace}"`));
          const result = await tx.execute(bound);
          return { rowCount: Number((result as { count?: number | string }).count ?? 0) };
        });
      }
      const result = await db.execute(bound);
      return { rowCount: Number((result as { count?: number | string }).count ?? 0) };
    },
  };
}

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  type AntigravitySqliteConversationSnapshot,
  type AntigravityTranscriptToolCall,
  type ConfinedArtifactFile,
  type ConfinedSandboxRootRef,
  extractTerminalStatusFromEntry,
  isSafeAntigravitySegment,
  isToolRow,
  openConfinedArtifactFile,
  parseAntigravityTranscriptEntries,
  readConfinedHandleBytes,
  sanitizeAntigravityArtifactText,
} from "./antigravity-subagent-artifacts.js";

export const MAX_SQLITE_DB_BYTES = 4 * 1024 * 1024;
export const MAX_SQLITE_JSON_FIELD_CHARS = 32_768;
export const MAX_SQLITE_SCALAR_CHARS = 1_024;
export const MAX_SQLITE_SNAPSHOT_PARSE_BYTES = 256 * 1024;
export const MAX_SQLITE_ENTRIES = 256;

const MAX_SQLITE_ROWS = 128;
const MAX_SNAPSHOT_TABLES = 16;
const MAX_SUMMARY_TABLES = 8;
const MAX_SQLITE_CACHE_ENTRIES = 64;
const SQLITE_BUSY_TIMEOUT_MS = 50;

const SAFE_SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SNAPSHOT_JSON_COLUMN_NAMES = [
  "payload",
  "data",
  "json",
  "content",
  "step_json",
  "metadata",
] as const;

const SNAPSHOT_JSON_COLUMNS: ReadonlySet<string> = new Set(SNAPSHOT_JSON_COLUMN_NAMES);

const SNAPSHOT_SCALAR_COLUMNS: ReadonlySet<string> = new Set([
  "model",
  "applied_model",
  "summary",
  "title",
  "last_message",
  "status",
  "state",
  "tool_name",
  "toolName",
  "tool",
  "name",
  "tool_call_id",
  "toolCallId",
  "call_id",
  "id",
  "conversation_id",
  "conversationId",
  "child_conversation_id",
  "childConversationId",
  "subagent_id",
  "session_id",
  "uuid",
  "updated_at",
  "created_at",
  "type",
  "kind",
  "event",
  "stop_reason",
  "stopReason",
  "role",
  "text",
  "response",
  "output",
  "result",
  "args",
  "arguments",
  "input",
]);

const SUMMARY_INDEX_COLUMNS: ReadonlySet<string> = new Set([
  "conversation_id",
  "conversationId",
  "id",
  "session_id",
  "uuid",
  "title",
  "summary",
  "role",
  "status",
  "state",
  "model",
  "applied_model",
  "updated_at",
  "created_at",
]);

interface FileFingerprint {
  dev: bigint;
  ino: bigint;
  size: number;
  mtimeMs: number;
  mtimeNs: bigint;
}

interface SqliteCacheEntry<T> {
  dbFp: FileFingerprint;
  walFp: FileFingerprint | null;
  value: T;
}

interface SelectedSqliteRow {
  jsonStrings: string[];
  toolRow: Record<string, unknown> | null;
}

export interface AntigravityConversationSummaryRecord {
  title: string | null;
  status: string | null;
  model: string | null;
}

export interface AntigravitySqliteCacheStats {
  snapshotHits: number;
  snapshotMisses: number;
  snapshotSize: number;
  summaryHits: number;
  summaryMisses: number;
  summarySize: number;
}

const snapshotCache = new Map<string, SqliteCacheEntry<AntigravitySqliteConversationSnapshot>>();
const summaryCache = new Map<
  string,
  SqliteCacheEntry<Map<string, AntigravityConversationSummaryRecord>>
>();

let snapshotCacheHits = 0;
let snapshotCacheMisses = 0;
let summaryCacheHits = 0;
let summaryCacheMisses = 0;

export function getAntigravitySqliteCacheStats(): AntigravitySqliteCacheStats {
  return {
    snapshotHits: snapshotCacheHits,
    snapshotMisses: snapshotCacheMisses,
    snapshotSize: snapshotCache.size,
    summaryHits: summaryCacheHits,
    summaryMisses: summaryCacheMisses,
    summarySize: summaryCache.size,
  };
}

export function clearAntigravitySqliteCaches(): void {
  snapshotCache.clear();
  summaryCache.clear();
  snapshotCacheHits = 0;
  snapshotCacheMisses = 0;
  summaryCacheHits = 0;
  summaryCacheMisses = 0;
}

function trimmedString(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, limit) : null;
}

function quoteSqlIdent(identifier: string): string | null {
  return SAFE_SQL_IDENTIFIER.test(identifier) ? `"${identifier}"` : null;
}

function toFingerprint(file: ConfinedArtifactFile): FileFingerprint {
  return {
    dev: file.dev,
    ino: file.ino,
    size: file.size,
    mtimeMs: file.mtimeMs,
    mtimeNs: file.mtimeNs,
  };
}

function fingerprintsMatch(
  left: FileFingerprint | null,
  right: FileFingerprint | null,
): boolean {
  if (left === null && right === null) return true;
  if (left === null || right === null) return false;
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.mtimeNs === right.mtimeNs
  );
}

function buildCacheKey(dbPath: string, workspaceVariants: readonly string[]): string {
  return `${dbPath}\0${workspaceVariants.join("\0")}`;
}

function setBoundedCacheEntry<T>(
  cache: Map<string, SqliteCacheEntry<T>>,
  key: string,
  entry: SqliteCacheEntry<T>,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_SQLITE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, entry);
}

function cloneSnapshot(
  snapshot: AntigravitySqliteConversationSnapshot,
): AntigravitySqliteConversationSnapshot {
  return {
    ...snapshot,
    toolCalls: snapshot.toolCalls.map((call) => ({ ...call })),
  };
}

function cloneSummaryMap(
  source: ReadonlyMap<string, AntigravityConversationSummaryRecord>,
): Map<string, AntigravityConversationSummaryRecord> {
  const cloned = new Map<string, AntigravityConversationSummaryRecord>();
  for (const [key, value] of source.entries()) {
    cloned.set(key, { ...value });
  }
  return cloned;
}

function buildProjectedSelectColumns(
  db: DatabaseSync,
  quotedTable: string,
  jsonColumns: ReadonlySet<string>,
  scalarColumns: ReadonlySet<string>,
): string[] {
  let infoRows: Array<Record<string, unknown>>;
  try {
    infoRows = db.prepare(`PRAGMA table_info(${quotedTable})`).all() as Array<
      Record<string, unknown>
    >;
  } catch {
    return [];
  }
  const projections: string[] = [];
  for (const info of infoRows) {
    const name = typeof info.name === "string" ? info.name : "";
    const quotedCol = quoteSqlIdent(name);
    if (!quotedCol) continue;
    if (jsonColumns.has(name)) {
      projections.push(
        `CASE WHEN typeof(${quotedCol}) = 'text' AND length(${quotedCol}) <= ${MAX_SQLITE_JSON_FIELD_CHARS} THEN ${quotedCol} ELSE NULL END AS ${quotedCol}`,
      );
    } else if (scalarColumns.has(name)) {
      projections.push(
        `CASE WHEN typeof(${quotedCol}) = 'text' THEN substr(${quotedCol}, 1, ${MAX_SQLITE_SCALAR_CHARS}) WHEN typeof(${quotedCol}) IN ('integer', 'real') THEN ${quotedCol} ELSE NULL END AS ${quotedCol}`,
      );
    }
  }
  return projections;
}

async function readConfinedSqliteWithCache<T>(options: {
  sandboxRoot: ConfinedSandboxRootRef;
  dbSegments: readonly string[];
  workspaceVariants: readonly string[];
  signal?: AbortSignal;
  cache: Map<string, SqliteCacheEntry<T>>;
  cloneValue: (value: T) => T;
  onHit: () => void;
  onMiss: () => void;
  inspect: (db: DatabaseSync) => T | null;
}): Promise<T | null> {
  const {
    sandboxRoot,
    dbSegments,
    workspaceVariants,
    signal,
    cache,
    cloneValue,
    onHit,
    onMiss,
    inspect,
  } = options;
  if (signal?.aborted || dbSegments.length === 0) return null;

  let dbFile: ConfinedArtifactFile | null = await openConfinedArtifactFile(
    sandboxRoot,
    dbSegments,
    MAX_SQLITE_DB_BYTES,
    signal,
  );
  if (!dbFile) return null;

  let walFile: ConfinedArtifactFile | null = null;
  let dbBytes: Buffer | null = null;
  let walBytes: Buffer | null = null;
  let dbFp: FileFingerprint;
  let walFp: FileFingerprint | null = null;
  let cacheKey: string;

  try {
    const walSegments = [
      ...dbSegments.slice(0, -1),
      `${dbSegments[dbSegments.length - 1]!}-wal`,
    ];
    const remainingWalBytes = MAX_SQLITE_DB_BYTES - dbFile.size;
    if (remainingWalBytes >= 0 && !signal?.aborted) {
      walFile = await openConfinedArtifactFile(
        sandboxRoot,
        walSegments,
        remainingWalBytes,
        signal,
      );
    }
    if (signal?.aborted) return null;

    dbFp = toFingerprint(dbFile);
    walFp = walFile ? toFingerprint(walFile) : null;
    cacheKey = buildCacheKey(dbFile.path, workspaceVariants);

    const cached = cache.get(cacheKey);
    if (
      cached &&
      fingerprintsMatch(cached.dbFp, dbFp) &&
      fingerprintsMatch(cached.walFp, walFp)
    ) {
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      onHit();
      return cloneValue(cached.value);
    }

    dbBytes = await readConfinedHandleBytes(dbFile.handle, MAX_SQLITE_DB_BYTES, signal);
    if (!dbBytes || dbBytes.length === 0 || signal?.aborted) return null;

    if (walFile) {
      const walBudget = MAX_SQLITE_DB_BYTES - dbBytes.length;
      if (walBudget >= 0) {
        walBytes = await readConfinedHandleBytes(walFile.handle, walBudget, signal);
      }
      if (signal?.aborted) return null;
      if (walBytes === null) {
        walFp = null;
      }
    }
  } finally {
    await dbFile.handle.close().catch(() => undefined);
    if (walFile) {
      await walFile.handle.close().catch(() => undefined);
    }
  }

  onMiss();

  let tempDir: string | null = null;
  let db: DatabaseSync | null = null;
  try {
    if (signal?.aborted) return null;
    tempDir = await mkdtemp(join(tmpdir(), "paperclip-ag-sqlite-"));
    await chmod(tempDir, 0o700);
    const copyDbPath = join(tempDir, "snapshot.db");
    await writeFile(copyDbPath, dbBytes, { mode: 0o600 });
    const activeWalBytes = walBytes !== null && walBytes.length > 0 ? walBytes : null;
    if (activeWalBytes !== null) {
      await writeFile(join(tempDir, "snapshot.db-wal"), activeWalBytes, { mode: 0o600 });
    }
    if (signal?.aborted) return null;
    const openTarget =
      activeWalBytes !== null ? copyDbPath : `${pathToFileURL(copyDbPath).href}?immutable=1`;
    db = new DatabaseSync(openTarget, { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
    const inspected = inspect(db);
    if (inspected === null || signal?.aborted) return null;
    setBoundedCacheEntry(cache, cacheKey, {
      dbFp,
      walFp,
      value: cloneValue(inspected),
    });
    return inspected;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      undefined;
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function inspectSqliteRows(
  db: DatabaseSync,
  workspaceVariants: readonly string[],
  signal?: AbortSignal,
): {
  model: string | null;
  status: "running" | "completed" | "failed" | "interrupted" | null;
  latestSummary: string | null;
  latestAction: string | null;
  toolCalls: AntigravityTranscriptToolCall[];
} | null {
  if (signal?.aborted) return null;
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT ${MAX_SNAPSHOT_TABLES}`,
    )
    .all() as Array<{ name?: unknown }>;
  const entries: Record<string, unknown>[] = [];
  let latestSummary: string | null = null;
  let model: string | null = null;
  let status: "running" | "completed" | "failed" | "interrupted" | null = null;
  let parsedBytes = 0;

  for (const row of tables) {
    if (signal?.aborted) return null;
    const tableName = typeof row.name === "string" ? row.name : "";
    if (!tableName || tableName.startsWith("sqlite_")) continue;
    const quotedTable = quoteSqlIdent(tableName);
    if (!quotedTable) continue;
    const projections = buildProjectedSelectColumns(
      db,
      quotedTable,
      SNAPSHOT_JSON_COLUMNS,
      SNAPSHOT_SCALAR_COLUMNS,
    );
    if (projections.length === 0) continue;
    let rows: Array<Record<string, unknown>>;
    try {
      rows = db
        .prepare(
          `SELECT ${projections.join(", ")} FROM ${quotedTable} ORDER BY rowid DESC LIMIT ${MAX_SQLITE_ROWS}`,
        )
        .all() as Array<Record<string, unknown>>;
    } catch {
      continue;
    }
    const selectedRows: SelectedSqliteRow[] = [];
    let reservedEntries = entries.length;
    for (const item of rows) {
      if (signal?.aborted) return null;
      if (reservedEntries >= MAX_SQLITE_ENTRIES) break;
      const jsonStrings: string[] = [];
      for (const field of SNAPSHOT_JSON_COLUMN_NAMES) {
        if (reservedEntries >= MAX_SQLITE_ENTRIES) break;
        const raw = item[field];
        if (typeof raw !== "string") continue;
        const trimmed = raw.trim();
        if (!trimmed.startsWith("{") || trimmed.length > MAX_SQLITE_JSON_FIELD_CHARS) continue;
        const byteLen = Buffer.byteLength(trimmed, "utf8");
        if (parsedBytes + byteLen > MAX_SQLITE_SNAPSHOT_PARSE_BYTES) continue;
        parsedBytes += byteLen;
        reservedEntries += 1;
        jsonStrings.push(trimmed);
      }
      let toolRow: Record<string, unknown> | null = null;
      if (
        reservedEntries < MAX_SQLITE_ENTRIES &&
        (typeof item.tool_name === "string" || typeof item.tool === "string")
      ) {
        reservedEntries += 1;
        toolRow = item;
      }
      if (jsonStrings.length > 0 || toolRow !== null) {
        selectedRows.push({ jsonStrings, toolRow });
      }
    }
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if (signal?.aborted) return null;
      const item = rows[index]!;
      const itemModel = trimmedString(item.model ?? item.applied_model, 240);
      if (itemModel) model = itemModel;
      const itemSummary = trimmedString(item.summary ?? item.title ?? item.last_message, 400);
      if (itemSummary) {
        latestSummary = sanitizeAntigravityArtifactText(itemSummary, workspaceVariants, 400);
      }
      if (!isToolRow(item)) {
        const rawStatus = trimmedString(item.status ?? item.state, 80)?.toLowerCase() ?? "";
        if (rawStatus === "running" || rawStatus === "in_progress" || rawStatus === "pending") {
          status = "running";
        } else {
          const itemStatus = extractTerminalStatusFromEntry(item, true);
          if (itemStatus) status = itemStatus;
        }
      }
    }
    for (let index = selectedRows.length - 1; index >= 0; index -= 1) {
      if (signal?.aborted) return null;
      const selected = selectedRows[index]!;
      for (const rawJson of selected.jsonStrings) {
        if (signal?.aborted) return null;
        if (entries.length >= MAX_SQLITE_ENTRIES) break;
        try {
          const parsed = JSON.parse(rawJson);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            entries.push(parsed as Record<string, unknown>);
          }
        } catch {
          continue;
        }
      }
      if (selected.toolRow !== null && entries.length < MAX_SQLITE_ENTRIES) {
        entries.push(selected.toolRow);
      }
    }
  }

  if (signal?.aborted) return null;
  const parsed = parseAntigravityTranscriptEntries(entries, workspaceVariants);
  const lastTool = parsed.toolCalls.at(-1);
  const latestAction = lastTool
    ? lastTool.summary ?? (lastTool.target ? `${lastTool.name} ${lastTool.target}` : lastTool.name)
    : null;
  return {
    model: parsed.model ?? model,
    status: parsed.terminalState ?? status,
    latestSummary: parsed.latestText ?? latestSummary,
    latestAction,
    toolCalls: parsed.toolCalls,
  };
}

export async function readConversationSqliteSnapshot(
  sandboxRoot: ConfinedSandboxRootRef,
  conversationId: string,
  workspaceVariants: readonly string[] = [],
  signal?: AbortSignal,
): Promise<AntigravitySqliteConversationSnapshot | null> {
  if (signal?.aborted) return null;
  if (!isSafeAntigravitySegment(conversationId)) return null;
  return readConfinedSqliteWithCache({
    sandboxRoot,
    dbSegments: ["conversations", `${conversationId}.db`],
    workspaceVariants,
    signal,
    cache: snapshotCache,
    cloneValue: cloneSnapshot,
    onHit: () => {
      snapshotCacheHits += 1;
    },
    onMiss: () => {
      snapshotCacheMisses += 1;
    },
    inspect: (db) => {
      const inspected = inspectSqliteRows(db, workspaceVariants, signal);
      return inspected ? { conversationId, ...inspected } : null;
    },
  });
}

export async function readConversationSummaryIndex(
  sandboxRoot: ConfinedSandboxRootRef,
  workspaceVariants: readonly string[] = [],
  signal?: AbortSignal,
): Promise<Map<string, AntigravityConversationSummaryRecord>> {
  const empty = new Map<string, AntigravityConversationSummaryRecord>();
  if (signal?.aborted) return empty;
  const loaded = await readConfinedSqliteWithCache({
    sandboxRoot,
    dbSegments: ["conversation_summaries.db"],
    workspaceVariants,
    signal,
    cache: summaryCache,
    cloneValue: cloneSummaryMap,
    onHit: () => {
      summaryCacheHits += 1;
    },
    onMiss: () => {
      summaryCacheMisses += 1;
    },
    inspect: (db) => {
      if (signal?.aborted) return null;
      const result = new Map<string, AntigravityConversationSummaryRecord>();
      const tables = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT ${MAX_SUMMARY_TABLES}`,
        )
        .all() as Array<{ name?: unknown }>;
      for (const row of tables) {
        if (signal?.aborted) return null;
        const tableName = typeof row.name === "string" ? row.name : "";
        if (!tableName || tableName.startsWith("sqlite_")) continue;
        const quoted = quoteSqlIdent(tableName);
        if (!quoted) continue;
        const projections = buildProjectedSelectColumns(
          db,
          quoted,
          new Set(),
          SUMMARY_INDEX_COLUMNS,
        );
        if (projections.length === 0) continue;
        let rows: Array<Record<string, unknown>>;
        try {
          rows = db
            .prepare(
              `SELECT ${projections.join(", ")} FROM ${quoted} ORDER BY rowid DESC LIMIT ${MAX_SQLITE_ROWS}`,
            )
            .all() as Array<Record<string, unknown>>;
        } catch {
          continue;
        }
        for (const item of rows) {
          if (signal?.aborted) return null;
          const id = trimmedString(
            item.conversation_id ?? item.conversationId ?? item.id ?? item.session_id ?? item.uuid,
            160,
          );
          if (!id || !UUID_PATTERN.test(id)) continue;
          const normalizedId = id.toLowerCase();
          if (result.has(normalizedId)) continue;
          const rawTitle = trimmedString(item.title ?? item.summary ?? item.role, 240);
          result.set(normalizedId, {
            title: rawTitle
              ? sanitizeAntigravityArtifactText(rawTitle, workspaceVariants, 240)
              : null,
            status: trimmedString(item.status ?? item.state, 80),
            model: trimmedString(item.model ?? item.applied_model, 240),
          });
        }
      }
      return result;
    },
  });
  return loaded ?? empty;
}

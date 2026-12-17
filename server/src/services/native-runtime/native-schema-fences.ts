import { and, eq } from "drizzle-orm";
import { issueComments } from "@paperclipai/db";
import {
  parseSchemaRef,
  validateAgainstJsonSchema,
  type ParsedSchemaRef,
  type SchemaBlock,
} from "@paperclipai/shared";
import { badRequest, unprocessable } from "../../errors.js";
import type { DbOrTx } from "../headless-common.js";
import { validateWritableKvLabelsOrThrow } from "../headless-channels.js";
import {
  getCompanySchema,
  validateSchemaBlocks,
} from "../headless-schemas.js";

export const MAX_SCANNED_SCHEMA_MARKDOWN_CHARS = 512 * 1024;
export const MAX_SCHEMA_FENCE_BODY_CHARS = 64 * 1024;
export const MAX_CANDIDATE_SCHEMA_FENCES = 64;
export const MAX_KV_LABELS_ENTRIES = 64;
export const MAX_SCHEMA_BLOCKS_ENTRIES = 64;
export const MAX_READ_SCHEMA_BLOCKS_PER_ITEM = 16;
export const MAX_READ_SCHEMA_BLOCKS_BYTES = 128 * 1024;
export const MAX_RESPONSE_SCHEMA_BLOCKS_BYTES = 128 * 1024;

export interface SchemaBlocksResponseBudget {
  remainingBytes: number;
}

export function createSchemaBlocksResponseBudget(
  maxBytes = MAX_RESPONSE_SCHEMA_BLOCKS_BYTES,
): SchemaBlocksResponseBudget {
  return { remainingBytes: maxBytes };
}

export interface ScannedFencedSchemaBlock {
  rawSchemaRef: string;
  rawJson: string;
  oversized: boolean;
}

function isHorizontalWhitespace(code: number): boolean {
  return code === 32 || code === 9;
}

function stripOptionalQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function extractSchemaRefFromFenceInfo(info: string): string | null {
  let index = 0;
  const len = info.length;
  const nextToken = (): string | null => {
    while (index < len && isHorizontalWhitespace(info.charCodeAt(index))) {
      index += 1;
    }
    if (index >= len) return null;
    const start = index;
    while (index < len && !isHorizontalWhitespace(info.charCodeAt(index))) {
      index += 1;
    }
    return info.slice(start, index);
  };

  const lang = nextToken();
  if (!lang || lang.toLowerCase() !== "json") return null;

  for (let token = nextToken(); token !== null; token = nextToken()) {
    if (token.length > 7 && token.slice(0, 7).toLowerCase() === "schema=") {
      const candidate = stripOptionalQuotes(token.slice(7).trim());
      return candidate.length > 0 ? candidate : null;
    }
  }
  return null;
}

/**
 * Strictly linear O(N) single-pass CommonMark line scanner for
 * ```` ```json schema=<name>@<version> ```` fenced blocks.
 * Never uses multi-line regular expressions, lazy quantifiers, or backreferences,
 * and consumes lines inside any opening fence linearly until a matching closing
 * fence or EOF so unclosed fences never rescan quadratically.
 */
export function scanFencedSchemaBlocks(markdown: string): ScannedFencedSchemaBlock[] {
  if (!markdown) return [];
  const text =
    markdown.length > MAX_SCANNED_SCHEMA_MARKDOWN_CHARS
      ? markdown.slice(0, MAX_SCANNED_SCHEMA_MARKDOWN_CHARS)
      : markdown;

  const candidates: ScannedFencedSchemaBlock[] = [];
  let openFence: {
    charCode: number;
    fenceLen: number;
    rawSchemaRef: string | null;
    lines: string[];
    bodyChars: number;
    oversized: boolean;
  } | null = null;

  let cursor = 0;
  const totalLen = text.length;
  while (cursor < totalLen) {
    const newlineIdx = text.indexOf("\n", cursor);
    const rawLineEnd = newlineIdx === -1 ? totalLen : newlineIdx;
    const lineEnd =
      rawLineEnd > cursor && text.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    const line = text.slice(cursor, lineEnd);
    cursor = newlineIdx === -1 ? totalLen : newlineIdx + 1;

    if (openFence !== null) {
      let pos = 0;
      const lineLen = line.length;
      while (pos < lineLen && isHorizontalWhitespace(line.charCodeAt(pos))) {
        pos += 1;
      }
      let closeLen = 0;
      while (pos + closeLen < lineLen && line.charCodeAt(pos + closeLen) === openFence.charCode) {
        closeLen += 1;
      }
      if (closeLen >= openFence.fenceLen) {
        let trailing = pos + closeLen;
        while (trailing < lineLen && isHorizontalWhitespace(line.charCodeAt(trailing))) {
          trailing += 1;
        }
        if (trailing === lineLen) {
          if (openFence.rawSchemaRef !== null) {
            candidates.push({
              rawSchemaRef: openFence.rawSchemaRef,
              rawJson: openFence.lines.join("\n"),
              oversized: openFence.oversized,
            });
          }
          openFence = null;
          continue;
        }
      }
      if (openFence.rawSchemaRef !== null && !openFence.oversized) {
        const nextChars =
          openFence.bodyChars + (openFence.lines.length > 0 ? 1 : 0) + lineLen;
        if (nextChars > MAX_SCHEMA_FENCE_BODY_CHARS) {
          openFence.oversized = true;
          openFence.lines.length = 0;
        } else {
          openFence.lines.push(line);
          openFence.bodyChars = nextChars;
        }
      }
      continue;
    }

    let pos = 0;
    const lineLen = line.length;
    while (pos < lineLen && isHorizontalWhitespace(line.charCodeAt(pos))) {
      pos += 1;
    }
    if (pos >= lineLen) continue;
    const charCode = line.charCodeAt(pos);
    if (charCode !== 96 && charCode !== 126) continue;
    let fenceLen = 0;
    while (pos + fenceLen < lineLen && line.charCodeAt(pos + fenceLen) === charCode) {
      fenceLen += 1;
    }
    if (fenceLen < 3) continue;
    const info = line.slice(pos + fenceLen);
    if (charCode === 96 && info.indexOf("`") !== -1) continue;

    const rawSchemaRef =
      candidates.length < MAX_CANDIDATE_SCHEMA_FENCES
        ? extractSchemaRefFromFenceInfo(info)
        : null;
    openFence = {
      charCode,
      fenceLen,
      rawSchemaRef,
      lines: [],
      bodyChars: 0,
      oversized: false,
    };
  }

  return candidates;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function canonicalValueString(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalValueString).join(",")}]`;
  }
  if (isPlainRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalValueString(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function deduplicateSchemaBlocks(blocks: SchemaBlock[]): SchemaBlock[] {
  const seen = new Set<string>();
  const deduped: SchemaBlock[] = [];
  for (const block of blocks) {
    const key = `${block.schema}@${block.version}:${canonicalValueString(block.data)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(block);
  }
  return deduped;
}

export interface BoundedSchemaBlocksProjection {
  schemaBlocks: SchemaBlock[];
  schemaBlocksTruncated?: true;
  schemaBlocksOmittedCount?: number;
  schemaBlocksFullReadHint?: string;
}

/**
 * Caps `schemaBlocks` returned in tool read responses (`get_task_history`,
 * `get_task_context`, `search_tasks`) while guaranteeing any single valid block
 * up to the 64 KiB write limit fits, and surfaces explicit truncation metadata
 * plus a `call_api` recovery hint whenever additional blocks are omitted.
 */
export function projectBoundedSchemaBlocks(
  blocks: SchemaBlock[] | null | undefined,
  options?: {
    maxBlocks?: number;
    maxTotalChars?: number;
    maxItemBytes?: number;
    responseBudget?: SchemaBlocksResponseBudget;
    fullReadHint?: string;
  },
): BoundedSchemaBlocksProjection {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { schemaBlocks: [] };
  }
  const maxBlocks = options?.maxBlocks ?? MAX_READ_SCHEMA_BLOCKS_PER_ITEM;
  const maxItemBytes =
    options?.maxItemBytes ?? options?.maxTotalChars ?? MAX_READ_SCHEMA_BLOCKS_BYTES;
  const out: SchemaBlock[] = [];
  let usedBytes = 0;
  for (const block of blocks) {
    if (out.length >= maxBlocks) break;
    const serializedBytes = Buffer.byteLength(JSON.stringify(block) ?? "", "utf8");
    const exceedsItemCap =
      out.length > 0
        ? usedBytes + serializedBytes > maxItemBytes
        : serializedBytes > Math.max(maxItemBytes, MAX_SCHEMA_FENCE_BODY_CHARS * 2);
    if (exceedsItemCap) break;
    if (options?.responseBudget && serializedBytes > options.responseBudget.remainingBytes) {
      break;
    }
    out.push(block);
    usedBytes += serializedBytes;
    if (options?.responseBudget) {
      options.responseBudget.remainingBytes -= serializedBytes;
    }
  }
  const omittedCount = blocks.length - out.length;
  if (omittedCount <= 0) {
    return { schemaBlocks: out };
  }
  return {
    schemaBlocks: out,
    schemaBlocksTruncated: true,
    schemaBlocksOmittedCount: omittedCount,
    schemaBlocksFullReadHint:
      options?.fullReadHint ??
      "Use call_api with GET /api/issues/{id} or GET /api/issues/{id}/comments to read all saved schemaBlocks.",
  };
}

export function boundedReadSchemaBlocks(
  blocks: SchemaBlock[] | null | undefined,
  options?: {
    maxBlocks?: number;
    maxTotalChars?: number;
    maxItemBytes?: number;
    responseBudget?: SchemaBlocksResponseBudget;
  },
): SchemaBlock[] {
  return projectBoundedSchemaBlocks(blocks, options).schemaBlocks;
}

export function normalizeRunnerKvLabelsInput(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (Array.isArray(raw)) {
    if (raw.length > MAX_KV_LABELS_ENTRIES) {
      throw badRequest(`kvLabels cannot exceed ${MAX_KV_LABELS_ENTRIES} entries`, {
        error: "validation_error",
        code: "validation_error",
      });
    }
    const mapped: Record<string, unknown> = Object.create(null);
    for (let i = 0; i < raw.length; i += 1) {
      const entry = raw[i];
      if (!isPlainRecord(entry) || typeof entry.key !== "string" || typeof entry.value !== "string") {
        throw badRequest(`kvLabels[${i}] must be an object with string 'key' and 'value'`, {
          error: "validation_error",
          code: "validation_error",
        });
      }
      if (Object.hasOwn(mapped, entry.key)) {
        throw badRequest(`Duplicate kvLabels key '${entry.key}'`, {
          error: "validation_error",
          code: "validation_error",
        });
      }
      mapped[entry.key] = entry.value;
    }
    return validateWritableKvLabelsOrThrow({ ...mapped });
  }
  if (isPlainRecord(raw)) {
    if (Object.keys(raw).length > MAX_KV_LABELS_ENTRIES) {
      throw badRequest(`kvLabels cannot exceed ${MAX_KV_LABELS_ENTRIES} entries`, {
        error: "validation_error",
        code: "validation_error",
      });
    }
    return validateWritableKvLabelsOrThrow(raw);
  }
  throw badRequest("kvLabels must be an array of { key, value } entries or a string map", {
    error: "validation_error",
    code: "validation_error",
  });
}

export async function collectAndValidateProgressSchemaBlocks(
  dbOrTx: DbOrTx,
  companyId: string,
  options: { explicitBlocks?: unknown; body: string },
): Promise<SchemaBlock[]> {
  const collected: SchemaBlock[] = [];

  if (options.explicitBlocks !== undefined && options.explicitBlocks !== null) {
    if (!Array.isArray(options.explicitBlocks)) {
      throw unprocessable("schemaBlocks must be an array", {
        error: "schema_validation_failed",
        code: "schema_validation_failed",
      });
    }
    if (options.explicitBlocks.length > MAX_SCHEMA_BLOCKS_ENTRIES) {
      throw unprocessable(`schemaBlocks cannot exceed ${MAX_SCHEMA_BLOCKS_ENTRIES} entries`, {
        error: "schema_validation_failed",
        code: "schema_validation_failed",
      });
    }
    for (let i = 0; i < options.explicitBlocks.length; i += 1) {
      const item = options.explicitBlocks[i];
      if (
        !isPlainRecord(item) ||
        typeof item.schema !== "string" ||
        typeof item.version !== "number" ||
        !Number.isInteger(item.version) ||
        item.version < 1
      ) {
        throw unprocessable(
          `schemaBlocks[${i}] requires a schema name string and positive integer version`,
          { error: "schema_validation_failed", code: "schema_validation_failed" },
        );
      }
      let dataObj: Record<string, unknown>;
      if (typeof item.dataJson === "string") {
        if (item.dataJson.length > MAX_SCHEMA_FENCE_BODY_CHARS) {
          throw unprocessable(
            `schemaBlocks[${i}].dataJson exceeds maximum size of ${MAX_SCHEMA_FENCE_BODY_CHARS} characters`,
            { error: "schema_validation_failed", code: "schema_validation_failed" },
          );
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(item.dataJson);
        } catch (err) {
          throw unprocessable(
            `schemaBlocks[${i}].dataJson is not valid JSON: ${err instanceof Error ? err.message : "parse error"}`,
            { error: "schema_validation_failed", code: "schema_validation_failed" },
          );
        }
        if (!isPlainRecord(parsed)) {
          throw unprocessable(`schemaBlocks[${i}].dataJson must encode a JSON object`, {
            error: "schema_validation_failed",
            code: "schema_validation_failed",
          });
        }
        dataObj = parsed;
      } else if (isPlainRecord(item.data)) {
        dataObj = item.data;
      } else {
        throw unprocessable(
          `schemaBlocks[${i}] requires dataJson (JSON-encoded object string) or data (object)`,
          { error: "schema_validation_failed", code: "schema_validation_failed" },
        );
      }
      collected.push({ schema: item.schema, version: item.version, data: dataObj });
    }
  }

  const scanned = scanFencedSchemaBlocks(options.body);
  for (const fence of scanned) {
    let parsedRef: ParsedSchemaRef;
    try {
      parsedRef = parseSchemaRef(fence.rawSchemaRef);
    } catch (err) {
      throw unprocessable(
        err instanceof Error ? err.message : `Invalid schema ref '${fence.rawSchemaRef}'`,
        { error: "invalid_schema_ref", code: "invalid_schema_ref", ref: fence.rawSchemaRef },
      );
    }
    if (fence.oversized) {
      throw unprocessable(
        `Fenced schema block '${parsedRef.ref}' exceeds maximum size of ${MAX_SCHEMA_FENCE_BODY_CHARS} characters`,
        { error: "schema_validation_failed", code: "schema_validation_failed", schema: parsedRef.ref },
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(fence.rawJson);
    } catch (err) {
      throw unprocessable(
        `Fenced schema block '${parsedRef.ref}' contains invalid JSON: ${err instanceof Error ? err.message : "parse error"}`,
        { error: "schema_validation_failed", code: "schema_validation_failed", schema: parsedRef.ref },
      );
    }
    if (!isPlainRecord(parsedJson)) {
      throw unprocessable(`Fenced schema block '${parsedRef.ref}' must contain a JSON object`, {
        error: "schema_validation_failed",
        code: "schema_validation_failed",
        schema: parsedRef.ref,
      });
    }
    collected.push({ schema: parsedRef.name, version: parsedRef.version, data: parsedJson });
  }

  const deduped = deduplicateSchemaBlocks(collected);
  if (deduped.length === 0) return [];
  if (deduped.length > MAX_SCHEMA_BLOCKS_ENTRIES) {
    throw unprocessable(`Total schema blocks cannot exceed ${MAX_SCHEMA_BLOCKS_ENTRIES}`, {
      error: "schema_validation_failed",
      code: "schema_validation_failed",
    });
  }
  return validateSchemaBlocks(dbOrTx, companyId, deduped);
}

/**
 * Extracts valid fenced schema blocks from a final reply comment body and
 * atomically merges them onto `issueComments.schemaBlocks` under a row lock.
 * Reuses resolved schemas across fences/comments and skips writes when unchanged.
 */
export async function persistValidFencedSchemaBlocksOnComment(
  dbOrTx: DbOrTx,
  companyId: string,
  commentId: string,
  body: string,
  options?: {
    existingSchemaBlocks?: SchemaBlock[] | null;
    schemaCache?: Map<string, Record<string, unknown> | null>;
  },
): Promise<SchemaBlock[]> {
  const scanned = scanFencedSchemaBlocks(body);
  if (scanned.length === 0) return (options?.existingSchemaBlocks ?? []) as SchemaBlock[];

  const candidates: Array<{ parsedRef: ParsedSchemaRef; data: Record<string, unknown> }> = [];
  for (const fence of scanned) {
    if (fence.oversized) continue;
    let parsedRef: ParsedSchemaRef;
    let parsedJson: unknown;
    try {
      parsedRef = parseSchemaRef(fence.rawSchemaRef);
      parsedJson = JSON.parse(fence.rawJson);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsedJson)) continue;
    candidates.push({ parsedRef, data: parsedJson });
  }
  if (candidates.length === 0) return (options?.existingSchemaBlocks ?? []) as SchemaBlock[];

  const cache = options?.schemaCache ?? new Map<string, Record<string, unknown> | null>();
  const valid: SchemaBlock[] = [];
  for (const candidate of candidates) {
    let jsonSchema = cache.get(candidate.parsedRef.ref);
    if (jsonSchema === undefined) {
      try {
        const schemaView = await getCompanySchema(dbOrTx, companyId, candidate.parsedRef.ref);
        jsonSchema = schemaView.jsonSchema;
      } catch {
        jsonSchema = null;
      }
      cache.set(candidate.parsedRef.ref, jsonSchema);
    }
    if (!jsonSchema) continue;
    if (validateAgainstJsonSchema(jsonSchema, candidate.data).valid) {
      valid.push({
        schema: candidate.parsedRef.name,
        version: candidate.parsedRef.version,
        data: candidate.data,
      });
    }
  }
  if (valid.length === 0) return (options?.existingSchemaBlocks ?? []) as SchemaBlock[];

  if (options?.existingSchemaBlocks !== undefined) {
    const knownExisting = (options.existingSchemaBlocks ?? []) as SchemaBlock[];
    const dedupedKnown = deduplicateSchemaBlocks(knownExisting).slice(0, MAX_SCHEMA_BLOCKS_ENTRIES);
    const previewMerged = deduplicateSchemaBlocks([...knownExisting, ...valid]).slice(
      0,
      MAX_SCHEMA_BLOCKS_ENTRIES,
    );
    if (
      previewMerged.length === knownExisting.length &&
      canonicalValueString(previewMerged) === canonicalValueString(dedupedKnown)
    ) {
      return knownExisting;
    }
  }

  return dbOrTx.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const [locked] = await tx
      .select({ schemaBlocks: issueComments.schemaBlocks })
      .from(issueComments)
      .where(and(eq(issueComments.id, commentId), eq(issueComments.companyId, companyId)))
      .for("update")
      .limit(1);
    const currentBlocks = ((locked?.schemaBlocks ?? []) as SchemaBlock[]);
    const dedupedCurrent = deduplicateSchemaBlocks(currentBlocks).slice(0, MAX_SCHEMA_BLOCKS_ENTRIES);
    const merged = deduplicateSchemaBlocks([...currentBlocks, ...valid]).slice(
      0,
      MAX_SCHEMA_BLOCKS_ENTRIES,
    );
    if (
      merged.length === currentBlocks.length &&
      canonicalValueString(merged) === canonicalValueString(dedupedCurrent)
    ) {
      return currentBlocks;
    }
    await tx
      .update(issueComments)
      .set({ schemaBlocks: merged })
      .where(and(eq(issueComments.id, commentId), eq(issueComments.companyId, companyId)));
    return merged;
  });
}

import type { CapabilityJsonValue } from "../mock-core/capability-control-plane-types.js";

export interface CapabilitySchemaBlock {
  schema: string;
  version: number;
  data: Record<string, CapabilityJsonValue>;
}

export class FinishTaskInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FinishTaskInputError";
  }
}

const SCHEMA_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SCHEMA_REF_PATTERN = /^([a-z0-9][a-z0-9_-]{0,63})@([1-9][0-9]*)$/;
export const MAX_FINISH_TASK_SCHEMA_BLOCKS = 32;
const MAX_DATA_JSON_CHARS = 65_536;
const MAX_SCANNED_MARKDOWN_CHARS = 512 * 1024;
const MAX_CANDIDATE_SCHEMA_FENCES = 64;

export function isPlainJsonRecord(
  value: unknown,
): value is Record<string, CapabilityJsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseMockSchemaRef(rawRef: string): {
  ref: string;
  name: string;
  version: number;
} {
  const normalized = rawRef.trim().toLowerCase();
  const match = SCHEMA_REF_PATTERN.exec(normalized);
  if (!match) {
    throw new FinishTaskInputError(
      `Invalid resultSchemaRef '${rawRef}'. Expected <name>@<positive-integer>.`,
    );
  }
  const name = match[1]!;
  const version = Number.parseInt(match[2]!, 10);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new FinishTaskInputError(
      `Invalid resultSchemaRef version in '${rawRef}'.`,
    );
  }
  return { ref: `${name}@${version}`, name, version };
}

/**
 * Validates and normalizes additive structured `output` and `schemaBlocks` fields on
 * `finish_task`. Only includes keys present on input so legacy `{ summary }` payloads
 * keep their exact canonical command shape and idempotency hash.
 */
export function normalizeFinishTaskPayload(input: Record<string, unknown>): {
  output?: Record<string, CapabilityJsonValue>;
  schemaBlocks?: CapabilitySchemaBlock[];
} {
  let normalizedOutput: Record<string, CapabilityJsonValue> | undefined;
  if (input.output !== undefined) {
    if (!isPlainJsonRecord(input.output)) {
      throw new FinishTaskInputError("output must be a plain JSON object.");
    }
    normalizedOutput = structuredClone(input.output);
  }

  let normalizedBlocks: CapabilitySchemaBlock[] | undefined;
  if (input.schemaBlocks !== undefined) {
    if (!Array.isArray(input.schemaBlocks)) {
      throw new FinishTaskInputError("schemaBlocks must be an array.");
    }
    if (input.schemaBlocks.length > MAX_FINISH_TASK_SCHEMA_BLOCKS) {
      throw new FinishTaskInputError(
        `schemaBlocks may contain at most ${MAX_FINISH_TASK_SCHEMA_BLOCKS} items.`,
      );
    }
    normalizedBlocks = [];
    for (const [index, entry] of input.schemaBlocks.entries()) {
      if (!isPlainJsonRecord(entry)) {
        throw new FinishTaskInputError(`schemaBlocks[${index}] must be an object.`);
      }
      const allowedKeys = new Set(["schema", "version", "data", "dataJson"]);
      for (const key of Object.keys(entry)) {
        if (!allowedKeys.has(key)) {
          throw new FinishTaskInputError(`schemaBlocks[${index}].${key} is not allowed.`);
        }
      }
      if (typeof entry.schema !== "string" || !SCHEMA_NAME_PATTERN.test(entry.schema)) {
        throw new FinishTaskInputError(
          `schemaBlocks[${index}].schema must match ^[a-z0-9][a-z0-9_-]{0,63}$.`,
        );
      }
      if (typeof entry.version !== "number" || !Number.isSafeInteger(entry.version) || entry.version < 1) {
        throw new FinishTaskInputError(
          `schemaBlocks[${index}].version must be a positive integer.`,
        );
      }
      const hasData = entry.data !== undefined;
      const hasDataJson = entry.dataJson !== undefined;
      if (hasData === hasDataJson) {
        throw new FinishTaskInputError(
          `schemaBlocks[${index}] must specify exactly one of data or dataJson.`,
        );
      }
      let data: Record<string, CapabilityJsonValue>;
      if (hasData) {
        if (!isPlainJsonRecord(entry.data)) {
          throw new FinishTaskInputError(`schemaBlocks[${index}].data must be a JSON object.`);
        }
        data = structuredClone(entry.data);
      } else {
        if (typeof entry.dataJson !== "string" || entry.dataJson.length < 2 || entry.dataJson.length > MAX_DATA_JSON_CHARS) {
          throw new FinishTaskInputError(
            `schemaBlocks[${index}].dataJson must be a JSON string between 2 and ${MAX_DATA_JSON_CHARS} characters.`,
          );
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(entry.dataJson);
        } catch (err) {
          throw new FinishTaskInputError(
            `schemaBlocks[${index}].dataJson is invalid JSON: ${err instanceof Error ? err.message : "parse error"}`,
          );
        }
        if (!isPlainJsonRecord(parsed)) {
          throw new FinishTaskInputError(
            `schemaBlocks[${index}].dataJson must parse to a JSON object.`,
          );
        }
        data = parsed;
      }
      normalizedBlocks.push({ schema: entry.schema, version: entry.version, data });
    }
  }

  return {
    ...(normalizedOutput !== undefined ? { output: normalizedOutput } : {}),
    ...(normalizedBlocks !== undefined ? { schemaBlocks: normalizedBlocks } : {}),
  };
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .filter((key) => obj[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function schemaBlockKey(block: CapabilitySchemaBlock): string {
  return `${block.schema}@${block.version}:${canonicalJson(block.data)}`;
}

/** Deduplicates schemaBlocks and throws if unique count exceeds `maxBlocks`. */
export function dedupeMockSchemaBlocks(
  blocks: readonly CapabilitySchemaBlock[],
  maxBlocks = MAX_FINISH_TASK_SCHEMA_BLOCKS,
): CapabilitySchemaBlock[] {
  if (blocks.length === 0) return [];
  const seen = new Set<string>();
  const deduped: CapabilitySchemaBlock[] = [];
  for (const block of blocks) {
    const key = schemaBlockKey(block);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(structuredClone(block));
    if (deduped.length > maxBlocks) {
      throw new FinishTaskInputError(`schemaBlocks may contain at most ${maxBlocks} items.`);
    }
  }
  return deduped;
}

/** Deduplicate and retain the most recent schemaBlocks up to MAX_FINISH_TASK_SCHEMA_BLOCKS. */
export function mergeMockSchemaBlocks(
  existing: readonly CapabilitySchemaBlock[] | undefined,
  incoming: readonly CapabilitySchemaBlock[],
): CapabilitySchemaBlock[] {
  const combined = [...(existing ?? []), ...incoming];
  const dedupedReversed: CapabilitySchemaBlock[] = [];
  const seen = new Set<string>();
  for (let i = combined.length - 1; i >= 0; i -= 1) {
    const block = combined[i]!;
    const key = schemaBlockKey(block);
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedReversed.push(structuredClone(block));
    if (dedupedReversed.length >= MAX_FINISH_TASK_SCHEMA_BLOCKS) break;
  }
  return dedupedReversed.reverse();
}

function countFenceIndent(text: string, start: number, end: number): number {
  let indent = 0;
  while (start + indent < end && text[start + indent] === " ") {
    indent += 1;
    if (indent > 3) return -1;
  }
  if (start + indent < end && text[start + indent] === "\t") return -1;
  return indent;
}

function countRepeatedChar(text: string, start: number, end: number, target: string): number {
  let count = 0;
  while (start + count < end && text[start + count] === target) count += 1;
  return count;
}

function isAsciiSpacesOrTabsOnly(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (text[i] !== " " && text[i] !== "\t") return false;
  }
  return true;
}

function extractSchemaRefFromInfo(text: string, start: number, end: number): string | null {
  let i = start;
  let tokenIndex = 0;
  let isJsonFence = false;
  while (i < end) {
    while (i < end && (text[i] === " " || text[i] === "\t")) i += 1;
    if (i >= end) break;
    const tokenStart = i;
    while (i < end && text[i] !== " " && text[i] !== "\t") i += 1;
    const token = text.slice(tokenStart, i);
    if (tokenIndex === 0) {
      if (token.toLowerCase() !== "json") return null;
      isJsonFence = true;
    } else if (isJsonFence && token.toLowerCase().startsWith("schema=")) {
      return token.slice("schema=".length).trim().toLowerCase();
    }
    tokenIndex += 1;
  }
  return null;
}

/**
 * Single-pass linear CommonMark scanner for ```` ```json schema=<name>@<version> ````
 * blocks inside Markdown text, matching server `scanSchemaFences` semantics.
 */
export function scanMockSchemaFences(
  markdown: string | null | undefined,
  options: { strict?: boolean } = {},
): CapabilitySchemaBlock[] {
  if (!markdown || markdown.length === 0) return [];
  const strict = options.strict ?? false;
  if (markdown.length > MAX_SCANNED_MARKDOWN_CHARS && strict) {
    throw new FinishTaskInputError(
      `Markdown input exceeds maximum schema-fence scan size of ${MAX_SCANNED_MARKDOWN_CHARS} characters.`,
    );
  }
  const text =
    markdown.length > MAX_SCANNED_MARKDOWN_CHARS
      ? markdown.slice(0, MAX_SCANNED_MARKDOWN_CHARS)
      : markdown;

  const blocks: CapabilitySchemaBlock[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  let activeSchemaRef: ReturnType<typeof parseMockSchemaRef> | null = null;
  let bodyChunks: string[] = [];
  let bodyChars = 0;
  let bodyOverflowed = false;
  let candidateFenceCount = 0;
  let pos = 0;

  while (pos < text.length) {
    const newlineIdx = text.indexOf("\n", pos);
    const nextPos = newlineIdx === -1 ? text.length : newlineIdx + 1;
    let lineEnd = newlineIdx === -1 ? text.length : newlineIdx;
    if (lineEnd > pos && text[lineEnd - 1] === "\r") lineEnd -= 1;
    const lineStart = pos;
    pos = nextPos;

    if (openFenceChar === null) {
      const indent = countFenceIndent(text, lineStart, lineEnd);
      if (indent === -1) continue;
      const fenceStart = lineStart + indent;
      if (fenceStart >= lineEnd) continue;
      const ch = text[fenceStart];
      if (ch !== "`" && ch !== "~") continue;
      const fenceLen = countRepeatedChar(text, fenceStart, lineEnd, ch);
      if (fenceLen < 3) continue;
      const infoStart = fenceStart + fenceLen;
      if (ch === "`" && text.slice(infoStart, lineEnd).includes("`")) continue;

      openFenceChar = ch;
      openFenceLen = fenceLen;
      activeSchemaRef = null;
      bodyChunks = [];
      bodyChars = 0;
      bodyOverflowed = false;

      const rawSchemaRef = extractSchemaRefFromInfo(text, infoStart, lineEnd);
      if (rawSchemaRef !== null) {
        candidateFenceCount += 1;
        if (candidateFenceCount > MAX_CANDIDATE_SCHEMA_FENCES) {
          if (strict) {
            throw new FinishTaskInputError(
              `Markdown contains more than ${MAX_CANDIDATE_SCHEMA_FENCES} schema code fences.`,
            );
          }
          continue;
        }
        try {
          activeSchemaRef = parseMockSchemaRef(rawSchemaRef);
        } catch (err) {
          if (strict) throw err;
          activeSchemaRef = null;
        }
      }
      continue;
    }

    const closeIndent = countFenceIndent(text, lineStart, lineEnd);
    if (closeIndent !== -1) {
      const closeStart = lineStart + closeIndent;
      const closeLen = countRepeatedChar(text, closeStart, lineEnd, openFenceChar);
      if (closeLen >= openFenceLen && isAsciiSpacesOrTabsOnly(text, closeStart + closeLen, lineEnd)) {
        const closedSchemaRef = activeSchemaRef;
        const closedChunks = bodyChunks;
        const closedOverflowed = bodyOverflowed;
        openFenceChar = null;
        openFenceLen = 0;
        activeSchemaRef = null;
        bodyChunks = [];
        bodyChars = 0;
        bodyOverflowed = false;

        if (closedSchemaRef !== null) {
          if (closedOverflowed) {
            if (strict) {
              throw new FinishTaskInputError(
                `Fenced JSON block for schema '${closedSchemaRef.ref}' exceeds ${MAX_DATA_JSON_CHARS} characters.`,
              );
            }
            continue;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(closedChunks.join("\n").trim());
          } catch {
            if (strict) {
              throw new FinishTaskInputError(
                `Fenced JSON block for schema '${closedSchemaRef.ref}' contains invalid JSON.`,
              );
            }
            continue;
          }
          if (!isPlainJsonRecord(parsed)) {
            if (strict) {
              throw new FinishTaskInputError(
                `Fenced JSON block for schema '${closedSchemaRef.ref}' must be a JSON object.`,
              );
            }
            continue;
          }
          blocks.push({ schema: closedSchemaRef.name, version: closedSchemaRef.version, data: parsed });
        }
        continue;
      }
    }

    if (activeSchemaRef !== null && !bodyOverflowed) {
      const lineLen = lineEnd - lineStart;
      const nextChars = bodyChars + (bodyChunks.length > 0 ? 1 : 0) + lineLen;
      if (nextChars > MAX_DATA_JSON_CHARS) {
        bodyOverflowed = true;
        bodyChunks = [];
      } else {
        bodyChunks.push(text.slice(lineStart, lineEnd));
        bodyChars = nextChars;
      }
    }
  }

  if (openFenceChar !== null && activeSchemaRef !== null && strict) {
    throw new FinishTaskInputError(
      `Unterminated fenced JSON block for schema '${activeSchemaRef.ref}'.`,
    );
  }
  return blocks;
}

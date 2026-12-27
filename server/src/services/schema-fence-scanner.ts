import {
  canonicalizeJsonSchema,
  parseSchemaRef,
  type ParsedSchemaRef,
  type SchemaBlock,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";

export const MAX_SCANNED_MARKDOWN_CHARS = 512 * 1024;
export const MAX_SCHEMA_FENCE_BODY_CHARS = 64 * 1024;
export const MAX_CANDIDATE_SCHEMA_FENCES = 64;
export const MAX_SCHEMA_BLOCKS = 32;

export interface ScanSchemaFencesOptions {
  /**
   * When true, malformed `schema=` refs, oversized/unclosed `schema=` fences,
   * or invalid/non-object JSON inside a `schema=` fence throw 422 HttpError.
   * When false, malformed historical fences are skipped without throwing.
   */
  strict?: boolean;
}

function countFenceIndent(text: string, start: number, end: number): number {
  let indent = 0;
  while (start + indent < end && text[start + indent] === " ") {
    indent += 1;
    if (indent > 3) return -1;
  }
  if (start + indent < end && text[start + indent] === "\t") {
    return -1;
  }
  return indent;
}

function countRepeatedChar(
  text: string,
  start: number,
  end: number,
  target: string,
): number {
  let count = 0;
  while (start + count < end && text[start + count] === target) {
    count += 1;
  }
  return count;
}

function isAsciiSpacesOrTabsOnly(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const ch = text[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function containsBacktick(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (text[i] === "`") return true;
  }
  return false;
}

function extractSchemaRefFromInfo(
  text: string,
  start: number,
  end: number,
): string | null {
  let i = start;
  let tokenIndex = 0;
  let isJsonFence = false;

  while (i < end) {
    while (i < end && (text[i] === " " || text[i] === "\t")) {
      i += 1;
    }
    if (i >= end) break;
    const tokenStart = i;
    while (i < end && text[i] !== " " && text[i] !== "\t") {
      i += 1;
    }
    const token = text.slice(tokenStart, i);
    if (tokenIndex === 0) {
      if (token.toLowerCase() !== "json") {
        return null;
      }
      isJsonFence = true;
    } else if (isJsonFence && token.toLowerCase().startsWith("schema=")) {
      return token.slice("schema=".length).trim().toLowerCase();
    }
    tokenIndex += 1;
  }

  return null;
}

/**
 * Single-pass linear O(N) CommonMark fenced code block scanner for
 * ```` ```json schema=<name>@<version> ```` blocks.
 *
 * Security invariant: NEVER uses multi-line lazy regexes or backreferences.
 * Once any CommonMark fence opens (`openFenceChar` + `openFenceLen`), lines are
 * consumed linearly until a matching closing fence or EOF, so repeated unclosed
 * ```` ```json ```` lines never trigger quadratic rescanning.
 */
export function scanSchemaFences(
  markdown: string | null | undefined,
  options: ScanSchemaFencesOptions = {},
): SchemaBlock[] {
  if (!markdown || markdown.length === 0) return [];

  const strict = options.strict ?? false;
  if (markdown.length > MAX_SCANNED_MARKDOWN_CHARS) {
    if (strict) {
      throw unprocessable(
        `Markdown input exceeds maximum schema-fence scan size of ${MAX_SCANNED_MARKDOWN_CHARS} characters`,
        {
          code: "schema_fence_parse_error",
          maxChars: MAX_SCANNED_MARKDOWN_CHARS,
        },
      );
    }
  }
  const text =
    markdown.length > MAX_SCANNED_MARKDOWN_CHARS
      ? markdown.slice(0, MAX_SCANNED_MARKDOWN_CHARS)
      : markdown;

  const blocks: SchemaBlock[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  let activeSchemaRef: ParsedSchemaRef | null = null;
  let bodyChunks: string[] = [];
  let bodyChars = 0;
  let bodyOverflowed = false;
  let candidateFenceCount = 0;

  let pos = 0;
  const len = text.length;

  while (pos <= len) {
    if (pos === len) break;

    const newlineIdx = text.indexOf("\n", pos);
    const nextPos = newlineIdx === -1 ? len + 1 : newlineIdx + 1;
    let lineEnd = newlineIdx === -1 ? len : newlineIdx;
    if (lineEnd > pos && text[lineEnd - 1] === "\r") {
      lineEnd -= 1;
    }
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
      if (ch === "`" && containsBacktick(text, infoStart, lineEnd)) {
        // CommonMark: backtick fence info strings may not contain backticks.
        continue;
      }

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
            throw unprocessable(
              `Markdown contains more than ${MAX_CANDIDATE_SCHEMA_FENCES} schema code fences`,
              {
                error: "schema_validation_failed",
                code: "schema_validation_failed",
              },
            );
          }
          continue;
        }

        try {
          activeSchemaRef = parseSchemaRef(rawSchemaRef);
        } catch (err) {
          if (strict) {
            throw unprocessable(
              err instanceof Error
                ? err.message
                : `Invalid schema reference '${rawSchemaRef}'`,
              {
                error: "invalid_schema_ref",
                code: "invalid_schema_ref",
                ref: rawSchemaRef,
              },
            );
          }
          activeSchemaRef = null;
        }
      }
      continue;
    }

    // Inside an open fence: check whether this line is a matching closing fence.
    const closeIndent = countFenceIndent(text, lineStart, lineEnd);
    if (closeIndent !== -1) {
      const closeStart = lineStart + closeIndent;
      const closeLen = countRepeatedChar(text, closeStart, lineEnd, openFenceChar);
      if (
        closeLen >= openFenceLen &&
        isAsciiSpacesOrTabsOnly(text, closeStart + closeLen, lineEnd)
      ) {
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
              throw unprocessable(
                `Fenced JSON block for schema '${closedSchemaRef.ref}' exceeds ${MAX_SCHEMA_FENCE_BODY_CHARS} characters`,
                {
                  error: "schema_validation_failed",
                  code: "schema_validation_failed",
                  schema: closedSchemaRef.ref,
                },
              );
            }
            continue;
          }

          const rawJson = closedChunks.join("\n").trim();
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawJson);
          } catch {
            if (strict) {
              throw unprocessable(
                `Fenced JSON block for schema '${closedSchemaRef.ref}' contains invalid JSON`,
                {
                  error: "schema_validation_failed",
                  code: "schema_validation_failed",
                  schema: closedSchemaRef.ref,
                },
              );
            }
            continue;
          }

          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            if (strict) {
              throw unprocessable(
                `Fenced JSON block for schema '${closedSchemaRef.ref}' must be a JSON object`,
                {
                  error: "schema_validation_failed",
                  code: "schema_validation_failed",
                  schema: closedSchemaRef.ref,
                },
              );
            }
            continue;
          }

          blocks.push({
            schema: closedSchemaRef.name,
            version: closedSchemaRef.version,
            data: parsed as Record<string, unknown>,
          });
        }
        continue;
      }
    }

    // Content line inside an open fence: only buffer when tracking a schema fence.
    if (activeSchemaRef !== null && !bodyOverflowed) {
      const lineLen = lineEnd - lineStart;
      const nextChars = bodyChars + (bodyChunks.length > 0 ? 1 : 0) + lineLen;
      if (nextChars > MAX_SCHEMA_FENCE_BODY_CHARS) {
        bodyOverflowed = true;
        bodyChunks = [];
      } else {
        bodyChunks.push(text.slice(lineStart, lineEnd));
        bodyChars = nextChars;
      }
    }
  }

  if (openFenceChar !== null && activeSchemaRef !== null && strict) {
    throw unprocessable(
      `Unterminated fenced JSON block for schema '${activeSchemaRef.ref}'`,
      {
        error: "schema_validation_failed",
        code: "schema_validation_failed",
        schema: activeSchemaRef.ref,
      },
    );
  }

  return blocks;
}

export function dedupeSchemaBlocks(
  blocks: readonly SchemaBlock[],
  options: { maxBlocks?: number } = {},
): SchemaBlock[] {
  if (blocks.length === 0) return [];
  const maxBlocks = options.maxBlocks ?? MAX_SCHEMA_BLOCKS;
  const seen = new Set<string>();
  const deduped: SchemaBlock[] = [];

  for (const block of blocks) {
    const key = `${block.schema}@${block.version}:${canonicalizeJsonSchema(block.data)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(block);
    if (deduped.length > maxBlocks) {
      throw unprocessable(`At most ${maxBlocks} schemaBlocks are allowed`, {
        error: "schema_validation_failed",
        code: "schema_validation_failed",
      });
    }
  }

  return deduped;
}

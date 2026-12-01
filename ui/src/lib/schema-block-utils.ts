import {
  SCHEMA_REF_REGEX,
  parseSchemaRef,
  type ParsedSchemaRef,
  type SchemaBlock,
} from "@paperclipai/shared";

export const EMPTY_SCHEMA_BLOCKS: readonly SchemaBlock[] = [];

const SCHEMA_META_TOKEN_RE = /(?:^|\s)schema=([a-z0-9][a-z0-9_-]{0,63}@[1-9][0-9]*)(?=\s|$)/i;
const FENCED_JSON_BLOCK_RE = /^(`{3,}|~{3,})[ \t]*json(?:[ \t]+([^\r\n]*))?\r?\n([\s\S]*?)\r?\n\1[ \t]*$/gim;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type CanonicalStackItem =
  | { kind: "token"; text: string }
  | { kind: "exit"; ref: object }
  | { kind: "value"; value: unknown };

/**
 * Iteratively serializes arbitrary JSON-like values with sorted object keys
 * using an explicit heap stack so deeply nested payloads neither overflow the
 * call stack nor collide under depth truncation.
 */
function serializeCanonicalJson(root: unknown): string {
  const parts: string[] = [];
  const activeAncestors = new Set<object>();
  const stack: CanonicalStackItem[] = [{ kind: "value", value: root }];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.kind === "token") {
      parts.push(current.text);
      continue;
    }
    if (current.kind === "exit") {
      activeAncestors.delete(current.ref);
      continue;
    }

    const value = current.value;
    if (value === null || value === undefined) {
      parts.push("null");
      continue;
    }
    if (typeof value === "boolean" || typeof value === "number") {
      parts.push(Number.isFinite(value as number) || typeof value === "boolean" ? String(value) : "null");
      continue;
    }
    if (typeof value === "string") {
      parts.push(JSON.stringify(value));
      continue;
    }
    if (Array.isArray(value)) {
      if (activeAncestors.has(value)) {
        parts.push('"[Circular]"');
        continue;
      }
      if (value.length === 0) {
        parts.push("[]");
        continue;
      }
      activeAncestors.add(value);
      stack.push({ kind: "exit", ref: value });
      stack.push({ kind: "token", text: "]" });
      for (let idx = value.length - 1; idx >= 0; idx -= 1) {
        stack.push({ kind: "value", value: value[idx] });
        if (idx > 0) {
          stack.push({ kind: "token", text: "," });
        }
      }
      stack.push({ kind: "token", text: "[" });
      continue;
    }
    if (isPlainRecord(value)) {
      if (activeAncestors.has(value)) {
        parts.push('"[Circular]"');
        continue;
      }
      const keys = Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort();
      if (keys.length === 0) {
        parts.push("{}");
        continue;
      }
      activeAncestors.add(value);
      stack.push({ kind: "exit", ref: value });
      stack.push({ kind: "token", text: "}" });
      for (let idx = keys.length - 1; idx >= 0; idx -= 1) {
        const key = keys[idx]!;
        stack.push({ kind: "value", value: value[key] });
        stack.push({ kind: "token", text: `${JSON.stringify(key)}:` });
        if (idx > 0) {
          stack.push({ kind: "token", text: "," });
        }
      }
      stack.push({ kind: "token", text: "{" });
      continue;
    }
    parts.push(JSON.stringify(String(value)));
  }

  return parts.join("");
}

export function canonicalSchemaBlockKey(block: SchemaBlock): string {
  return `${block.schema.toLowerCase()}@${block.version}:${serializeCanonicalJson(block.data)}`;
}

export function parseSchemaFenceMeta(meta: string | null | undefined): ParsedSchemaRef | null {
  if (!meta) return null;
  const match = SCHEMA_META_TOKEN_RE.exec(meta);
  if (!match?.[1]) return null;
  try {
    return parseSchemaRef(match[1].toLowerCase());
  } catch {
    return null;
  }
}

export interface ParsedFencedSchemaBlock {
  block: SchemaBlock;
  rawJson: string;
}

/**
 * Parses a JSON code-fence payload into a `SchemaBlock` when valid.
 *
 * Supports:
 * 1. Explicit fence metadata (` ```json schema=<name>@<version> `) with raw `data` object
 *    (or `{ schema, data }` envelope).
 * 2. Envelope JSON (` ```json\n{ "schema": "<name>@<version>", "data": { ... } }\n``` `)
 *    emitted by `formatBlocksAsFencedJson`.
 *
 * Returns `null` when JSON is malformed or not a schema object so callers fall back
 * cleanly to standard code block rendering.
 */
export function parseJsonSchemaBlock(
  rawCode: string,
  explicitRef?: string | null,
): ParsedFencedSchemaBlock | null {
  const trimmed = rawCode.trim();
  if (!trimmed.startsWith("{")) return null;

  let parsedRef: ParsedSchemaRef | null = null;
  if (explicitRef) {
    try {
      parsedRef = parseSchemaRef(explicitRef.toLowerCase());
    } catch {
      return null;
    }
  } else if (!trimmed.includes('"schema"') || !trimmed.includes('"data"')) {
    return null;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isPlainRecord(parsedJson)) return null;

  if (parsedRef) {
    const keys = Object.keys(parsedJson);
    const isWrappedEnvelope =
      keys.length === 2 &&
      typeof parsedJson.schema === "string" &&
      parsedJson.schema.trim().toLowerCase() === parsedRef.ref &&
      isPlainRecord(parsedJson.data);
    const data = isWrappedEnvelope ? (parsedJson.data as Record<string, unknown>) : parsedJson;
    return {
      block: {
        schema: parsedRef.name,
        version: parsedRef.version,
        data,
      },
      rawJson: JSON.stringify(data, null, 2),
    };
  }

  const keys = Object.keys(parsedJson);
  if (
    keys.length !== 2 ||
    typeof parsedJson.schema !== "string" ||
    !SCHEMA_REF_REGEX.test(parsedJson.schema.trim().toLowerCase()) ||
    !isPlainRecord(parsedJson.data)
  ) {
    return null;
  }

  try {
    const envelopeRef = parseSchemaRef(parsedJson.schema.trim().toLowerCase());
    return {
      block: {
        schema: envelopeRef.name,
        version: envelopeRef.version,
        data: parsedJson.data,
      },
      rawJson: JSON.stringify(parsedJson.data, null, 2),
    };
  } catch {
    return null;
  }
}

export function extractFencedSchemaBlocks(markdown: string | null | undefined): SchemaBlock[] {
  if (!markdown || (!markdown.includes("```") && !markdown.includes("~~~"))) {
    return EMPTY_SCHEMA_BLOCKS as SchemaBlock[];
  }
  const found: SchemaBlock[] = [];
  FENCED_JSON_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCED_JSON_BLOCK_RE.exec(markdown)) !== null) {
    const meta = match[2] ?? null;
    const rawBody = match[3] ?? "";
    const metaRef = parseSchemaFenceMeta(meta);
    const parsed = parseJsonSchemaBlock(rawBody, metaRef?.ref ?? null);
    if (parsed) {
      found.push(parsed.block);
    }
  }
  return found;
}

export function getUnfencedSchemaBlocks(
  markdown: string | null | undefined,
  blocks: readonly SchemaBlock[] | null | undefined,
): readonly SchemaBlock[] {
  if (!blocks || blocks.length === 0) return EMPTY_SCHEMA_BLOCKS;
  if (!markdown || (!markdown.includes("```") && !markdown.includes("~~~"))) {
    return blocks;
  }
  const fenced = extractFencedSchemaBlocks(markdown);
  if (fenced.length === 0) return blocks;
  const fencedKeys = new Set(fenced.map(canonicalSchemaBlockKey));
  const remaining = blocks.filter((block) => !fencedKeys.has(canonicalSchemaBlockKey(block)));
  return remaining.length > 0 ? remaining : EMPTY_SCHEMA_BLOCKS;
}

export function hasMatchingSchemaBlock(
  schemaRef: string | null | undefined,
  sources: {
    schemaBlocks?: readonly SchemaBlock[] | null;
    markdownBodies?: ReadonlyArray<string | null | undefined>;
    commentSchemaBlocks?: ReadonlyArray<readonly SchemaBlock[] | null | undefined>;
  },
): boolean {
  if (!schemaRef) return false;
  let target: ParsedSchemaRef;
  try {
    target = parseSchemaRef(schemaRef.trim().toLowerCase());
  } catch {
    return false;
  }

  const matches = (block: SchemaBlock) =>
    block.schema.toLowerCase() === target.name && block.version === target.version;

  if (sources.schemaBlocks?.some(matches)) return true;
  if (sources.commentSchemaBlocks?.some((list) => list?.some(matches))) return true;
  if (sources.markdownBodies) {
    for (const body of sources.markdownBodies) {
      if (!body) continue;
      if (extractFencedSchemaBlocks(body).some(matches)) return true;
    }
  }
  return false;
}

export function safeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

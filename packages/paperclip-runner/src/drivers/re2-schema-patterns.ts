/**
 * Tool input schemas use ECMAScript regular expressions. A client that checks
 * schemas with RE2 (the Antigravity CLI, a Go program) refuses `\uXXXX`
 * escapes and with them its whole toolbox. This rewrites those escapes to the
 * equivalent RE2 form `\x{...}` in a copy of the schema served to such a
 * client. Calls are still validated by the Runner against the original schema.
 */

type Json = unknown;

const HEX4 = /^[0-9a-fA-F]{4}$/;

/**
 * The first construct in `pattern` that RE2 refuses (lookaround, backreference,
 * a \u or \c escape), or null. Conservative: it does not prove a pattern valid.
 */
export function re2Incompatibility(pattern: string): string | null {
  for (let index = 0; index < pattern.length; index++) {
    if (pattern[index] !== "\\") continue;
    const next = pattern[index + 1] ?? "";
    if (next === "u") return "\\u escape";
    if (/[1-9]/.test(next)) return "backreference";
    if (next === "k") return "named backreference";
    if (next === "c") return "control escape";
    index++;
  }
  if (/\(\?<?[=!]/.test(pattern)) return "lookaround";
  return null;
}

/**
 * The RE2 form of an ECMAScript pattern, or null when it has none (a lone
 * surrogate, lookaround, a backreference). A schema served without such a
 * pattern is looser for the client only; the Runner validates the original.
 */
export function re2PortablePattern(pattern: string): string | null {
  const portable = escapesToRe2(pattern);
  return portable !== null && re2Incompatibility(portable) === null ? portable : null;
}

function escapesToRe2(pattern: string): string | null {
  let output = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]!;
    if (character !== "\\") { output += character; continue; }
    const next = pattern[index + 1];
    if (next !== "u") {
      // Copy any other escape whole, so an escaped backslash never starts a new one.
      output += character + (next ?? "");
      index++;
      continue;
    }
    let codePoint: number;
    let consumed: number;
    const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(pattern.slice(index + 2));
    if (braced) {
      codePoint = Number.parseInt(braced[1]!, 16);
      consumed = 2 + braced[0].length;
    } else if (HEX4.test(pattern.slice(index + 2, index + 6))) {
      codePoint = Number.parseInt(pattern.slice(index + 2, index + 6), 16);
      consumed = 6;
      if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
        const low = pattern.slice(index + 6, index + 12);
        const lowCode = /^\\u[0-9a-fA-F]{4}$/.test(low) ? Number.parseInt(low.slice(2), 16) : NaN;
        if (!(lowCode >= 0xdc00 && lowCode <= 0xdfff)) return null;
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (lowCode - 0xdc00);
        consumed = 12;
      } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
        return null;
      }
    } else {
      return null;
    }
    output += `\\x{${codePoint.toString(16).padStart(4, "0")}}`;
    index += consumed - 1;
  }
  return output;
}

const LITERAL_DATA_SCHEMA_KEYWORDS = new Set(["enum", "const"]);

const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "$defs",
  "definitions",
]);

/** A copy of `schema` whose `pattern` values and `patternProperties` keys are RE2-portable. */
export function re2PortableSchema(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(re2PortableSchema);
  if (schema === null || typeof schema !== "object") return schema;
  const result: Record<string, Json> = {};
  for (const [key, value] of Object.entries(schema as Record<string, Json>)) {
    if (LITERAL_DATA_SCHEMA_KEYWORDS.has(key)) {
      result[key] = structuredClone(value);
    } else if (key === "pattern" && typeof value === "string") {
      const portable = re2PortablePattern(value);
      if (portable !== null) result[key] = portable;
    } else if (key === "patternProperties" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const properties: Record<string, Json> = {};
      for (const [pattern, subschema] of Object.entries(value as Record<string, Json>)) {
        const portable = re2PortablePattern(pattern);
        if (portable !== null) properties[portable] = re2PortableSchema(subschema);
      }
      result[key] = properties;
    } else if (SCHEMA_MAP_KEYWORDS.has(key) && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const entries: Record<string, Json> = {};
      for (const [entryKey, subschema] of Object.entries(value as Record<string, Json>)) {
        entries[entryKey] = re2PortableSchema(subschema);
      }
      result[key] = entries;
    } else {
      result[key] = re2PortableSchema(value);
    }
  }
  return result;
}

const COMPACT_DROPPED_SCHEMA_KEYWORDS = new Set([
  "description",
  "title",
  "$schema",
  "$id",
  "examples",
  "default",
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "uniqueItems",
  "allOf",
  "if",
  "then",
  "else",
  "not",
]);

const DEFAULT_COMPACT_DESCRIPTION_MAX_LENGTH = 120;

/**
 * Compact a tool's top-level MCP description for clients with a tight total
 * tool-declaration budget (e.g., Antigravity CLI, which counts full
 * `functionDeclarations` including descriptions and silently drops large tools
 * like `paperclip_finish` / `paperclip_block` when the server overflows).
 */
export function compactToolDescription(
  description: string | undefined,
  maxLength = DEFAULT_COMPACT_DESCRIPTION_MAX_LENGTH,
): string | undefined {
  if (description === undefined) return undefined;
  const normalized = description.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxLength) return normalized;
  const sentenceEnd = normalized.indexOf(". ");
  const firstSentence = sentenceEnd > 0 ? normalized.slice(0, sentenceEnd + 1) : normalized;
  if (firstSentence.length <= maxLength) {
    return firstSentence;
  }
  const withoutParentheticals = firstSentence.replace(/\s*\([^)]*\)/g, "").replace(/\s+([.,;:])/g, "$1").trim();
  if (withoutParentheticals.length > 0 && withoutParentheticals.length <= maxLength) {
    return withoutParentheticals;
  }
  if (maxLength <= 3) return normalized.slice(0, Math.max(0, maxLength));
  const slice = normalized.slice(0, maxLength - 3);
  const lastSpace = slice.lastIndexOf(" ");
  const trimmed = (lastSpace > Math.floor(maxLength / 2) ? slice.slice(0, lastSpace) : slice).trimEnd();
  return `${trimmed}...`;
}

const DEFAULT_ARRAY_ITEM_SCHEMA: Record<string, Json> = { type: "object" };
const MAX_COMPACT_ENUM_VALUES = 64;
const MAX_REF_DEPTH = 8;
const MAX_REF_EXPANSIONS = 128;
const MAX_SINGLE_REF_EXPANSION_NODES = 256;
const MAX_REF_EXPANSION_NODES = 2_048;

interface CompactSchemaContext {
  root: Json;
  refExpansions: number;
  refExpandedNodes: number;
  activeRefNodes: number;
  expandingRef: boolean;
  normalizedRefCache: Map<string, { schema: Record<string, Json>; nodeCount: number }>;
}

function isRefBudgetExceeded(ctx: CompactSchemaContext): boolean {
  return (
    ctx.refExpandedNodes > MAX_REF_EXPANSION_NODES ||
    ctx.activeRefNodes > MAX_SINGLE_REF_EXPANSION_NODES
  );
}

function consumeRefNodes(ctx: CompactSchemaContext, count: number): boolean {
  ctx.refExpandedNodes += count;
  ctx.activeRefNodes += count;
  return isRefBudgetExceeded(ctx);
}

function isPlainSchemaObject(value: Json): value is Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isArraySchemaType(type: Json): boolean {
  return type === "array" || (Array.isArray(type) && type.includes("array"));
}

function inferJsonSchemaType(value: Json): string | null {
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return "array";
  if (value !== null && typeof value === "object") return "object";
  return null;
}

function nonNullSchemaTypes(type: Json): string[] {
  if (typeof type === "string") return type === "null" ? [] : [type];
  if (Array.isArray(type)) {
    return type.filter((entry): entry is string => typeof entry === "string" && entry !== "null");
  }
  return [];
}

function resolveLocalRef(ref: string, root: Json): Record<string, Json> | null {
  if (!ref.startsWith("#/") || !isPlainSchemaObject(root)) return null;
  let current: Json = root;
  for (const segment of ref.slice(2).split("/")) {
    if (!isPlainSchemaObject(current)) return null;
    const decoded = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!Object.prototype.hasOwnProperty.call(current, decoded)) return null;
    current = current[decoded];
  }
  return isPlainSchemaObject(current) ? current : null;
}

function extractStringEnumValues(schema: Json): string[] | null {
  if (!isPlainSchemaObject(schema)) return null;
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every((value): value is string => typeof value === "string")) {
    return schema.enum;
  }
  if (typeof schema.const === "string") {
    return [schema.const];
  }
  return null;
}

function resolveSimpleItemType(schema: Json): string | null {
  if (!isPlainSchemaObject(schema)) return null;
  const types = nonNullSchemaTypes(schema.type);
  if (types.length === 1) return types[0]!;
  if (extractStringEnumValues(schema)) return "string";
  if ("const" in schema) return inferJsonSchemaType(schema.const);
  if (isPlainSchemaObject(schema.properties)) return "object";
  return null;
}

function normalizeArrayItemsFromBranches(
  branches: Json[],
  ctx: CompactSchemaContext,
  seenRefs: ReadonlySet<string>,
): Record<string, Json> {
  const nonNullBranches = branches.filter(
    (branch) => !(isPlainSchemaObject(branch) && branch.type === "null"),
  );
  if (nonNullBranches.length === 0) return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
  const seenBranchRefs = new Set<string>();
  const uniqueBranches = nonNullBranches.filter((branch) => {
    if (isPlainSchemaObject(branch) && typeof branch.$ref === "string") {
      if (seenBranchRefs.has(branch.$ref)) return false;
      seenBranchRefs.add(branch.$ref);
    }
    return true;
  });
  if (uniqueBranches.length === 1) {
    return normalizeArrayItems(uniqueBranches[0], ctx, seenRefs);
  }
  const resolvedBranches = uniqueBranches.map((branch) =>
    isPlainSchemaObject(branch) && typeof branch.$ref === "string"
      ? normalizeArrayItems(branch, ctx, seenRefs)
      : branch,
  );
  const enumParts = resolvedBranches.map(extractStringEnumValues);
  if (enumParts.every((part): part is string[] => part !== null)) {
    const merged = Array.from(new Set(enumParts.flat()));
    return { enum: merged };
  }
  const resolvedTypes = resolvedBranches.map(resolveSimpleItemType);
  const firstType = resolvedTypes[0];
  if (firstType && resolvedTypes.every((entry) => entry === firstType)) {
    return firstType === "array"
      ? { type: "array", items: { ...DEFAULT_ARRAY_ITEM_SCHEMA } }
      : { type: firstType };
  }
  const firstResolvableIndex = resolvedTypes.findIndex((entry) => entry !== null);
  if (firstResolvableIndex >= 0) {
    return normalizeArrayItems(resolvedBranches[firstResolvableIndex], ctx, seenRefs);
  }
  return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
}

function normalizeArrayItems(
  value: Json,
  ctx: CompactSchemaContext,
  seenRefs: ReadonlySet<string>,
): Record<string, Json> {
  if (Array.isArray(value)) {
    return normalizeArrayItemsFromBranches(value, ctx, seenRefs);
  }
  if (!isPlainSchemaObject(value) || Object.keys(value).length === 0) {
    return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
  }
  if (typeof value.$ref === "string" && value.$ref.length > 0) {
    if (
      seenRefs.has(value.$ref) ||
      seenRefs.size >= MAX_REF_DEPTH ||
      ctx.refExpansions >= MAX_REF_EXPANSIONS ||
      ctx.refExpandedNodes >= MAX_REF_EXPANSION_NODES ||
      (ctx.expandingRef && ctx.activeRefNodes >= MAX_SINGLE_REF_EXPANSION_NODES)
    ) {
      return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
    }
    const cached = seenRefs.size === 0 ? ctx.normalizedRefCache.get(value.$ref) : undefined;
    if (cached) {
      if (ctx.refExpandedNodes + cached.nodeCount > MAX_REF_EXPANSION_NODES) {
        return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
      }
      ctx.refExpansions += 1;
      ctx.refExpandedNodes += cached.nodeCount;
      return structuredClone(cached.schema);
    }
    const target = resolveLocalRef(value.$ref, ctx.root);
    if (!target) {
      return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
    }
    ctx.refExpansions += 1;
    const nextSeen = new Set(seenRefs);
    nextSeen.add(value.$ref);
    const prevExpanding = ctx.expandingRef;
    const nodesBefore = ctx.refExpandedNodes;
    if (!prevExpanding) {
      ctx.activeRefNodes = 0;
    }
    ctx.expandingRef = true;
    const compactedTarget = compactSchemaNode(target, ctx, nextSeen);
    const normalized = isRefBudgetExceeded(ctx)
      ? { ...DEFAULT_ARRAY_ITEM_SCHEMA }
      : normalizeArrayItems(compactedTarget, ctx, nextSeen);
    const exceeded = isRefBudgetExceeded(ctx);
    ctx.expandingRef = prevExpanding;
    if (!prevExpanding) {
      ctx.activeRefNodes = 0;
    }
    if (exceeded) {
      return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
    }
    if (seenRefs.size === 0) {
      ctx.normalizedRefCache.set(value.$ref, {
        schema: structuredClone(normalized),
        nodeCount: Math.max(1, ctx.refExpandedNodes - nodesBefore),
      });
    }
    return normalized;
  }
  if (typeof value.type === "string" && value.type !== "null") {
    return value;
  }
  if (Array.isArray(value.enum) && value.enum.length > 0) {
    return value;
  }
  if (isPlainSchemaObject(value.properties)) {
    return { ...value, type: "object" };
  }
  if (Array.isArray(value.type)) {
    const types = nonNullSchemaTypes(value.type);
    if (types.length >= 1) {
      const normalized: Record<string, Json> = { ...value, type: types[0]! };
      if (types[0] === "array") {
        normalized.items = normalizeArrayItems(normalized.items, ctx, seenRefs);
      }
      return normalized;
    }
    return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
  }
  if ("const" in value) {
    const inferredType = inferJsonSchemaType(value.const);
    if (!inferredType) return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
    const normalized: Record<string, Json> = { ...value, type: inferredType };
    if (inferredType === "array") {
      normalized.items = normalizeArrayItems(normalized.items, ctx, seenRefs);
    }
    return normalized;
  }
  const unionBranches = Array.isArray(value.anyOf)
    ? value.anyOf
    : Array.isArray(value.oneOf)
      ? value.oneOf
      : null;
  if (unionBranches) {
    return normalizeArrayItemsFromBranches(unionBranches, ctx, seenRefs);
  }
  return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
}

function compactSchemaNode(
  schema: Json,
  ctx: CompactSchemaContext,
  seenRefs: ReadonlySet<string>,
): Json {
  if (ctx.expandingRef && consumeRefNodes(ctx, 1)) {
    return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
  }
  if (Array.isArray(schema)) {
    const out: Json[] = [];
    for (const entry of schema) {
      if (ctx.expandingRef && isRefBudgetExceeded(ctx)) break;
      out.push(compactSchemaNode(entry, ctx, seenRefs));
    }
    return out;
  }
  if (schema === null || typeof schema !== "object") return schema;
  const record = schema as Record<string, Json>;
  const isOversizedStringEnum =
    Array.isArray(record.enum) &&
    record.enum.length > MAX_COMPACT_ENUM_VALUES &&
    record.enum.every((value) => typeof value === "string" || value === null);
  const hasStringEnumOrConst =
    (!isOversizedStringEnum &&
      Array.isArray(record.enum) &&
      record.enum.length > 0 &&
      record.enum.every((value) => typeof value === "string")) ||
    typeof record.const === "string";
  const result: Record<string, Json> = {};
  const deferredDefs: Array<[string, Json]> = [];
  for (const [key, value] of Object.entries(record)) {
    if (ctx.expandingRef && isRefBudgetExceeded(ctx)) {
      return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
    }
    if (COMPACT_DROPPED_SCHEMA_KEYWORDS.has(key)) continue;
    if (key === "additionalProperties" && typeof value === "boolean") continue;
    if (key === "type" && value === "string" && hasStringEnumOrConst) continue;
    if (key === "enum" && isOversizedStringEnum) continue;
    if (key === "$defs" || key === "definitions") {
      deferredDefs.push([key, value]);
      continue;
    }
    if (LITERAL_DATA_SCHEMA_KEYWORDS.has(key)) {
      if (ctx.expandingRef && consumeRefNodes(ctx, Array.isArray(value) ? value.length : 1)) {
        return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
      }
      result[key] = structuredClone(value);
    } else if ((key === "patternProperties" || SCHEMA_MAP_KEYWORDS.has(key)) && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const entries: Record<string, Json> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, Json>)) {
        if (ctx.expandingRef && isRefBudgetExceeded(ctx)) {
          return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
        }
        entries[propName] = compactSchemaNode(propSchema, ctx, seenRefs);
      }
      result[key] = entries;
    } else {
      result[key] = compactSchemaNode(value, ctx, seenRefs);
    }
  }
  for (const [key, value] of deferredDefs) {
    if (ctx.expandingRef && isRefBudgetExceeded(ctx)) {
      return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const entries: Record<string, Json> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, Json>)) {
        if (ctx.expandingRef && isRefBudgetExceeded(ctx)) {
          return { ...DEFAULT_ARRAY_ITEM_SCHEMA };
        }
        const entrySeen = new Set(seenRefs);
        entrySeen.add(`#/${key}/${propName.replace(/~/g, "~0").replace(/\//g, "~1")}`);
        entries[propName] = compactSchemaNode(propSchema, ctx, entrySeen);
      }
      result[key] = entries;
    } else {
      result[key] = compactSchemaNode(value, ctx, seenRefs);
    }
  }
  if (isOversizedStringEnum && result.type === undefined) {
    result.type = (record.enum as Json[]).includes(null) ? ["string", "null"] : "string";
  }
  if (isArraySchemaType(result.type)) {
    result.items = normalizeArrayItems(result.items, ctx, seenRefs);
  }
  return result;
}

/**
 * Compact a JSON Schema for MCP clients with a tight total tool-declaration
 * byte budget (e.g., Antigravity CLI, which packs MCP tools smallest-first and
 * drops large tools like `paperclip_finish` when the server overflows).
 * Drops metadata/format/pattern/range keywords from schema nodes while
 * preserving all property names (including keys named `description` or
 * `title`), nullable types, literal `enum`/`const` values, and `required`
 * lists. Calls are still validated against the original full schema.
 */
export function compactToolInputSchema(schema: Json): Json {
  const ctx: CompactSchemaContext = {
    root: schema,
    refExpansions: 0,
    refExpandedNodes: 0,
    activeRefNodes: 0,
    expandingRef: false,
    normalizedRefCache: new Map(),
  };
  return compactSchemaNode(schema, ctx, new Set());
}

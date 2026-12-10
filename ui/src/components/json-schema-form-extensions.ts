/**
 * Pure helpers for the Paperclip extension keywords of `JsonSchemaForm`
 * (sections, conditional fields, deprecated fields, entity pickers, item
 * titles, suggestions, and the config summary). The keywords are documented on
 * `JsonSchema` in `@paperclipai/shared`; standard validators ignore them.
 */

/** Minimal schema shape these helpers read. */
export interface ExtensionSchemaNode {
  type?: string | string[];
  properties?: Record<string, ExtensionSchemaNode>;
  items?: ExtensionSchemaNode;
  [key: string]: unknown;
}

export type RefKind = "agent" | "project" | "goal" | "connection";

/** `x-paperclip-widget` values and the reference kind each one edits. */
export const WIDGET_REF_KINDS: Record<string, RefKind> = {
  "agent-picker": "agent",
  "project-picker": "project",
  "goal-picker": "goal",
  "connection-picker": "connection",
};

/** The reference kind of a field: an `x-paperclip-widget` picker or `format: "agent-ref"`. */
export function refKindOf(schema: ExtensionSchemaNode): RefKind | null {
  const widget = schema["x-paperclip-widget"];
  if (typeof widget === "string" && WIDGET_REF_KINDS[widget]) return WIDGET_REF_KINDS[widget]!;
  if (schema.format === "agent-ref") return "agent";
  return null;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Read a value by path. A path starting with "/" is read from the root config
 * ("/project/number"); any other path from the current object ("kind",
 * "project.number").
 */
export function readPath(
  path: string,
  scope: Record<string, unknown> | undefined,
  root: Record<string, unknown> | undefined,
): unknown {
  const fromRoot = path.startsWith("/");
  const parts = (fromRoot ? path.slice(1) : path).split(/[/.]/).filter(Boolean);
  let current: unknown = fromRoot ? root : scope;
  for (const part of parts) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function isEmptyValue(value: unknown): boolean {
  return value === undefined
    || value === null
    || (typeof value === "string" && value.trim() === "")
    || (Array.isArray(value) && value.length === 0)
    || (typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 0);
}

// ---------------------------------------------------------------------------
// Conditional fields
// ---------------------------------------------------------------------------

export interface ShowWhenCondition {
  /** Path of the field the condition reads (see `readPath`). */
  field: string;
  equals?: unknown;
  notEquals?: unknown;
  in?: unknown[];
  notEmpty?: boolean;
  empty?: boolean;
}

/** True when every condition holds. Missing values compare against the field's default only through the caller. */
export function conditionHolds(
  condition: ShowWhenCondition | ShowWhenCondition[] | undefined,
  scope: Record<string, unknown> | undefined,
  root: Record<string, unknown> | undefined,
): boolean {
  if (!condition) return true;
  const list = Array.isArray(condition) ? condition : [condition];
  return list.every((c) => {
    if (!c || typeof c.field !== "string") return true;
    const value = readPath(c.field, scope, root);
    if ("equals" in c && value !== c.equals) return false;
    if ("notEquals" in c && value === c.notEquals) return false;
    if (Array.isArray(c.in) && !c.in.includes(value)) return false;
    if (c.notEmpty === true && isEmptyValue(value)) return false;
    if (c.empty === true && !isEmptyValue(value)) return false;
    return true;
  });
}

/**
 * Fill in the defaults the conditions read, so `authMode` absent from a saved
 * config still counts as its default ("token").
 */
export function withDefaults(schema: ExtensionSchemaNode, values: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(values ?? {}) };
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    if (out[key] === undefined && prop.default !== undefined) out[key] = prop.default;
    if (prop.properties && out[key] && typeof out[key] === "object" && !Array.isArray(out[key])) {
      out[key] = withDefaults(prop, out[key] as Record<string, unknown>);
    }
  }
  return out;
}

/** A deprecated field is never shown; its value is kept as saved. */
export function isDeprecated(schema: ExtensionSchemaNode): boolean {
  const flag = schema["x-paperclip-deprecated"];
  return flag === true || (typeof flag === "object" && flag !== null);
}

/** Whether a field renders (and validates) given its object and the root config. */
export function isFieldShown(
  schema: ExtensionSchemaNode,
  scope: Record<string, unknown> | undefined,
  root: Record<string, unknown> | undefined,
): boolean {
  if (isDeprecated(schema) || schema["x-paperclip-hidden"] === true) return false;
  return conditionHolds(schema["x-paperclip-show-when"] as ShowWhenCondition | ShowWhenCondition[] | undefined, scope, root);
}

/**
 * Copy each deprecated field with `x-paperclip-deprecated: { replacedBy }`
 * into its replacement when the replacement is empty. The deprecated value is
 * kept, never deleted, so a plugin still reading it behaves the same.
 */
export function migrateDeprecatedValues<T extends Record<string, unknown>>(schema: ExtensionSchemaNode, values: T): T {
  let out: Record<string, unknown> = values;
  const set = (key: string, value: unknown) => {
    if (out === values) out = { ...values };
    out[key] = value;
  };
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    const flag = prop["x-paperclip-deprecated"];
    const replacedBy = typeof flag === "object" && flag !== null ? (flag as { replacedBy?: unknown }).replacedBy : undefined;
    if (typeof replacedBy === "string" && !isEmptyValue(out[key]) && isEmptyValue(out[replacedBy])) {
      set(replacedBy, out[key]);
    }
    const nested = out[key];
    if (prop.properties && nested && typeof nested === "object" && !Array.isArray(nested)) {
      const migrated = migrateDeprecatedValues(prop, nested as Record<string, unknown>);
      if (migrated !== nested) set(key, migrated);
    }
  }
  return out as T;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

export interface SchemaSection {
  id: string;
  title: string;
  description?: string;
  /** Start closed behind a disclosure (opened automatically by a validation error inside). */
  collapsed?: boolean;
}

export function sectionsOf(schema: ExtensionSchemaNode): SchemaSection[] {
  const raw = schema["x-paperclip-sections"];
  if (!Array.isArray(raw)) return [];
  return raw.filter((s): s is SchemaSection =>
    Boolean(s) && typeof (s as SchemaSection).id === "string" && typeof (s as SchemaSection).title === "string");
}

// ---------------------------------------------------------------------------
// Templates (item titles and the summary)
// ---------------------------------------------------------------------------

/** Resolves an entity ID to its display name, or null while unknown. */
export type RefNameResolver = (kind: RefKind, id: string) => string | null;

const PLACEHOLDER = /\{([^{}]+)\}/g;

function applyFilter(value: unknown, filter: string, resolveName: RefNameResolver): unknown {
  const [name, ...rest] = filter.split(":");
  const arg = rest.join(":");
  switch (name) {
    case "count":
      return Array.isArray(value) && value.length > 0 ? String(value.length) : undefined;
    case "join":
      return Array.isArray(value) && value.length > 0 ? value.map(String).join(arg || ", ") : undefined;
    case "or":
      return isEmptyValue(value) ? arg : value;
    case "agent":
    case "project":
    case "goal":
    case "connection":
      if (typeof value !== "string" || !value.trim()) return undefined;
      return resolveName(name, value) ?? value;
    default:
      return value;
  }
}

/**
 * Fill `{path|filter|filter}` placeholders. Filters: count, join[:sep],
 * or:<fallback>, agent, project, goal, connection (ID to name). Returns null
 * when a placeholder resolves to nothing, so the caller can drop the segment.
 */
export function renderTemplate(
  template: string,
  scope: Record<string, unknown> | undefined,
  root: Record<string, unknown> | undefined,
  resolveName: RefNameResolver,
): string | null {
  let missing = false;
  const text = template.replace(PLACEHOLDER, (_, expr: string) => {
    const [path, ...filters] = expr.split("|").map((p) => p.trim());
    let value: unknown = readPath(path ?? "", scope, root);
    for (const filter of filters) value = applyFilter(value, filter, resolveName);
    if (isEmptyValue(value)) {
      missing = true;
      return "";
    }
    return Array.isArray(value) ? value.map(String).join(", ") : String(value);
  });
  return missing ? null : text;
}

/** The reference kinds a template's filters need names for. */
export function refKindsInTemplate(template: string): RefKind[] {
  const kinds = new Set<RefKind>();
  for (const match of template.matchAll(PLACEHOLDER)) {
    for (const filter of match[1]!.split("|").slice(1)) {
      const name = filter.trim().split(":")[0];
      if (name === "agent" || name === "project" || name === "goal" || name === "connection") kinds.add(name);
    }
  }
  return [...kinds];
}

export interface SummarySegment {
  text: string;
  when?: ShowWhenCondition | ShowWhenCondition[];
}

export function summarySegmentsOf(schema: ExtensionSchemaNode): SummarySegment[] {
  const raw = schema["x-paperclip-summary"];
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s) => (typeof s === "string" ? { text: s } : s))
    .filter((s): s is SummarySegment => Boolean(s) && typeof (s as SummarySegment).text === "string");
}

export function renderSummary(
  schema: ExtensionSchemaNode,
  values: Record<string, unknown>,
  resolveName: RefNameResolver,
): string[] {
  const root = withDefaults(schema, values);
  return summarySegmentsOf(schema)
    .filter((segment) => conditionHolds(segment.when, root, root))
    .map((segment) => renderTemplate(segment.text, root, root, resolveName))
    .filter((text): text is string => Boolean(text));
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

export interface SuggestionSource {
  values?: unknown[];
  /** Paths (see `readPath`) of fields whose value (a string or a list) adds suggestions. */
  fromFields?: string[];
}

export interface SuggestionSpec extends SuggestionSource {
  /** Sibling field whose value picks one of `cases`, e.g. a rule's `kind`. */
  byField?: string;
  cases?: Record<string, SuggestionSource>;
}

/** Suggestions for a string field: fixed values plus values of other fields, deduplicated. */
export function resolveSuggestions(
  schema: ExtensionSchemaNode,
  scope: Record<string, unknown> | undefined,
  root: Record<string, unknown> | undefined,
): string[] {
  const spec = schema["x-paperclip-suggestions"] as SuggestionSpec | unknown[] | undefined;
  if (!spec) return [];
  const sources: SuggestionSource[] = [];
  if (Array.isArray(spec)) {
    sources.push({ values: spec });
  } else {
    sources.push(spec);
    if (spec.byField && spec.cases) {
      const key = readPath(spec.byField, scope, root);
      const picked = typeof key === "string" ? spec.cases[key] : undefined;
      if (picked) sources.push(picked);
    }
  }
  const out: string[] = [];
  const add = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(add);
      return;
    }
    if ((typeof value === "string" || typeof value === "number") && String(value).trim()) {
      const text = String(value).trim();
      if (!out.includes(text)) out.push(text);
    }
  };
  for (const source of sources) {
    add(source.values);
    for (const path of source.fromFields ?? []) add(readPath(path, scope, root));
  }
  return out;
}

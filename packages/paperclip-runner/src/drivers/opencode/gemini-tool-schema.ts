type JsonSchema = Record<string, unknown>;

const SCHEMA_MAP_KEYWORDS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"] as const;
const SCHEMA_LIST_KEYWORDS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
const SCHEMA_KEYWORDS = ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems"] as const;

export function isGeminiModel(model: string): boolean {
  const [provider, ...rest] = model.split("/");
  return provider === "google" || provider === "google-vertex" || rest.join("/").toLowerCase().includes("gemini");
}

function isRecord(value: unknown): value is JsonSchema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonType(value: unknown): string | undefined {
  if (value === null) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return undefined;
}

export function geminiCompatibleToolInputSchema(schema: JsonSchema): JsonSchema {
  return rewrite(schema) as JsonSchema;
}

function rewrite(node: unknown): unknown {
  if (!isRecord(node)) return node;
  const result: JsonSchema = { ...node };
  if (typeof result.const === "string" && result.type === undefined) result.type = "string";
  if ("const" in result && typeof result.const !== "string") {
    const value = result.const;
    const type = jsonType(value);
    delete result.const;
    if (type !== undefined && result.type === undefined) result.type = type;
    const note = `Must be ${JSON.stringify(value)}.`;
    result.description = typeof result.description === "string" && result.description.length > 0
      ? `${result.description} ${note}` : note;
  }
  if (Array.isArray(result.type)) {
    const types = (result.type as unknown[]).filter(type => type !== "null");
    if (types.length === 1 && types.length < (result.type as unknown[]).length) {
      result.type = types[0];
      result.nullable = true;
      if (Array.isArray(result.enum)) result.enum = (result.enum as unknown[]).filter(value => value !== null);
    }
  }
  if (Array.isArray(result.enum) && result.type === undefined) {
    const values = result.enum as unknown[];
    const types = new Set(values.map(value => typeof value === "string" ? "string" : jsonType(value)));
    if (types.size === 1 && !types.has(undefined)) {
      result.type = [...types][0];
    } else if (values.every(value => typeof value === "string" || values.includes(String(value)))) {
      result.enum = values.filter(value => typeof value === "string");
      result.type = "string";
    }
  }
  for (const keyword of SCHEMA_MAP_KEYWORDS) {
    const map = result[keyword];
    if (isRecord(map)) result[keyword] = Object.fromEntries(Object.entries(map).map(([key, value]) => [key, rewrite(value)]));
  }
  for (const keyword of SCHEMA_LIST_KEYWORDS) {
    const list = result[keyword];
    if (Array.isArray(list)) result[keyword] = list.map(rewrite);
  }
  for (const keyword of SCHEMA_KEYWORDS) {
    const value = result[keyword];
    if (Array.isArray(value)) result[keyword] = value.map(rewrite);
    else if (isRecord(value)) result[keyword] = rewrite(value);
  }
  return result;
}

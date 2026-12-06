// Gemini (Google AI Studio and Vertex AI) accepts only string enum values in
// function declarations. OpenCode's Gemini schema sanitizer stringifies `enum`
// values, but a non-string `const` passes through it and reaches the provider as
// `enum: [<value>]`. Vertex then rejects the whole request, before any token, with
// `Invalid value at 'tools[0].function_declarations[N]...enum[0]' (TYPE_STRING)`.
// Paperclip's own tools declare such constants (for example
// `customAnswer.enabled: { const: true }` in request_human_input), so every
// Gemini run failed.
//
// The bridge advertises this rewritten copy to OpenCode and keeps validating
// calls against the original schema, so the constant is still enforced.

type JsonSchema = Record<string, unknown>;

const SCHEMA_MAP_KEYWORDS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"] as const;
const SCHEMA_LIST_KEYWORDS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
const SCHEMA_KEYWORDS = ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems"] as const;

/** Mirrors OpenCode's own test for applying its Gemini schema sanitizer. */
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

/** Returns a copy of `schema` in which no `const` holds a non-string value. */
export function geminiCompatibleToolInputSchema(schema: JsonSchema): JsonSchema {
  return rewrite(schema) as JsonSchema;
}

function rewrite(node: unknown): unknown {
  if (!isRecord(node)) return node;
  const result: JsonSchema = { ...node };
  // A string constant becomes a valid one-value string enum, but only with a type.
  if (typeof result.const === "string" && result.type === undefined) result.type = "string";
  if ("const" in result && typeof result.const !== "string") {
    const value = result.const;
    const type = jsonType(value);
    // Objects and arrays have no Gemini enum form either; leave their type alone.
    delete result.const;
    if (type !== undefined && result.type === undefined) result.type = type;
    const note = `Must be ${JSON.stringify(value)}.`;
    result.description = typeof result.description === "string" && result.description.length > 0
      ? `${result.description} ${note}` : note;
  }
  // `type: [T, "null"]` becomes `anyOf` in OpenCode's sanitizer, and Vertex
  // refuses `anyOf` beside other fields such as `enum` or `description`. Gemini
  // has `nullable` for exactly this case.
  if (Array.isArray(result.type)) {
    const types = (result.type as unknown[]).filter(type => type !== "null");
    if (types.length === 1 && types.length < (result.type as unknown[]).length) {
      result.type = types[0];
      result.nullable = true;
      if (Array.isArray(result.enum)) result.enum = (result.enum as unknown[]).filter(value => value !== null);
    }
  }
  // Vertex also refuses an enum without a `type` ("schema didn't specify the
  // schema type field"). Infer it when every value shares one JSON type; a mixed
  // enum keeps only its string values when each other value has a string twin
  // (for example `version: { enum: [1, "1"] }`), which the original still accepts.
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

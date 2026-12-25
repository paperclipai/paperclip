import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";

type JsonSchemaNode = {
  type?: unknown;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  required?: unknown;
  description?: unknown;
};

const MAX_LISTED_FIELDS = 12;
const MAX_EXAMPLE_LENGTH = 600;

function isRootRequiredError(error: ErrorObject) {
  return error.keyword === "required" && error.instancePath === "" && error.schemaPath === "#/required";
}

function placeholder(key: string, schema: JsonSchemaNode | undefined, depth: number): unknown {
  const type = Array.isArray(schema?.type) ? schema?.type.find(entry => entry !== "null") : schema?.type;
  if (type === "object") {
    const required = Array.isArray(schema?.required) ? schema.required.filter((entry): entry is string => typeof entry === "string") : [];
    if (depth >= 2 || required.length === 0) return {};
    return Object.fromEntries(required.map(child => [child, placeholder(child, schema?.properties?.[child], depth + 1)]));
  }
  if (type === "array") return [];
  if (type === "integer" || type === "number") return 0;
  if (type === "boolean") return false;
  return `<${key}>`;
}

function listFields(keys: string[]) {
  const shown = keys.slice(0, MAX_LISTED_FIELDS).join(", ");
  return keys.length > MAX_LISTED_FIELDS ? `${shown}, and ${keys.length - MAX_LISTED_FIELDS} more` : shown;
}

function schemaAtInstancePath(root: JsonSchemaNode | undefined, instancePath: string): JsonSchemaNode | undefined {
  let node = root;
  for (const segment of instancePath.split("/").filter(Boolean)) {
    if (!node) return undefined;
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    node = /^\d+$/.test(key) && node.items && typeof node.items === "object" ? node.items : node.properties?.[key];
  }
  return node;
}

/** Return schema-owned recovery guidance without changing validation or dispatch. */
export function toolInputError(validator: ValidateFunction | undefined, input?: unknown): string {
  const errors = validator?.errors ?? [];
  const schema = validator?.schema;
  const rootSchema = typeof schema === "object" && schema !== null ? schema as JsonSchemaNode : undefined;
  const properties = rootSchema?.properties;
  const missing = [...new Set(errors.filter(isRootRequiredError)
    .map(error => error.params.missingProperty)
    .filter((key): key is string => typeof key === "string"))];
  const otherErrors = missing.length ? errors.filter(error => !isRootRequiredError(error)) : errors;
  const detail = otherErrors.map(error => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`).join("; ");
  const guidance = new Set<string>();
  for (const error of errors) {
    if (error.keyword !== "required") continue;
    const key = error.params.missingProperty;
    const parent = schemaAtInstancePath(rootSchema, error.instancePath)?.properties;
    if (typeof key !== "string" || !parent || !Object.hasOwn(parent, key)) continue;
    const description = parent[key]?.description;
    if (typeof description === "string" && description.trim()) guidance.add(description.slice(0, 1000));
    if (guidance.size === 3) break;
  }
  // A value that broke a length, pattern or format constraint: the field's own description says the
  // rule in words (a client may not have been shown the pattern itself).
  for (const error of errors) {
    if (guidance.size === 3) break;
    if (error.keyword !== "minLength" && error.keyword !== "pattern" && error.keyword !== "format") continue;
    const node = schemaAtInstancePath(rootSchema, error.instancePath);
    const field = error.instancePath.split("/").filter(Boolean).at(-1);
    if (field && typeof node?.description === "string" && node.description.trim()) guidance.add(`${field}: ${node.description.slice(0, 1000)}`);
  }
  const parts: string[] = [];
  if (missing.length) {
    const received = typeof input === "object" && input !== null && !Array.isArray(input) ? Object.keys(input) : [];
    const example = JSON.stringify(Object.fromEntries(missing.map(key => [key, placeholder(key, properties?.[key], 0)])));
    parts.push(`missing required field${missing.length === 1 ? "" : "s"}: ${listFields(missing)}.`);
    parts.push(received.length ? `This call included only: ${listFields(received)}.` : "This call included no fields.");
    parts.push("Send every required field together in one call, alongside the fields you already sent.");
    if (example.length <= MAX_EXAMPLE_LENGTH) parts.push(`Missing fields example: ${example}`);
  }
  if (detail) parts.push(missing.length ? `Also: ${detail}` : detail);
  const body = parts.join(" ");
  return `Invalid tool input${body ? `: ${body}` : "."}${guidance.size ? ` ${[...guidance].join(" ")}` : ""}`;
}

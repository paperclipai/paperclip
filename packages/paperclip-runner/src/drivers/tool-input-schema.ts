import { createHash } from "node:crypto";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";

export type ToolInputSchemaDialect = "draft-07" | "2019-09" | "2020-12";

export type ToolInputSchemaAdmission =
  | {
    ok: true;
    dialect: ToolInputSchemaDialect;
    schema: Record<string, unknown>;
    validate: ValidateFunction;
    cacheKey?: string;
  }
  | { ok: false; reason: "oversized" | "unsupported_dialect" | "uncompilable" };

export const TOOL_INPUT_SCHEMA_MAX_BYTES = 512 * 1024;
export const TOOL_INPUT_SCHEMA_CACHE_MAX_ENTRIES = 512;
export const TOOL_INPUT_SCHEMA_CACHE_MAX_BYTES = 16 * 1024 * 1024;

export function toolInputSchemaBytes(schema: Readonly<Record<string, unknown>>): number {
  return Buffer.byteLength(JSON.stringify(schema), "utf8");
}

const CANONICAL_DIALECTS: Record<ToolInputSchemaDialect, string> = {
  "draft-07": "http://json-schema.org/draft-07/schema#",
  "2019-09": "https://json-schema.org/draft/2019-09/schema",
  "2020-12": "https://json-schema.org/draft/2020-12/schema",
};

const compilers: Partial<Record<ToolInputSchemaDialect, Ajv | Ajv2019 | Ajv2020>> = {};

type CompiledSchemaCacheEntry =
  | { ok: true; bytes: number; validate: ValidateFunction; frozenSchema: Record<string, unknown> }
  | { ok: false; bytes: number };

const compiledSchemas = new Map<string, CompiledSchemaCacheEntry>();
let compiledSchemaBytes = 0;

function compiler(dialect: ToolInputSchemaDialect) {
  const options = { allErrors: true, strict: false, addUsedSchema: false, validateFormats: false };
  return compilers[dialect] ??= dialect === "draft-07" ? new Ajv(options)
    : dialect === "2019-09" ? new Ajv2019(options) : new Ajv2020(options);
}

export function toolInputSchemaDialect(value: unknown): ToolInputSchemaDialect | null {
  if (value === undefined) return "2020-12";
  if (typeof value !== "string") return null;
  const match = /^https?:\/\/json-schema\.org\/(draft-07\/schema|draft\/2019-09\/schema|draft\/2020-12\/schema)#?$/.exec(value);
  if (!match) return null;
  return match[1] === "draft-07/schema" ? "draft-07" : match[1] === "draft/2019-09/schema" ? "2019-09" : "2020-12";
}

export function canonicalToolInputSchema(
  schema: Readonly<Record<string, unknown>>,
): { dialect: ToolInputSchemaDialect; schema: Record<string, unknown> } | null {
  const dialect = toolInputSchemaDialect(schema.$schema);
  if (dialect === null) return null;
  const normalized = structuredClone(schema) as Record<string, unknown>;
  if (normalized.$schema !== undefined) normalized.$schema = CANONICAL_DIALECTS[dialect];
  return { dialect, schema: normalized };
}

export function toolInputSchemaCacheStats(): { entries: number; bytes: number } {
  return { entries: compiledSchemas.size, bytes: compiledSchemaBytes };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
}

function forgetCompiledCacheEntry(key: string): void {
  const entry = compiledSchemas.get(key);
  if (!entry) return;
  compiledSchemas.delete(key);
  compiledSchemaBytes -= entry.bytes;
}

function getCompiledCacheEntry(key: string): CompiledSchemaCacheEntry | undefined {
  const entry = compiledSchemas.get(key);
  if (!entry) return undefined;
  compiledSchemas.delete(key);
  compiledSchemas.set(key, entry);
  return entry;
}

function rememberCompiledSchema(key: string, entry: CompiledSchemaCacheEntry): void {
  if (entry.bytes > TOOL_INPUT_SCHEMA_CACHE_MAX_BYTES) return;
  forgetCompiledCacheEntry(key);
  compiledSchemas.set(key, entry);
  compiledSchemaBytes += entry.bytes;
  for (const oldest of compiledSchemas.keys()) {
    if (compiledSchemas.size <= TOOL_INPUT_SCHEMA_CACHE_MAX_ENTRIES && compiledSchemaBytes <= TOOL_INPUT_SCHEMA_CACHE_MAX_BYTES) break;
    forgetCompiledCacheEntry(oldest);
  }
}

function isolatedValidator(compiled: ValidateFunction): ValidateFunction {
  const validate = ((data: unknown, dataCxt?: Parameters<ValidateFunction>[1]) => {
    try {
      const valid = compiled(data, dataCxt);
      validate.errors = compiled.errors ?? null;
      return valid;
    } finally {
      compiled.errors = null;
    }
  }) as ValidateFunction;
  validate.errors = null;
  validate.schema = compiled.schema;
  validate.schemaEnv = compiled.schemaEnv;
  validate.evaluated = compiled.evaluated;
  return validate;
}

const SINGLE_SUBSCHEMA_KEYWORDS = [
  "additionalProperties",
  "items",
  "additionalItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "unevaluatedItems",
  "unevaluatedProperties",
  "contentSchema",
] as const;

const ARRAY_SUBSCHEMA_KEYWORDS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;

const MAP_SUBSCHEMA_KEYWORDS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
] as const;

function inspectLazyCompilability(node: unknown, seen = new Set<unknown>()): "lazy" | "eager" | "invalid" {
  if (!node || typeof node !== "object" || Array.isArray(node)) return "lazy";
  if (seen.has(node)) return "eager";
  seen.add(node);
  const obj = node as Record<string, unknown>;
  if ("$ref" in obj || "$dynamicRef" in obj || "$recursiveRef" in obj || "$async" in obj || "$id" in obj) {
    return "eager";
  }
  if (typeof obj.pattern === "string") {
    try {
      new RegExp(obj.pattern, "u");
    } catch {
      return "invalid";
    }
  }
  if (obj.patternProperties && typeof obj.patternProperties === "object" && !Array.isArray(obj.patternProperties)) {
    for (const pattern of Object.keys(obj.patternProperties as Record<string, unknown>)) {
      try {
        new RegExp(pattern, "u");
      } catch {
        return "invalid";
      }
    }
  }
  let mode: "lazy" | "eager" = "lazy";
  const visit = (child: unknown): boolean => {
    const sub = inspectLazyCompilability(child, seen);
    if (sub === "invalid") return false;
    if (sub === "eager") mode = "eager";
    return true;
  };
  for (const key of SINGLE_SUBSCHEMA_KEYWORDS) {
    if (key in obj) {
      const value = obj[key];
      if (key === "items" && Array.isArray(value)) {
        for (const item of value) if (!visit(item)) return "invalid";
      } else if (!visit(value)) {
        return "invalid";
      }
    }
  }
  for (const key of ARRAY_SUBSCHEMA_KEYWORDS) {
    const value = obj[key];
    if (Array.isArray(value)) {
      for (const item of value) if (!visit(item)) return "invalid";
    }
  }
  for (const key of MAP_SUBSCHEMA_KEYWORDS) {
    const value = obj[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const subschema of Object.values(value as Record<string, unknown>)) {
        if (!visit(subschema)) return "invalid";
      }
    }
  }
  if (obj.dependencies && typeof obj.dependencies === "object" && !Array.isArray(obj.dependencies)) {
    for (const dep of Object.values(obj.dependencies as Record<string, unknown>)) {
      if (!Array.isArray(dep) && !visit(dep)) return "invalid";
    }
  }
  return mode;
}

function lazyValidator(
  dialect: ToolInputSchemaDialect,
  cacheKey: string,
  canonicalBytes: number,
  frozenSchema: Record<string, unknown>,
): ValidateFunction {
  let compiled: ValidateFunction | null = null;
  let compileFailed = false;
  const ensureCompiled = (): ValidateFunction | null => {
    if (compileFailed) return null;
    if (compiled !== null) return compiled;
    const cached = getCompiledCacheEntry(cacheKey);
    if (cached) {
      if (!cached.ok) {
        compileFailed = true;
        return null;
      }
      compiled = cached.validate;
      return compiled;
    }
    const ajv = compiler(dialect);
    const clone = structuredClone(frozenSchema) as Record<string, unknown>;
    try {
      compiled = ajv.compile(clone);
    } catch {
      compileFailed = true;
      rememberCompiledSchema(cacheKey, { ok: false, bytes: 0 });
      return null;
    } finally {
      forgetCompiledSchema(ajv, clone);
    }
    if (!("$async" in compiled && compiled.$async)) {
      rememberCompiledSchema(cacheKey, { ok: true, bytes: canonicalBytes, validate: compiled, frozenSchema });
    }
    return compiled;
  };
  const validate = ((data: unknown, dataCxt?: Parameters<ValidateFunction>[1]) => {
    const target = ensureCompiled();
    if (target === null) {
      validate.errors = [{ keyword: "schema", instancePath: "", schemaPath: "#", params: {}, message: "tool input schema failed to compile" }];
      return false;
    }
    try {
      const valid = target(data, dataCxt);
      validate.errors = target.errors ?? null;
      return valid;
    } finally {
      target.errors = null;
    }
  }) as ValidateFunction;
  validate.errors = null;
  validate.schema = frozenSchema;
  return validate;
}

export function admitToolInputSchema(
  schema: Readonly<Record<string, unknown>>,
  options?: { omitSchema?: boolean; lazyCompile?: boolean },
): ToolInputSchemaAdmission {
  const serialized = JSON.stringify(schema);
  if (
    serialized.length * 3 > TOOL_INPUT_SCHEMA_MAX_BYTES
    && Buffer.byteLength(serialized, "utf8") > TOOL_INPUT_SCHEMA_MAX_BYTES
  ) {
    return { ok: false, reason: "oversized" };
  }
  const dialect = toolInputSchemaDialect(schema.$schema);
  if (dialect === null) return { ok: false, reason: "unsupported_dialect" };
  const needsCanonicalSchemaUrl = schema.$schema !== undefined && schema.$schema !== CANONICAL_DIALECTS[dialect];
  const canonicalSource = needsCanonicalSchemaUrl
    ? { ...schema, $schema: CANONICAL_DIALECTS[dialect] }
    : schema;
  const canonicalSerialized = needsCanonicalSchemaUrl ? JSON.stringify(canonicalSource) : serialized;
  const cacheKey = `${dialect}\0${createHash("sha256").update(canonicalSerialized).digest("hex")}`;
  const cached = getCompiledCacheEntry(cacheKey);
  if (cached) {
    if (!cached.ok) return { ok: false, reason: "uncompilable" };
    return {
      ok: true,
      dialect,
      schema: options?.omitSchema ? cached.frozenSchema : structuredClone(canonicalSource) as Record<string, unknown>,
      validate: isolatedValidator(cached.validate),
      cacheKey,
    };
  }
  const canonicalBytes = Buffer.byteLength(canonicalSerialized, "utf8");
  const ajv = compiler(dialect);
  const hadId = canonicalSource.$id !== undefined;
  const compiled = structuredClone(canonicalSource) as Record<string, unknown>;
  const frozenSchema = hadId
    ? deepFreeze(structuredClone(canonicalSource) as Record<string, unknown>)
    : compiled;
  if (options?.lazyCompile) {
    const mode = inspectLazyCompilability(compiled);
    if (mode === "invalid") {
      rememberCompiledSchema(cacheKey, { ok: false, bytes: 0 });
      return { ok: false, reason: "uncompilable" };
    }
    if (mode === "lazy") {
      let validMeta = false;
      try {
        validMeta = Boolean(ajv.validateSchema(compiled));
      } catch {
        validMeta = false;
      }
      if (!validMeta) {
        rememberCompiledSchema(cacheKey, { ok: false, bytes: 0 });
        return { ok: false, reason: "uncompilable" };
      }
      deepFreeze(compiled);
      const returnedSchema = options.omitSchema
        ? frozenSchema
        : structuredClone(canonicalSource) as Record<string, unknown>;
      return {
        ok: true,
        dialect,
        schema: returnedSchema,
        validate: lazyValidator(dialect, cacheKey, canonicalBytes, frozenSchema),
        cacheKey,
      };
    }
  }
  let validate: ValidateFunction;
  try {
    validate = ajv.compile(compiled);
  } catch {
    rememberCompiledSchema(cacheKey, { ok: false, bytes: 0 });
    return { ok: false, reason: "uncompilable" };
  } finally {
    forgetCompiledSchema(ajv, compiled);
  }
  deepFreeze(compiled);
  const returnedSchema = options?.omitSchema
    ? frozenSchema
    : structuredClone(canonicalSource) as Record<string, unknown>;
  if (!("$async" in validate && validate.$async)) {
    rememberCompiledSchema(cacheKey, { ok: true, bytes: canonicalBytes, validate, frozenSchema });
    return { ok: true, dialect, schema: returnedSchema, validate: isolatedValidator(validate), cacheKey };
  }
  return { ok: true, dialect, schema: returnedSchema, validate };
}

function forgetCompiledSchema(ajv: Ajv | Ajv2019 | Ajv2020, compiled: Record<string, unknown>): void {
  delete compiled.$id;
  ajv.removeSchema(compiled);
}

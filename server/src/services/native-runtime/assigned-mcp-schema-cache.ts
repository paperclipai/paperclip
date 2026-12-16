import { admitToolInputSchema, canonicalToolInputSchema } from "../../vendor/paperclip-runner/index.js";

export const ASSIGNED_SCHEMA_LISTING_BUDGET_BYTES = 768 * 1024;
export const ASSIGNED_SCHEMA_ADMISSION_CACHE_ENTRIES = 1024;
export const ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES = 16 * 1024 * 1024;
export const ASSIGNED_RAW_SCHEMA_CACHE_ENTRIES = 2048;
export const ASSIGNED_RAW_SCHEMA_CACHE_BYTES = 8 * 1024 * 1024;

type AssignedSchemaOutcome =
  | { ok: true; schema?: Readonly<Record<string, unknown>>; bytes: number }
  | { ok: false; reason: string; bytes: number };
export type AssignedSchemaAdmission =
  | { ok: true; schema: Readonly<Record<string, unknown>> }
  | { ok: false; reason: string };
type FrozenRawSchemaEntry = { schema: Readonly<Record<string, unknown>>; bytes: number };

const assignedSchemaOutcomes = new Map<string, AssignedSchemaOutcome>();
let assignedSchemaCacheBytes = 0;
const frozenRawSchemas = new Map<string, FrozenRawSchemaEntry>();
let frozenRawSchemaBytes = 0;

export function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const nested = value[index];
      if (nested && typeof nested === "object" && !Object.isFrozen(nested)) {
        deepFreeze(nested);
      }
    }
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const nested = record[key];
    if (nested && typeof nested === "object" && !Object.isFrozen(nested)) {
      deepFreeze(nested);
    }
  }
  return value;
}

export function assignedSchemaAdmissionCacheSize(): number {
  return assignedSchemaOutcomes.size;
}

export function assignedSchemaCacheStats(): { entries: number; bytes: number } {
  return { entries: assignedSchemaOutcomes.size, bytes: assignedSchemaCacheBytes };
}

export function assignedRawSchemaCacheStats(): { entries: number; bytes: number } {
  return { entries: frozenRawSchemas.size, bytes: frozenRawSchemaBytes };
}

function storeAssignedSchemaOutcome(key: string, outcome: AssignedSchemaOutcome): void {
  const existing = assignedSchemaOutcomes.get(key);
  if (existing) {
    assignedSchemaCacheBytes -= existing.bytes;
    assignedSchemaOutcomes.delete(key);
  }
  assignedSchemaOutcomes.set(key, outcome);
  assignedSchemaCacheBytes += outcome.bytes;
  while (assignedSchemaOutcomes.size > ASSIGNED_SCHEMA_ADMISSION_CACHE_ENTRIES) {
    const oldestKey = assignedSchemaOutcomes.keys().next().value!;
    const oldest = assignedSchemaOutcomes.get(oldestKey);
    assignedSchemaOutcomes.delete(oldestKey);
    if (oldest) assignedSchemaCacheBytes -= oldest.bytes;
  }
  if (assignedSchemaCacheBytes > ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES) {
    for (const entry of assignedSchemaOutcomes.values()) {
      if (assignedSchemaCacheBytes <= ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES) break;
      if (entry.ok && entry.schema !== undefined) {
        entry.schema = undefined;
        assignedSchemaCacheBytes -= entry.bytes;
        entry.bytes = 0;
      }
    }
  }
}

function cloneFrozenSchemaTopLevel(schema: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return Object.freeze({ ...schema });
}

export function freezeRawAssignedSchemaSync(
  key: string,
  raw: Record<string, unknown>,
  bytes: number,
  serialized?: string,
): { schema: Readonly<Record<string, unknown>>; cacheHit: boolean } {
  const cached = frozenRawSchemas.get(key);
  if (cached) {
    frozenRawSchemas.delete(key);
    frozenRawSchemas.set(key, cached);
    return { schema: cloneFrozenSchemaTopLevel(cached.schema), cacheHit: true };
  }
  const cloned = serialized !== undefined
    ? (JSON.parse(serialized) as Record<string, unknown>)
    : structuredClone(raw);
  const frozen = deepFreeze(cloned);
  if (bytes <= ASSIGNED_RAW_SCHEMA_CACHE_BYTES) {
    frozenRawSchemas.set(key, { schema: frozen, bytes });
    frozenRawSchemaBytes += bytes;
    while (frozenRawSchemas.size > ASSIGNED_RAW_SCHEMA_CACHE_ENTRIES || frozenRawSchemaBytes > ASSIGNED_RAW_SCHEMA_CACHE_BYTES) {
      const oldestKey = frozenRawSchemas.keys().next().value!;
      const oldest = frozenRawSchemas.get(oldestKey);
      frozenRawSchemas.delete(oldestKey);
      if (oldest) frozenRawSchemaBytes -= oldest.bytes;
    }
    return { schema: cloneFrozenSchemaTopLevel(frozen), cacheHit: false };
  }
  return { schema: frozen, cacheHit: false };
}

export function freezeRawAssignedSchema(
  key: string,
  raw: Record<string, unknown>,
  bytes: number,
  serialized?: string,
): Readonly<Record<string, unknown>> {
  return freezeRawAssignedSchemaSync(key, raw, bytes, serialized).schema;
}

export function admitAssignedToolSchemaSync(
  key: string,
  schema: Record<string, unknown>,
  bytes: number,
): { admission: AssignedSchemaAdmission; cacheHit: boolean } {
  const cached = assignedSchemaOutcomes.get(key);
  if (!cached) {
    const admission = admitToolInputSchema(schema, { omitSchema: true });
    if (admission.ok) {
      const frozen = admission.schema
        ? (Object.isFrozen(admission.schema) ? admission.schema : deepFreeze(admission.schema))
        : deepFreeze(canonicalToolInputSchema(schema)!.schema);
      const retainSchema = bytes <= ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES;
      const outcome: AssignedSchemaOutcome = retainSchema ? { ok: true, schema: frozen, bytes } : { ok: true, bytes: 0 };
      storeAssignedSchemaOutcome(key, outcome);
      return { admission: { ok: true, schema: cloneFrozenSchemaTopLevel(frozen) }, cacheHit: false };
    }
    const outcome: AssignedSchemaOutcome = { ok: false, reason: admission.reason, bytes: 0 };
    storeAssignedSchemaOutcome(key, outcome);
    return { admission: outcome, cacheHit: false };
  }
  if (cached.ok) {
    if (cached.schema) {
      storeAssignedSchemaOutcome(key, cached);
      return { admission: { ok: true, schema: cloneFrozenSchemaTopLevel(cached.schema) }, cacheHit: true };
    }
    const frozen = deepFreeze(canonicalToolInputSchema(schema)!.schema);
    const retainSchema = bytes <= ASSIGNED_SCHEMA_ADMISSION_CACHE_BYTES;
    const updated: AssignedSchemaOutcome = retainSchema ? { ok: true, schema: frozen, bytes } : { ok: true, bytes: 0 };
    storeAssignedSchemaOutcome(key, updated);
    return { admission: { ok: true, schema: cloneFrozenSchemaTopLevel(frozen) }, cacheHit: false };
  }
  storeAssignedSchemaOutcome(key, cached);
  return { admission: cached, cacheHit: true };
}

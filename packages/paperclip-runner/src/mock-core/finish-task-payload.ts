import type { CapabilityJsonValue } from "./capability-control-plane-types.js";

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
const MAX_FINISH_TASK_SCHEMA_BLOCKS_INPUT = 64;
const MAX_FINISH_TASK_SCHEMA_BLOCKS_STORED = 32;
const MAX_DATA_JSON_CHARS = 65_536;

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
    if (input.schemaBlocks.length > MAX_FINISH_TASK_SCHEMA_BLOCKS_INPUT) {
      throw new FinishTaskInputError(
        `schemaBlocks may contain at most ${MAX_FINISH_TASK_SCHEMA_BLOCKS_INPUT} items.`,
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

function canonicalJson(value: unknown): string {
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

/** Deduplicate and retain the most recent schemaBlocks up to MAX_FINISH_TASK_SCHEMA_BLOCKS_STORED. */
export function mergeMockSchemaBlocks(
  existing: readonly CapabilitySchemaBlock[] | undefined,
  incoming: readonly CapabilitySchemaBlock[],
): CapabilitySchemaBlock[] {
  const combined = [...(existing ?? []), ...incoming];
  const dedupedReversed: CapabilitySchemaBlock[] = [];
  const seen = new Set<string>();
  for (let i = combined.length - 1; i >= 0; i -= 1) {
    const block = combined[i]!;
    const key = `${block.schema}@${block.version}:${canonicalJson(block.data)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedReversed.push(structuredClone(block));
    if (dedupedReversed.length >= MAX_FINISH_TASK_SCHEMA_BLOCKS_STORED) break;
  }
  return dedupedReversed.reverse();
}

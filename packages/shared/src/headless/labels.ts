import { z } from "zod";

export const KV_LABEL_KEY_REGEX = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const RESERVED_KV_LABEL_PREFIX = "paperclip.";
export const KV_LABEL_VALUE_MAX_BYTES = 256;

const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const utf8Encoder = new TextEncoder();

export function isReservedKvLabelKey(key: string): boolean {
  return key.startsWith(RESERVED_KV_LABEL_PREFIX);
}

export function isValidKvLabelKey(key: string): boolean {
  return KV_LABEL_KEY_REGEX.test(key);
}

export function isValidKvLabelValue(value: string): boolean {
  if (typeof value !== "string") return false;
  if (CONTROL_CHAR_REGEX.test(value)) return false;
  return utf8Encoder.encode(value).length <= KV_LABEL_VALUE_MAX_BYTES;
}

export function isValidNonEmptyKvLabelValue(value: string): boolean {
  return value.length > 0 && isValidKvLabelValue(value);
}

export const kvLabelKeySchema = z
  .string()
  .refine(isValidKvLabelKey, {
    message: "Label key must match ^[a-z0-9][a-z0-9_.-]{0,63}$",
  });

export const writableKvLabelKeySchema = kvLabelKeySchema.refine(
  (key) => !isReservedKvLabelKey(key),
  {
    message: "Label keys starting with 'paperclip.' are reserved",
  },
);

export const kvLabelValueSchema = z
  .string()
  .refine((val) => !CONTROL_CHAR_REGEX.test(val), {
    message: "Label value must not contain control characters",
  })
  .refine((val) => utf8Encoder.encode(val).length <= KV_LABEL_VALUE_MAX_BYTES, {
    message: `Label value must be at most ${KV_LABEL_VALUE_MAX_BYTES} UTF-8 bytes`,
  });

export const writableKvLabelsRecordSchema = z.record(
  writableKvLabelKeySchema,
  kvLabelValueSchema,
);

export const KvLabelMutationSchema = z
  .object({
    set: writableKvLabelsRecordSchema.optional(),
    unset: z.array(writableKvLabelKeySchema).optional(),
    if: z.record(kvLabelKeySchema, kvLabelValueSchema.nullable()).optional(),
  })
  .strict();

export type KvLabelMutation = z.infer<typeof KvLabelMutationSchema>;

export type LabelFilterExpr =
  | { kind: "exists"; key: string }
  | { kind: "equals"; key: string; value: string }
  | { kind: "in"; key: string; values: string[] };

export function parseLabelFilterExpr(expr: string): LabelFilterExpr {
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error("Label filter expression must not be empty");
  }

  const eqIdx = trimmed.indexOf("=");
  if (eqIdx === -1) {
    if (!isValidKvLabelKey(trimmed)) {
      throw new Error(
        `Invalid label key "${trimmed}": must match ${KV_LABEL_KEY_REGEX.source}`,
      );
    }
    return { kind: "exists", key: trimmed };
  }

  const key = trimmed.slice(0, eqIdx).trim();
  const rhs = trimmed.slice(eqIdx + 1).trim();

  if (!isValidKvLabelKey(key)) {
    throw new Error(
      `Invalid label key "${key}": must match ${KV_LABEL_KEY_REGEX.source}`,
    );
  }
  if (!rhs) {
    throw new Error(`Invalid label filter "${expr}": missing value after '='`);
  }

  if (rhs.includes("|")) {
    const rawParts = rhs.split("|").map((part) => part.trim());
    if (rawParts.some((part) => part.length === 0)) {
      throw new Error(
        `Invalid label filter "${expr}": empty option in '|' list`,
      );
    }
    const deduped: string[] = [];
    for (const part of rawParts) {
      if (!isValidNonEmptyKvLabelValue(part)) {
        throw new Error(`Invalid label value "${part}" in filter "${expr}"`);
      }
      if (!deduped.includes(part)) {
        deduped.push(part);
      }
    }
    if (deduped.length === 1) {
      return { kind: "equals", key, value: deduped[0]! };
    }
    return { kind: "in", key, values: deduped };
  }

  if (!isValidNonEmptyKvLabelValue(rhs)) {
    throw new Error(`Invalid label value "${rhs}" in filter "${expr}"`);
  }
  return { kind: "equals", key, value: rhs };
}

export function matchesLabelFilter(
  kvLabels: Record<string, string>,
  tagLabels: string[] | undefined,
  expr: string | LabelFilterExpr,
): boolean {
  const parsed = typeof expr === "string" ? parseLabelFilterExpr(expr) : expr;
  const current = kvLabels[parsed.key];
  switch (parsed.kind) {
    case "exists":
      return (
        Object.prototype.hasOwnProperty.call(kvLabels, parsed.key) ||
        Boolean(tagLabels?.includes(parsed.key))
      );
    case "equals":
      return current === parsed.value;
    case "in":
      return current !== undefined && parsed.values.includes(current);
  }
}

export type ApplyKvLabelMutationResult =
  | { ok: true; labels: Record<string, string> }
  | { ok: false; error: "label_conflict"; conflictingKeys: string[] };

export function applyKvLabelMutation(
  current: Record<string, string>,
  rawMutation: KvLabelMutation,
): ApplyKvLabelMutationResult {
  const mutation = KvLabelMutationSchema.parse(rawMutation);

  if (mutation.if) {
    const conflictingKeys: string[] = [];
    for (const [key, expected] of Object.entries(mutation.if)) {
      const actual = Object.prototype.hasOwnProperty.call(current, key)
        ? current[key]!
        : null;
      if (actual !== expected) {
        conflictingKeys.push(key);
      }
    }
    if (conflictingKeys.length > 0) {
      return { ok: false, error: "label_conflict", conflictingKeys };
    }
  }

  const next: Record<string, string> = { ...current };
  if (mutation.unset) {
    for (const key of mutation.unset) {
      delete next[key];
    }
  }
  if (mutation.set) {
    for (const [key, value] of Object.entries(mutation.set)) {
      next[key] = value;
    }
  }

  return { ok: true, labels: next };
}

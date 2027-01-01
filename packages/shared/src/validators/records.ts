import { documentLiveStampSchema, documentLiveTypedStampSchema } from "../document-live.js";
import { acceptedDocumentSuggestionsSchema } from "./document-annotation.js";
import { z } from "zod";
import {
  RECORD_COLUMN_KINDS,
  RECORD_DATABASE_ACCESS_MODES,
  RECORD_DATABASE_EXPORT_CONTENT_MODES,
  RECORD_DATABASE_EXPORT_FORMATS,
  RECORD_DATABASE_EXPORT_VIEW_SCOPES,
  RECORD_DATABASE_MAX_PATH_SEGMENTS,
  RECORD_DATABASE_RESERVED_ROOT_SEGMENTS,
  RECORD_FILES_ACCEPT_KINDS,
  RECORD_FILTER_OPERATORS,
  RECORD_ISSUE_LINK_RELATIONSHIPS,
  RECORD_NUMBER_FORMATS,
  RECORD_OPTION_TONES,
  RECORD_PERMISSION_ACTIONS,
  RECORD_PERMISSION_PRINCIPAL_TYPES,
  RECORD_RELATION_CARDINALITIES,
  RECORD_SORT_DIRECTIONS,
  RECORD_STATUS_GROUPS,
  RECORD_VIEW_CARD_LAYOUTS,
  RECORD_VIEW_CARD_PREVIEWS,
  RECORD_VIEW_CARD_SIZES,
  RECORD_VIEW_LAYOUTS,
  RECORD_VIEW_OPEN_MODES,
  type RecordAttachmentMetadata,
  type RecordAttachmentMetadataValue,
} from "../types/records.js";

export const RECORD_DATABASE_PATH_REGEX = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
export const RECORD_COLUMN_KEY_REGEX = /^[a-z][a-z0-9_]{0,63}$/;
export const RECORD_OPTION_KEY_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const RESERVED_ROOT_SEGMENT_SET = new Set<string>(RECORD_DATABASE_RESERVED_ROOT_SEGMENTS);

export interface NormalizedRecordDatabasePath {
  path: string;
  isSubtreePrefix: boolean;
  segments: string[];
}

export interface NormalizedRecordDatabasePrefix extends NormalizedRecordDatabasePath {
  /** Normalized prefix without trailing slash (e.g. `"aeo"` or `"aeo/content"`). */
  prefix: string;
}

/**
 * Normalizes and validates a Record Database slash-path (`competitors`, `aeo/competitors`).
 * - Lowercases and trims leading/trailing whitespace.
 * - Rejects trailing `/` unless `opts.allowSubtreePrefix` is `true`.
 * - Enforces `RECORD_DATABASE_PATH_REGEX`, max 4 segments, and disallows reserved root segment `item`.
 */
export function normalizeRecordDatabasePath(
  input: string,
  opts?: { allowSubtreePrefix?: boolean; maxSegments?: number },
): NormalizedRecordDatabasePath {
  const allowSubtreePrefix = opts?.allowSubtreePrefix ?? false;
  const maxSegments = opts?.maxSegments ?? RECORD_DATABASE_MAX_PATH_SEGMENTS;
  const trimmed = input.trim().toLowerCase();

  if (trimmed.length === 0) {
    throw new Error("Invalid record database path: path must not be empty");
  }

  const isSubtreePrefix = trimmed.endsWith("/");
  if (isSubtreePrefix && !allowSubtreePrefix) {
    throw new Error(
      `Invalid record database path "${input}": trailing '/' is only allowed for subtree prefix queries`,
    );
  }

  const candidate = isSubtreePrefix ? trimmed.slice(0, -1) : trimmed;
  if (!RECORD_DATABASE_PATH_REGEX.test(candidate)) {
    throw new Error(
      `Invalid record database path "${input}": segments must be lowercase alphanumeric with '-' or '_' separated by '/'`,
    );
  }

  const segments = candidate.split("/");
  if (segments.length > maxSegments) {
    throw new Error(
      `Invalid record database path "${input}": path may contain at most ${maxSegments} segments`,
    );
  }

  if (RESERVED_ROOT_SEGMENT_SET.has(segments[0]!)) {
    throw new Error(
      `Invalid record database path "${input}": root segment "${segments[0]}" is reserved`,
    );
  }

  return {
    path: candidate,
    isSubtreePrefix,
    segments,
  };
}

/**
 * Normalizes a folder or subtree query prefix (supporting trailing `/` subtree queries like `aeo/`).
 */
export function normalizeRecordDatabasePrefix(
  input: string,
  opts?: { maxSegments?: number },
): NormalizedRecordDatabasePrefix {
  const normalized = normalizeRecordDatabasePath(input, {
    allowSubtreePrefix: true,
    maxSegments: opts?.maxSegments ?? RECORD_DATABASE_MAX_PATH_SEGMENTS,
  });
  return {
    ...normalized,
    prefix: normalized.path,
  };
}

/**
 * Checks whether `databasePath` matches a query prefix:
 * - Trailing `/` (e.g. `"aeo/"`) matches strictly nested descendants (`"aeo/competitors"`).
 * - Exact/prefix without trailing `/` (e.g. `"aeo"`) matches either exact `"aeo"` or descendants `"aeo/*"`.
 */
export function matchesRecordDatabasePrefix(
  databasePath: string,
  prefixInput: string | NormalizedRecordDatabasePrefix,
): boolean {
  const normalizedDbPath = databasePath.trim().toLowerCase();
  const norm =
    typeof prefixInput === "string"
      ? normalizeRecordDatabasePrefix(prefixInput)
      : prefixInput;
  if (norm.isSubtreePrefix) {
    return normalizedDbPath.startsWith(`${norm.path}/`);
  }
  return (
    normalizedDbPath === norm.path ||
    normalizedDbPath.startsWith(`${norm.path}/`)
  );
}

/**
 * Converts a display header or path leaf into a valid `RECORD_COLUMN_KEY_REGEX` slug.
 */
export function slugifyRecordColumnKey(input: string): string {
  const base = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const prefixed = base.length === 0 ? "field" : /^[a-z]/.test(base) ? base : `col_${base}`;
  return prefixed.slice(0, 64).replace(/_+$/g, "") || "field";
}

function booleanQueryParam(defaultValue: boolean) {
  return z.preprocess(
    (value) => (value === "true" ? true : value === "false" ? false : value),
    z.boolean().default(defaultValue),
  );
}

function integerQueryParam(min: number, max: number, defaultValue: number) {
  return z.preprocess(
    (value) => {
      if (typeof value === "string" && value.trim().length > 0) {
        const parsed = Number(value);
        return Number.isNaN(parsed) ? value : parsed;
      }
      return value;
    },
    z.number().int().min(min).max(max).default(defaultValue),
  );
}

export const recordColumnKindSchema = z.enum(RECORD_COLUMN_KINDS);
export const recordStatusGroupSchema = z.enum(RECORD_STATUS_GROUPS);
export const recordOptionToneSchema = z.enum(RECORD_OPTION_TONES);
export const recordNumberFormatSchema = z.enum(RECORD_NUMBER_FORMATS);
export const recordFilesAcceptKindSchema = z.enum(RECORD_FILES_ACCEPT_KINDS);
export const recordRelationCardinalitySchema = z.enum(RECORD_RELATION_CARDINALITIES);
export const recordViewLayoutSchema = z.enum(RECORD_VIEW_LAYOUTS);
export const recordFilterOperatorSchema = z.enum(RECORD_FILTER_OPERATORS);
export const recordSortDirectionSchema = z.enum(RECORD_SORT_DIRECTIONS);
export const recordDatabaseAccessModeSchema = z.enum(RECORD_DATABASE_ACCESS_MODES);
export const recordPermissionPrincipalTypeSchema = z.enum(RECORD_PERMISSION_PRINCIPAL_TYPES);
export const recordPermissionActionSchema = z.enum(RECORD_PERMISSION_ACTIONS);
export const recordIssueLinkRelationshipSchema = z.enum(RECORD_ISSUE_LINK_RELATIONSHIPS);

export const recordDatabasePathSchema = z.string().transform((value, ctx) => {
  try {
    return normalizeRecordDatabasePath(value, { allowSubtreePrefix: false }).path;
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "Invalid record database path",
    });
    return z.NEVER;
  }
});

export const recordDatabaseFolderPrefixSchema = z.string().transform((value, ctx) => {
  try {
    return normalizeRecordDatabasePrefix(value, {
      maxSegments: RECORD_DATABASE_MAX_PATH_SEGMENTS - 1,
    }).path;
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "Invalid record database folder prefix",
    });
    return z.NEVER;
  }
});

export const recordDatabaseQueryPrefixSchema = z.string().transform((value, ctx) => {
  try {
    const normalized = normalizeRecordDatabasePrefix(value);
    return normalized.isSubtreePrefix ? `${normalized.path}/` : normalized.path;
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "Invalid record database prefix",
    });
    return z.NEVER;
  }
});

export const recordColumnKeySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    RECORD_COLUMN_KEY_REGEX,
    "Column key must start with a lowercase letter and contain only lowercase letters, digits, or underscores (max 64 chars)",
  );

export const recordOptionKeySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    RECORD_OPTION_KEY_REGEX,
    "Option key must start with a lowercase letter or digit and contain only lowercase letters, digits, hyphens, or underscores (max 64 chars)",
  );

export const recordKeySchema = z.string().trim().min(1).max(255);

export const recordSelectOptionInputSchema = z
  .object({
    id: z.string().trim().min(1).max(120).optional(),
    key: recordOptionKeySchema.optional(),
    label: z.string().trim().min(1).max(120),
    tone: recordOptionToneSchema.optional(),
    group: recordStatusGroupSchema.optional(),
  })
  .strict();

export const recordColumnConfigInputSchema = z
  .object({
    multiline: z.boolean().optional(),
    format: recordNumberFormatSchema.optional(),
    currencyCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, "currencyCode must be a 3-letter ISO currency code")
      .optional(),
    precision: z.number().int().min(0).max(8).optional(),
    options: z.array(recordSelectOptionInputSchema).max(200).optional(),
    defaultOptionId: z.string().trim().min(1).max(120).nullable().optional(),
    defaultOptionKey: recordOptionKeySchema.nullable().optional(),
    includeTime: z.boolean().optional(),
    multiple: z.boolean().optional(),
    accept: recordFilesAcceptKindSchema.optional(),
    cardinality: recordRelationCardinalitySchema.optional(),
  })
  .strict();

export const createRecordColumnSchema = z
  .object({
    key: recordColumnKeySchema.optional(),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(2000).nullable().optional(),
    kind: recordColumnKindSchema,
    config: recordColumnConfigInputSchema.optional(),
    required: z.boolean().optional(),
    position: z.number().int().min(0).optional(),
    relationTargetDatabase: z.string().trim().min(1).max(255).optional(),
    relationTargetDatabaseId: z.string().guid().optional(),
    reverseColumnName: z.string().trim().min(1).max(120).optional(),
    reverseColumnKey: recordColumnKeySchema.optional(),
    reverseCardinality: recordRelationCardinalitySchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === "relation") {
      if (!value.relationTargetDatabase && !value.relationTargetDatabaseId) {
        ctx.addIssue({
          code: "custom",
          path: ["relationTargetDatabase"],
          message: "Relation columns require relationTargetDatabase or relationTargetDatabaseId",
        });
      }
    } else if (
      value.relationTargetDatabase !== undefined ||
      value.relationTargetDatabaseId !== undefined ||
      value.reverseColumnName !== undefined ||
      value.reverseColumnKey !== undefined ||
      value.reverseCardinality !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["kind"],
        message: "Relation target and reverse column options are only valid when kind is 'relation'",
      });
    }
  });

export const updateRecordColumnSchema = z
  .object({
    key: recordColumnKeySchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    config: recordColumnConfigInputSchema.optional(),
    required: z.boolean().optional(),
    position: z.number().int().min(0).optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one column update field is required",
  });

export const listRecordDatabasesQuerySchema = z
  .object({
    prefix: recordDatabaseQueryPrefixSchema.optional(),
    search: z.string().trim().min(1).max(200).optional(),
    includeArchived: booleanQueryParam(false),
  })
  .strict();

export const getRecordDatabaseQuerySchema = z
  .object({
    includeArchivedColumns: booleanQueryParam(false),
  })
  .strict();

export const createRecordDatabaseSchema = z
  .object({
    path: recordDatabasePathSchema,
    name: z.string().trim().min(1).max(200),
    singularName: z.string().trim().min(1).max(120).nullable().optional(),
    description: z.string().trim().max(4000).nullable().optional(),
    icon: z.string().trim().min(1).max(80).nullable().optional(),
    instructions: z.string().trim().max(20_000).nullable().optional(),
    columns: z.array(createRecordColumnSchema).max(200).optional(),
    useTitleInNaturalKey: z.boolean().optional(),
    naturalKeyColumns: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
    naturalKeyColumnIds: z.array(z.string().guid()).max(16).optional(),
    accessMode: recordDatabaseAccessModeSchema.optional(),
    ownerTeamId: z.string().guid().nullable().optional(),
  })
  .strict();

export const updateRecordDatabaseSchema = z
  .object({
    path: recordDatabasePathSchema.optional(),
    name: z.string().trim().min(1).max(200).optional(),
    singularName: z.string().trim().min(1).max(120).nullable().optional(),
    description: z.string().trim().max(4000).nullable().optional(),
    icon: z.string().trim().min(1).max(80).nullable().optional(),
    instructions: z.string().trim().max(20_000).nullable().optional(),
    useTitleInNaturalKey: z.boolean().optional(),
    naturalKeyColumns: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
    naturalKeyColumnIds: z.array(z.string().guid()).max(16).optional(),
    accessMode: recordDatabaseAccessModeSchema.optional(),
    ownerTeamId: z.string().guid().nullable().optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one database update field is required",
  });

export const renameRecordDatabaseFolderSchema = z
  .object({
    fromPrefix: recordDatabaseFolderPrefixSchema,
    toPrefix: recordDatabaseFolderPrefixSchema,
  })
  .strict()
  .refine((value) => value.fromPrefix !== value.toPrefix, {
    message: "fromPrefix and toPrefix must be different",
    path: ["toPrefix"],
  });

export const recordFilterClauseSchema = z
  .object({
    field: z.string().trim().min(1).max(120),
    operator: recordFilterOperatorSchema,
    value: z.unknown().optional(),
  })
  .strict()
  .superRefine((clause, ctx) => {
    const unary = clause.operator === "is_empty" || clause.operator === "is_not_empty";
    if (!unary && clause.value === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: `Filter operator "${clause.operator}" requires a value`,
      });
    }
    if ((clause.operator === "in" || clause.operator === "not_in") && !Array.isArray(clause.value)) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: `Filter operator "${clause.operator}" requires an array value`,
      });
    }
  });

export const recordSortClauseSchema = z
  .object({
    field: z.string().trim().min(1).max(120),
    direction: recordSortDirectionSchema.default("asc"),
  })
  .strict();

export const recordViewSettingsSchema = z
  .object({
    showDatabaseTitle: z.boolean().optional(),
    wrapContent: z.boolean().optional(),
    colorColumns: z.boolean().optional(),
    openMode: z.enum(RECORD_VIEW_OPEN_MODES).optional(),
    cardPreview: z.enum(RECORD_VIEW_CARD_PREVIEWS).optional(),
    cardSize: z.enum(RECORD_VIEW_CARD_SIZES).optional(),
    cardLayout: z.enum(RECORD_VIEW_CARD_LAYOUTS).optional(),
    hideEmptyGroups: z.boolean().optional(),
  })
  .strict();

export const createRecordViewSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    layout: recordViewLayoutSchema.default("table"),
    groupByColumn: z.string().trim().min(1).max(120).nullable().optional(),
    groupByColumnId: z.string().guid().nullable().optional(),
    filters: z.array(recordFilterClauseSchema).max(50).optional(),
    sorts: z.array(recordSortClauseSchema).max(20).optional(),
    visibleColumnIds: z.array(z.string().guid()).max(200).nullable().optional(),
    settings: recordViewSettingsSchema.optional(),
    position: z.number().int().min(0).optional(),
    isDefault: z.boolean().optional(),
  })
  .strict();

export const updateRecordViewSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    layout: recordViewLayoutSchema.optional(),
    groupByColumn: z.string().trim().min(1).max(120).nullable().optional(),
    groupByColumnId: z.string().guid().nullable().optional(),
    filters: z.array(recordFilterClauseSchema).max(50).optional(),
    sorts: z.array(recordSortClauseSchema).max(20).optional(),
    visibleColumnIds: z.array(z.string().guid()).max(200).nullable().optional(),
    settings: recordViewSettingsSchema.optional(),
    position: z.number().int().min(0).optional(),
    isDefault: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one view update field is required",
  });

export const recordDatabasePermissionGrantSchema = z
  .object({
    principalType: recordPermissionPrincipalTypeSchema,
    principalId: z.string().trim().min(1).max(255),
    canRead: z.boolean().default(true),
    canCreate: z.boolean().default(true),
    canUpdate: z.boolean().default(true),
    canDelete: z.boolean().default(true),
    canManageSchema: z.boolean().default(false),
  })
  .strict();

export const putRecordDatabasePermissionsSchema = z
  .object({
    accessMode: recordDatabaseAccessModeSchema.optional(),
    permissions: z.array(recordDatabasePermissionGrantSchema).max(500),
  })
  .strict();

export const getRecordDatabaseFolderPermissionsQuerySchema = z
  .object({
    prefix: recordDatabaseFolderPrefixSchema,
  })
  .strict();

export const putRecordDatabaseFolderPermissionsSchema = z
  .object({
    prefix: recordDatabaseFolderPrefixSchema,
    accessMode: recordDatabaseAccessModeSchema.optional(),
    permissions: z.array(recordDatabasePermissionGrantSchema).max(500),
  })
  .strict();

export const recordExternalRefSchema = z
  .object({
    provider: z.string().trim().min(1).max(120),
    objectType: z.string().trim().min(1).max(120).nullable().optional(),
    externalId: z.string().trim().min(1).max(500),
    url: z
      .string()
      .trim()
      .max(2048)
      .refine(
        (val) => {
          try {
            const parsed = new URL(val);
            return parsed.protocol === "http:" || parsed.protocol === "https:";
          } catch {
            return false;
          }
        },
        { message: "External reference url must be a valid HTTP(S) URL" },
      )
      .nullable()
      .optional(),
    syncedAt: z.string().datetime().nullable().optional(),
  })
  .strict();

export const listCompanyRecordsQuerySchema = z
  .object({
    q: z.string().trim().max(500).optional(),
    search: z.string().trim().max(500).optional(),
    status: z.string().trim().max(120).optional(),
    includeBody: booleanQueryParam(false),
    includeArchived: booleanQueryParam(false),
    limit: integerQueryParam(1, 200, 50),
    cursor: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const queryCompanyRecordsSchema = z
  .object({
    search: z.string().trim().max(500).optional(),
    filters: z.array(recordFilterClauseSchema).max(50).default([]),
    sorts: z.array(recordSortClauseSchema).max(20).default([]),
    includeBody: z.boolean().default(false),
    includeArchived: z.boolean().default(false),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .strict();

export const createCompanyRecordSchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    properties: z.record(z.string(), z.unknown()).default({}),
    recordKey: recordKeySchema.nullable().optional(),
    body: z.string().max(500_000).nullable().optional(),
    externalRef: recordExternalRefSchema.nullable().optional(),
    position: z.number().int().optional(),
    issueIds: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  })
  .strict();

export const upsertCompanyRecordSchema = z
  .object({
    id: z.string().guid().optional(),
    recordKey: recordKeySchema.nullable().optional(),
    externalRef: recordExternalRefSchema.nullable().optional(),
    title: z.string().trim().min(1).max(500),
    properties: z.record(z.string(), z.unknown()).default({}),
    body: z.string().max(500_000).nullable().optional(),
    position: z.number().int().optional(),
    expectedGeneration: z.number().int().min(1).optional(),
    issueIds: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  })
  .strict();

export const updateCompanyRecordSchema = z
  .object({
    title: z.string().trim().min(1).max(500).optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
    recordKey: recordKeySchema.nullable().optional(),
    body: z.string().max(500_000).nullable().optional(),
    externalRef: recordExternalRefSchema.nullable().optional(),
    position: z.number().int().optional(),
    archived: z.boolean().optional(),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict()
  .refine(
    (value) =>
      Object.keys(value).some((key) => key !== "expectedGeneration"),
    {
      message: "At least one record update field is required",
    },
  );

export const putRecordDocumentBodySchema = z
  .object({
    body: z.string().max(500_000),
    changeSummary: z.string().trim().max(1000).nullable().optional(),
    expectedGeneration: z.number().int().min(1).optional(),
    baseRevisionId: z.string().guid().nullable().optional(),
    live: documentLiveStampSchema.optional(),
    includesLive: documentLiveTypedStampSchema.optional(),
    acceptedSuggestions: acceptedDocumentSuggestionsSchema.optional(),
  })
  .strict();

export const modifyRecordRelationsSchema = z
  .object({
    column: z.string().trim().min(1).max(120),
    targetRecords: z.array(z.string().trim().min(1).max(255)).min(1).max(200),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();

export const RECORD_ATTACHMENT_METADATA_MAX_KEYS = 32;
export const RECORD_ATTACHMENT_METADATA_MAX_KEY_LENGTH = 64;
export const RECORD_ATTACHMENT_METADATA_MAX_ROLE_LENGTH = 80;
export const RECORD_ATTACHMENT_METADATA_MAX_LABEL_LENGTH = 200;
export const RECORD_ATTACHMENT_METADATA_MAX_STRING_LENGTH = 2000;
export const RECORD_ATTACHMENT_METADATA_MAX_JSON_BYTES = 8192;

const FORBIDDEN_METADATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_STRING_METADATA_KEYS = new Set(["role", "label", "notes"]);

const recordAttachmentMetadataValueSchema = z.union([
  z.string().max(RECORD_ATTACHMENT_METADATA_MAX_STRING_LENGTH),
  z.number().refine((val) => Number.isFinite(val), {
    message: "Attachment metadata numbers must be finite",
  }),
  z.boolean(),
  z.null(),
]);

export const recordAttachmentMetadataSchema = z
  .record(z.string(), recordAttachmentMetadataValueSchema)
  .superRefine((obj, ctx) => {
    const entries = Object.entries(obj);
    if (entries.length > RECORD_ATTACHMENT_METADATA_MAX_KEYS) {
      ctx.addIssue({
        code: "custom",
        message: `Attachment metadata may contain at most ${RECORD_ATTACHMENT_METADATA_MAX_KEYS} keys`,
      });
    }
    const seenNormalizedKeys = new Set<string>();
    for (const [rawKey, rawVal] of entries) {
      const key = rawKey.trim();
      if (key.length === 0 || key.length > RECORD_ATTACHMENT_METADATA_MAX_KEY_LENGTH) {
        ctx.addIssue({
          code: "custom",
          path: [rawKey],
          message: `Attachment metadata keys must be between 1 and ${RECORD_ATTACHMENT_METADATA_MAX_KEY_LENGTH} characters`,
        });
        continue;
      }
      if (FORBIDDEN_METADATA_KEYS.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [rawKey],
          message: `Attachment metadata key "${key}" is reserved`,
        });
        continue;
      }
      if (seenNormalizedKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [rawKey],
          message: `Duplicate attachment metadata key "${key}"`,
        });
        continue;
      }
      seenNormalizedKeys.add(key);

      if (RESERVED_STRING_METADATA_KEYS.has(key) && rawVal !== null && typeof rawVal !== "string") {
        ctx.addIssue({
          code: "custom",
          path: [rawKey],
          message: `Attachment metadata "${key}" must be a string or null`,
        });
        continue;
      }

      if (typeof rawVal === "string") {
        const trimmed = rawVal.trim();
        if (key === "role" && trimmed.length > RECORD_ATTACHMENT_METADATA_MAX_ROLE_LENGTH) {
          ctx.addIssue({
            code: "custom",
            path: [rawKey],
            message: `Attachment metadata "role" must be at most ${RECORD_ATTACHMENT_METADATA_MAX_ROLE_LENGTH} characters`,
          });
        } else if (key === "label" && trimmed.length > RECORD_ATTACHMENT_METADATA_MAX_LABEL_LENGTH) {
          ctx.addIssue({
            code: "custom",
            path: [rawKey],
            message: `Attachment metadata "label" must be at most ${RECORD_ATTACHMENT_METADATA_MAX_LABEL_LENGTH} characters`,
          });
        }
      }
    }
    const byteSize = new TextEncoder().encode(JSON.stringify(obj)).byteLength;
    if (byteSize > RECORD_ATTACHMENT_METADATA_MAX_JSON_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `Attachment metadata JSON must be at most ${RECORD_ATTACHMENT_METADATA_MAX_JSON_BYTES} bytes`,
      });
    }
  });

/**
 * Strips `null`, `undefined`, and empty/whitespace-only strings from attachment metadata
 * and trims string keys/values into a clean plain object suitable for storage and hydration.
 */
export function normalizeRecordAttachmentMetadata(
  input: unknown,
): RecordAttachmentMetadata {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }
  const out: Record<string, RecordAttachmentMetadataValue> = {};
  for (const [rawKey, rawVal] of Object.entries(input as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key || key.length > RECORD_ATTACHMENT_METADATA_MAX_KEY_LENGTH || FORBIDDEN_METADATA_KEYS.has(key)) {
      continue;
    }
    if (rawVal === null || rawVal === undefined) continue;
    if (typeof rawVal === "string") {
      const trimmed = rawVal.trim();
      if (trimmed.length === 0) continue;
      out[key] = trimmed;
    } else if (RESERVED_STRING_METADATA_KEYS.has(key)) {
      continue;
    } else if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
      out[key] = rawVal;
    } else if (typeof rawVal === "boolean") {
      out[key] = rawVal;
    }
  }
  return out;
}

/**
 * Shallow-merges `patch` into `existing` attachment metadata.
 * Keys with `null` or empty/whitespace-only string values in `patch` are removed.
 */
export function mergeRecordAttachmentMetadata(
  existing: unknown,
  patch: Record<string, RecordAttachmentMetadataValue | undefined>,
): RecordAttachmentMetadata {
  const merged: Record<string, RecordAttachmentMetadataValue | undefined> = {
    ...normalizeRecordAttachmentMetadata(existing),
  };
  for (const [rawKey, rawVal] of Object.entries(patch)) {
    const key = rawKey.trim();
    if (!key || FORBIDDEN_METADATA_KEYS.has(key)) continue;
    if (rawVal === null || rawVal === undefined) {
      delete merged[key];
    } else if (typeof rawVal === "string") {
      const trimmed = rawVal.trim();
      if (trimmed.length === 0) {
        delete merged[key];
      } else {
        merged[key] = trimmed;
      }
    } else if (RESERVED_STRING_METADATA_KEYS.has(key)) {
      continue;
    } else if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
      merged[key] = rawVal;
    } else if (typeof rawVal === "boolean") {
      merged[key] = rawVal;
    }
  }
  return merged;
}

export const updateRecordAttachmentMetadataSchema = z
  .object({
    metadata: recordAttachmentMetadataSchema,
    merge: z.boolean().optional().default(false),
    column: z.string().trim().min(1).max(120).nullable().optional(),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();

export const linkRecordIssueSchema = z
  .object({
    issueId: z.string().trim().min(1).max(120),
    relationship: recordIssueLinkRelationshipSchema.default("related"),
    note: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

const booleanQueryParamSchema = z
  .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
  .transform((value) => value === true || value === "true" || value === "1");

export const recordChangeEventKindSchema = z.enum([
  "created",
  "updated",
  "archived",
  "restored",
  "document_updated",
  "relations_changed",
  "attachments_changed",
  "issues_changed",
]);

export const recordChangeActorTypeSchema = z.enum(["user", "agent", "system"]);

export const listRecordDocumentRevisionsQuerySchema = z.object({
  includeBody: booleanQueryParamSchema.optional().default(false),
  limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  cursor: z.string().trim().min(1).max(200).optional(),
});

export const restoreRecordDocumentRevisionSchema = z
  .object({
    baseRevisionId: z.string().guid().nullable().optional(),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();

export const promoteCompanyRecordSchema = z
  .object({
    expectedGeneration: z.number().int().min(1),
  })
  .strict();

export const listRecordHistoryQuerySchema = z.object({
  kind: recordChangeEventKindSchema.optional(),
  columnId: z.string().uuid().optional(),
  actorType: recordChangeActorTypeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  cursor: z.string().trim().min(1).max(200).optional(),
});

export const batchHydrateCompanyRecordsSchema = z
  .object({
    recordIds: z.array(z.string().uuid()).max(50).default([]),
    databaseIds: z.array(z.string().uuid()).max(50).default([]),
    includeArchived: z.boolean().default(false),
  })
  .strict();

export const recordDatabaseExportFormatSchema = z.enum(RECORD_DATABASE_EXPORT_FORMATS);
export const recordDatabaseExportContentModeSchema = z.enum(RECORD_DATABASE_EXPORT_CONTENT_MODES);
export const recordDatabaseExportViewScopeSchema = z.enum(RECORD_DATABASE_EXPORT_VIEW_SCOPES);

export const exportRecordDatabaseSchema = z
  .object({
    format: recordDatabaseExportFormatSchema.default("markdown_csv"),
    includeContent: recordDatabaseExportContentModeSchema.default("everything"),
    viewScope: recordDatabaseExportViewScopeSchema.default("all"),
    includeArchived: z.boolean().default(false),
    search: z.string().trim().max(500).optional(),
    filters: z.array(recordFilterClauseSchema).max(50).optional(),
    sorts: z.array(recordSortClauseSchema).max(20).optional(),
    visibleColumnIds: z.array(z.string().guid()).max(200).nullable().optional(),
  })
  .strict();

export type ListRecordDatabasesQueryInput = z.infer<typeof listRecordDatabasesQuerySchema>;
export type GetRecordDatabaseQueryInput = z.infer<typeof getRecordDatabaseQuerySchema>;
export type CreateRecordDatabaseInput = z.infer<typeof createRecordDatabaseSchema>;
export type UpdateRecordDatabaseInput = z.infer<typeof updateRecordDatabaseSchema>;
export type RenameRecordDatabaseFolderInput = z.infer<typeof renameRecordDatabaseFolderSchema>;
export type CreateRecordColumnInput = z.infer<typeof createRecordColumnSchema>;
export type UpdateRecordColumnInput = z.infer<typeof updateRecordColumnSchema>;
export type CreateRecordViewInput = z.infer<typeof createRecordViewSchema>;
export type UpdateRecordViewInput = z.infer<typeof updateRecordViewSchema>;
export type RecordDatabasePermissionGrantInput = z.infer<typeof recordDatabasePermissionGrantSchema>;
export type PutRecordDatabasePermissionsInput = z.infer<typeof putRecordDatabasePermissionsSchema>;
export type GetRecordDatabaseFolderPermissionsQueryInput = z.infer<
  typeof getRecordDatabaseFolderPermissionsQuerySchema
>;
export type PutRecordDatabaseFolderPermissionsInput = z.infer<
  typeof putRecordDatabaseFolderPermissionsSchema
>;
export type ListCompanyRecordsQueryInput = z.infer<typeof listCompanyRecordsQuerySchema>;
export type QueryCompanyRecordsInput = z.infer<typeof queryCompanyRecordsSchema>;
export type CreateCompanyRecordInput = z.infer<typeof createCompanyRecordSchema>;
export type UpsertCompanyRecordInput = z.infer<typeof upsertCompanyRecordSchema>;
export type UpdateCompanyRecordInput = z.infer<typeof updateCompanyRecordSchema>;
export type PutRecordDocumentBodyInput = z.infer<typeof putRecordDocumentBodySchema>;
export type ModifyRecordRelationsInput = z.infer<typeof modifyRecordRelationsSchema>;
export type UpdateRecordAttachmentMetadataInput = z.infer<typeof updateRecordAttachmentMetadataSchema>;
export type LinkRecordIssueInput = z.infer<typeof linkRecordIssueSchema>;
export type ListRecordDocumentRevisionsQueryInput = z.infer<typeof listRecordDocumentRevisionsQuerySchema>;
export type RestoreRecordDocumentRevisionInput = z.infer<typeof restoreRecordDocumentRevisionSchema>;
export type PromoteCompanyRecordInput = z.infer<typeof promoteCompanyRecordSchema>;
export type ListRecordHistoryQueryInput = z.infer<typeof listRecordHistoryQuerySchema>;
export type BatchHydrateCompanyRecordsInput = z.infer<typeof batchHydrateCompanyRecordsSchema>;
export type ExportRecordDatabaseInput = z.infer<typeof exportRecordDatabaseSchema>;

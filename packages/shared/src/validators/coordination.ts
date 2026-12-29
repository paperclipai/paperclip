import { z } from "zod";
import { ISSUE_PRIORITIES, ISSUE_STATUSES } from "../constants.js";
import {
  CoordinationCelValidationError,
  inspectAndValidateCelExpression,
  MAX_COORDINATION_CEL_LENGTH,
  validateCoordinationPredicate,
} from "../coordination-cel.js";
import {
  RECORD_EVENT_TYPES,
  RECORD_REVIEW_PHASES,
  REQUIREMENT_KINDS,
  REQUIREMENT_SCOPES,
  REQUIREMENT_STRENGTHS,
  RESPONSIBILITY_ACCESS_MODES,
  RESPONSIBILITY_PERMISSION_PRINCIPAL_TYPES,
  REVIEW_EVENT_TYPES,
  ROUTINE_EVENT_TRIGGER_KINDS,
  type CoordinationPredicate,
} from "../types/coordination.js";
import { RECORD_ISSUE_LINK_RELATIONSHIPS } from "../types/records.js";
import { taskModelOverrideFieldsSchema } from "../task-model-override.js";
import { recordFilterClauseSchema } from "./records.js";

const validCelStringSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_COORDINATION_CEL_LENGTH)
  .superRefine((val, ctx) => {
    try {
      inspectAndValidateCelExpression(val);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof CoordinationCelValidationError ? err.message : "Invalid CEL expression",
      });
    }
  });

const collectionSourceSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("relation"),
      fromRecordId: z.union([z.literal("self"), z.string().uuid()]),
      columnKey: z.string().trim().min(1).max(120),
    })
    .strict(),
  z
    .object({
      kind: z.literal("database"),
      databaseId: z.string().uuid(),
      filters: z.array(recordFilterClauseSchema).max(32).optional(),
    })
    .strict(),
]);

const baseCoordinationPredicateSchema: z.ZodType<CoordinationPredicate> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("record"),
        recordId: z.union([z.literal("self"), z.string().uuid()]),
        cel: validCelStringSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("collection"),
        source: collectionSourceSchema,
        requireScopeFinalized: z.boolean().optional(),
        cel: validCelStringSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("task"),
        issueId: z.string().uuid(),
        cel: validCelStringSchema.optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("requirement"),
        recordRequirementId: z.string().uuid(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("time"),
        notBefore: z.string().datetime().optional(),
        afterRequirement: z
          .object({
            recordRequirementId: z.string().uuid(),
            delaySeconds: z.number().int().min(0).max(365 * 86_400),
          })
          .strict()
          .optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("all"),
        predicates: z.array(baseCoordinationPredicateSchema).min(1).max(32),
      })
      .strict(),
    z
      .object({
        kind: z.literal("any"),
        predicates: z.array(baseCoordinationPredicateSchema).min(1).max(32),
      })
      .strict(),
    z
      .object({
        kind: z.literal("not"),
        predicate: baseCoordinationPredicateSchema,
      })
      .strict(),
  ]),
);

export const coordinationPredicateSchema: z.ZodType<CoordinationPredicate> =
  baseCoordinationPredicateSchema.superRefine((pred, ctx) => {
    try {
      validateCoordinationPredicate(pred);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : "Invalid coordination predicate",
      });
    }
  });

export const requirementReviewConfigSchema = z
  .object({
    reviewerKind: z.enum(["human", "agent"]),
    reviewerUserId: z.string().trim().min(1).max(200).nullable().optional(),
    reviewerAgentId: z.string().uuid().nullable().optional(),
    disallowSelfReview: z.boolean().optional().default(true),
    invalidateOnChange: z
      .object({
        body: z.boolean().optional(),
        columns: z.array(z.string().trim().min(1).max(120)).max(32).optional(),
      })
      .strict()
      .default({ body: true }),
  })
  .strict();

export const requirementKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "Requirement key must be lowercase kebab/snake case");

export const upsertRequirementSchema = z
  .object({
    requirementId: z.string().uuid().optional(),
    scope: z.enum(REQUIREMENT_SCOPES).optional().default("reusable"),
    ownerResponsibilityId: z.string().uuid().nullable().optional(),
    ownerDatabaseId: z.string().uuid().nullable().optional(),
    localRecordId: z.string().uuid().nullable().optional(),
    key: requirementKeySchema,
    title: z.string().trim().min(1).max(300),
    description: z.string().max(50_000).nullable().optional(),
    kind: z.enum(REQUIREMENT_KINDS),
    strength: z.enum(REQUIREMENT_STRENGTHS).optional().default("required"),
    blocksWhenCel: validCelStringSchema.nullable().optional(),
    predicate: coordinationPredicateSchema.nullable().optional(),
    reviewConfig: requirementReviewConfigSchema.nullable().optional(),
    autoAttach: z
      .object({
        databaseId: z.string().uuid().optional(),
        responsibilityId: z.string().uuid().nullable().optional(),
        appliesWhenCel: validCelStringSchema.optional().default("true"),
        position: z.number().int().min(0).max(10_000).optional().default(0),
        enabled: z.boolean().optional().default(true),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.scope === "record_local" && !val.localRecordId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["localRecordId"],
        message: "localRecordId is required when scope is 'record_local'",
      });
    }
    if (val.kind === "quality" && !val.reviewConfig) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reviewConfig"],
        message: "reviewConfig is required when kind is 'quality'",
      });
    }
    if (val.kind !== "quality" && !val.predicate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["predicate"],
        message: `predicate is required when kind is '${val.kind}'`,
      });
    }
  });

export type UpsertRequirementInput = z.infer<typeof upsertRequirementSchema>;

export const updateRequirementSchema = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().max(50_000).nullable().optional(),
    strength: z.enum(REQUIREMENT_STRENGTHS).optional(),
    blocksWhenCel: validCelStringSchema.nullable().optional(),
    predicate: coordinationPredicateSchema.nullable().optional(),
    reviewConfig: requirementReviewConfigSchema.nullable().optional(),
    archived: z.boolean().optional(),
  })
  .strict();

export type UpdateRequirementInput = z.infer<typeof updateRequirementSchema>;

export const putDatabaseRequirementRulesSchema = z
  .object({
    rules: z
      .array(
        z
          .object({
            requirementId: z.string().uuid(),
            responsibilityId: z.string().uuid().nullable().optional(),
            appliesWhenCel: validCelStringSchema.optional().default("true"),
            position: z.number().int().min(0).max(10_000).optional(),
            enabled: z.boolean().optional().default(true),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

export type PutDatabaseRequirementRulesInput = z.infer<typeof putDatabaseRequirementRulesSchema>;

export const setRecordRequirementEntrySchema = z
  .object({
    requirementId: z.string().uuid().optional(),
    requirementKey: requirementKeySchema.optional(),
    position: z.number().int().min(0).max(10_000).optional(),
    scopeFinalized: z.boolean().optional(),
    overrideOutcome: z.enum(["waived", "not_applicable"]).nullable().optional(),
    resolutionReason: z.string().trim().min(1).max(2000).nullable().optional(),
    detach: z.boolean().optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (!entry.requirementId && !entry.requirementKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Each entry must specify requirementId or requirementKey",
      });
    }
    if (entry.overrideOutcome && !entry.resolutionReason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["resolutionReason"],
        message: "resolutionReason is required when setting overrideOutcome",
      });
    }
  });

export const setRecordRequirementsSchema = z
  .object({
    mode: z.enum(["merge", "replace"]).optional().default("merge"),
    items: z.array(setRecordRequirementEntrySchema).min(1).max(100),
  })
  .strict();

export type SetRecordRequirementsInput = z.infer<typeof setRecordRequirementsSchema>;

export const requestRecordReviewSchema = z
  .object({
    recordRequirementIds: z.array(z.string().uuid()).min(1).max(50).optional(),
    requirementKeys: z.array(requirementKeySchema).min(1).max(50).optional(),
    note: z.string().trim().max(4000).nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!val.recordRequirementIds?.length && !val.requirementKeys?.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide recordRequirementIds or requirementKeys to request review",
      });
    }
  });

export type RequestRecordReviewInput = z.infer<typeof requestRecordReviewSchema>;

export const decideRecordReviewSchema = z
  .object({
    decision: z.enum(["approved", "changes_requested", "waived"]),
    note: z.string().trim().max(4000).nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.decision === "waived" && !val.note?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["note"],
        message: "A reason note is required when waiving a requirement",
      });
    }
  });

export type DecideRecordReviewInput = z.infer<typeof decideRecordReviewSchema>;

export const inspectWorkFrontierQuerySchema = z
  .object({
    responsibilityId: z.string().uuid().optional(),
    database: z.string().trim().min(1).max(200).optional(),
    recordId: z.string().uuid().optional(),
    depth: z
      .union([
        z.literal("all"),
        z.coerce.number().int().min(1).max(25),
      ])
      .optional()
      .default(1),
  })
  .strict();

export type InspectWorkFrontierQueryInput = z.infer<typeof inspectWorkFrontierQuerySchema>;

export const createCoordinatedTaskItemSchema = z
  .object({
    key: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().min(1).max(500),
    description: z.string().max(100_000).nullable().optional(),
    assigneeAgentId: z.string().uuid().nullable().optional(),
    projectId: z.string().uuid().nullable().optional(),
    responsibilityId: z.string().uuid().nullable().optional(),
    parentId: z.string().uuid().nullable().optional(),
    priority: z.enum(ISSUE_PRIORITIES).optional().default("medium"),
    status: z.enum(ISSUE_STATUSES).optional().default("todo"),
    ...taskModelOverrideFieldsSchema,
    records: z
      .array(
        z
          .object({
            recordId: z.string().uuid(),
            relationship: z.enum(RECORD_ISSUE_LINK_RELATIONSHIPS).optional().default("work"),
          })
          .strict(),
      )
      .max(50)
      .optional(),
    fulfillsRecordRequirementIds: z.array(z.string().uuid()).max(50).optional(),
    blockedByRecordRequirementIds: z.array(z.string().uuid()).max(50).optional(),
    blockedByIssueIds: z.array(z.string().uuid()).max(50).optional(),
    blockedByKeys: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
    dedupeOnOpenFulfillment: z.boolean().optional().default(true),
  })
  .strict();

export const createCoordinatedTasksSchema = z
  .object({
    tasks: z.array(createCoordinatedTaskItemSchema).min(1).max(50),
  })
  .strict();

export type CreateCoordinatedTasksInput = z.infer<typeof createCoordinatedTasksSchema>;

export const putResponsibilityStandardsSchema = z
  .object({
    markdown: z.string().max(200_000),
  })
  .strict();

export const putResponsibilityPermissionsSchema = z
  .object({
    accessMode: z.enum(RESPONSIBILITY_ACCESS_MODES),
    permissions: z
      .array(
        z
          .object({
            principalType: z.enum(RESPONSIBILITY_PERMISSION_PRINCIPAL_TYPES),
            principalId: z.string().trim().min(1).max(200),
            canRead: z.boolean().default(true),
            canEdit: z.boolean().default(false),
            canManage: z.boolean().default(false),
          })
          .strict(),
      )
      .max(200)
      .optional(),
  })
  .strict();

export const upsertRoutineEventTriggerSchema = z
  .object({
    triggerId: z.string().uuid().optional(),
    kind: z.enum(ROUTINE_EVENT_TRIGGER_KINDS),
    label: z.string().trim().max(200).nullable().optional(),
    enabled: z.boolean().optional().default(true),
    watchDatabaseId: z.string().uuid(),
    watchRequirementId: z.string().uuid().nullable().optional(),
    eventTypes: z
      .array(z.string().trim().min(1).max(60))
      .min(1)
      .max(10)
      .superRefine((types, ctx) => {
        const allowed = new Set<string>([...RECORD_EVENT_TYPES, ...REVIEW_EVENT_TYPES]);
        for (const item of types) {
          if (!allowed.has(item)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Unsupported event type '${item}'`,
            });
          }
        }
      }),
    enteredCel: validCelStringSchema.nullable().optional(),
    filterCel: validCelStringSchema.nullable().optional(),
    batchWindowSeconds: z.number().int().min(0).max(3600).optional().default(15),
    maxBatchSize: z.number().int().min(1).max(500).optional().default(50),
  })
  .strict();

export type UpsertRoutineEventTriggerInput = z.infer<typeof upsertRoutineEventTriggerSchema>;
export const recordReviewPhaseSchema = z.enum(RECORD_REVIEW_PHASES);

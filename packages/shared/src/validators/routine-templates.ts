import { z } from "zod";
import {
  RECOMMEND_ROUTINE_TEMPLATE_DECISIONS,
  ROUTINE_TEMPLATE_CATEGORIES,
  ROUTINE_TEMPLATE_DAYS_OF_WEEK,
  ROUTINE_TEMPLATE_FREQUENCIES,
  ROUTINE_TEMPLATE_HOURLY_INTERVALS,
  ROUTINE_TEMPLATE_ICONS,
} from "../types/routine-templates.js";

export const routineTemplateCategorySchema = z.enum(ROUTINE_TEMPLATE_CATEGORIES);
export const routineTemplateIconSchema = z.enum(ROUTINE_TEMPLATE_ICONS);
export const routineTemplateFrequencySchema = z.enum(ROUTINE_TEMPLATE_FREQUENCIES);
export const routineTemplateDayOfWeekSchema = z.enum(ROUTINE_TEMPLATE_DAYS_OF_WEEK);

const ROUTINE_TEMPLATE_HOURLY_INTERVAL_SET = new Set<number>(ROUTINE_TEMPLATE_HOURLY_INTERVALS);

export const routineTemplateScheduleSchema = z
  .object({
    frequency: routineTemplateFrequencySchema,
    hour: z.number().int().min(0).max(23).optional(),
    minute: z.number().int().min(0).max(59).optional(),
    intervalHours: z
      .number()
      .int()
      .min(1)
      .max(24)
      .refine(
        (value) => ROUTINE_TEMPLATE_HOURLY_INTERVAL_SET.has(value),
        `intervalHours must evenly divide 24 (${ROUTINE_TEMPLATE_HOURLY_INTERVALS.join(", ")})`,
      )
      .optional(),
    dayOfWeek: routineTemplateDayOfWeekSchema.optional(),
    dayOfMonth: z.number().int().min(1).max(28).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.frequency === "weekly" && !value.dayOfWeek) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dayOfWeek"],
        message: "A weekly schedule requires dayOfWeek",
      });
    }
    if (value.frequency === "monthly" && value.dayOfMonth == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dayOfMonth"],
        message: "A monthly schedule requires dayOfMonth (1-28)",
      });
    }
  });

export const routineTemplateSetupFieldOptionSchema = z
  .object({
    value: z.string().trim().min(1).max(200),
    label: z.string().trim().min(1).max(200),
  })
  .strict();

export const routineTemplateSetupFieldSchema = z
  .object({
    key: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(
        /^[A-Za-z0-9_.-]+$/,
        "Setup field key may only contain letters, numbers, underscores, dots, and hyphens",
      ),
    label: z.string().trim().min(1).max(200),
    type: z.enum(["text", "select"]).optional(),
    placeholder: z.string().max(400).optional(),
    hint: z.string().max(1000).optional(),
    autoFillFrom: z.string().trim().min(1).max(200).optional(),
    required: z.boolean().optional(),
    default: z.string().max(4000).optional(),
    autoFillValue: z.string().max(4000).optional(),
    options: z.array(routineTemplateSetupFieldOptionSchema).max(50).optional(),
  })
  .strict();

const routineTemplateSetupValuesSchema = z.record(
  z.string().trim().min(1).max(120),
  z.string().max(4000),
);

export const createRoutineTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase letters, numbers, and hyphens")
      .optional(),
    tagline: z.string().trim().min(1).max(500),
    instructions: z.string().trim().min(1).max(50_000),
    category: routineTemplateCategorySchema.optional().default("chief-of-staff"),
    icon: routineTemplateIconSchema.optional().default("repeat"),
    tags: z.array(z.string().trim().min(1).max(60)).max(20).optional().default([]),
    recommendedRole: z.string().trim().min(1).max(100).nullable().optional(),
    defaultSchedule: routineTemplateScheduleSchema,
    requiredConnections: z.array(z.string().trim().min(1).max(120)).max(20).optional().default([]),
    optionalConnections: z.array(z.string().trim().min(1).max(120)).max(20).optional().default([]),
    recommendedSkills: z.array(z.string().trim().min(1).max(200)).max(20).optional().default([]),
    setupFields: z.array(routineTemplateSetupFieldSchema).max(20).optional().default([]),
  })
  .strict();

export type CreateRoutineTemplateInput = z.infer<typeof createRoutineTemplateSchema>;

export const installRoutineTemplateSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    assigneeAgentId: z.string().guid().nullable().optional(),
    projectId: z.string().guid().nullable().optional(),
    schedule: routineTemplateScheduleSchema.optional(),
    timezone: z.string().trim().min(1).max(100).optional(),
    setupValues: routineTemplateSetupValuesSchema.optional(),
    instructions: z.string().trim().min(1).max(50_000).optional(),
    startPaused: z.boolean().optional(),
  })
  .strict();

export const recommendRoutineTemplatePayloadSchema = z.object({
  version: z.literal(1),
  templateKey: z.string().trim().min(1).max(200),
  templateSlug: z.string().trim().min(1).max(120),
  templateName: z.string().trim().min(1).max(200),
  templateTagline: z.string().trim().min(1).max(500),
  category: routineTemplateCategorySchema,
  icon: routineTemplateIconSchema.optional(),
  reason: z.string().trim().min(1).max(1000),
  recommendedTitle: z.string().trim().min(1).max(200),
  instructions: z.string().trim().min(1).max(50_000),
  instructionTemplate: z.string().trim().min(1).max(50_000).nullable().optional(),
  sampleOutput: z.string().max(50_000).nullable().optional(),
  schedule: routineTemplateScheduleSchema,
  cadenceLabel: z.string().trim().min(1).max(200),
  timezone: z.string().trim().min(1).max(100),
  assigneeAgentId: z.string().guid().nullable().optional(),
  assigneeAgentName: z.string().trim().min(1).max(200).nullable().optional(),
  projectId: z.string().guid().nullable().optional(),
  projectName: z.string().trim().min(1).max(200).nullable().optional(),
  requiredConnections: z.array(z.string().trim().min(1).max(120)),
  optionalConnections: z.array(z.string().trim().min(1).max(120)),
  recommendedSkills: z.array(z.string().trim().min(1).max(200)),
  setupFields: z.array(routineTemplateSetupFieldSchema),
  setupValues: routineTemplateSetupValuesSchema,
  customized: z.boolean().optional(),
});

export const recommendRoutineTemplateResultSchema = z.object({
  version: z.literal(1),
  outcome: z.enum(RECOMMEND_ROUTINE_TEMPLATE_DECISIONS).optional(),
  decision: z.enum(RECOMMEND_ROUTINE_TEMPLATE_DECISIONS),
  routineId: z.string().guid().optional(),
  routineTitle: z.string().trim().min(1).max(200).optional(),
  cadenceLabel: z.string().trim().min(1).max(200).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  startPaused: z.boolean().optional(),
  reason: z.string().trim().max(4000).optional(),
});

export const createRoutineTemplateOfferSchema = z
  .object({
    templateRef: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(1000),
    title: z.string().trim().min(1).max(200).optional(),
    assigneeAgentId: z.string().guid().nullable().optional(),
    projectId: z.string().guid().nullable().optional(),
    schedule: routineTemplateScheduleSchema.optional(),
    timezone: z.string().trim().min(1).max(100).optional(),
    setupValues: routineTemplateSetupValuesSchema.optional(),
    customizedInstructions: z.string().trim().min(1).max(50_000).optional(),
    idempotencyKey: z.string().trim().min(1).max(255).nullable().optional(),
  })
  .strict();

export const acceptRoutineTemplateOfferSchema = installRoutineTemplateSchema;

export const declineRoutineTemplateOfferSchema = z
  .object({
    reason: z.string().trim().max(4000).optional(),
  })
  .strict();

export type CreateRoutineTemplateOfferInput = z.infer<typeof createRoutineTemplateOfferSchema>;
export type AcceptRoutineTemplateOfferInput = z.infer<typeof acceptRoutineTemplateOfferSchema>;
export type DeclineRoutineTemplateOfferInput = z.infer<typeof declineRoutineTemplateOfferSchema>;

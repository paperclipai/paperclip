import { z } from "zod";
import { ISSUE_TIMER_STATUSES } from "../types/issue-timer.js";

export const ISSUE_TIMER_LABEL_MAX_LENGTH = 200;
export const ISSUE_TIMER_PROMPT_MAX_LENGTH = 2000;
export const ISSUE_TIMER_TIMEZONE_MAX_LENGTH = 100;
export const ISSUE_TIMER_IDEMPOTENCY_KEY_MAX_LENGTH = 240;

export const issueTimerStatusSchema = z.enum(ISSUE_TIMER_STATUSES);

const isoTimestampSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: "Must be a valid ISO-8601 timestamp",
  });

export const createIssueTimerSchema = z
  .object({
    fireAt: isoTimestampSchema,
    label: z.string().trim().min(1).max(ISSUE_TIMER_LABEL_MAX_LENGTH),
    prompt: z.string().trim().min(1).max(ISSUE_TIMER_PROMPT_MAX_LENGTH),
    timezone: z.string().trim().min(1).max(ISSUE_TIMER_TIMEZONE_MAX_LENGTH).nullable().optional(),
    idempotencyKey: z.string().trim().min(1).max(ISSUE_TIMER_IDEMPOTENCY_KEY_MAX_LENGTH).nullable().optional(),
  })
  .strict();

export type CreateIssueTimerInput = z.infer<typeof createIssueTimerSchema>;

export const updateIssueTimerSchema = z
  .object({
    fireAt: isoTimestampSchema.optional(),
    label: z.string().trim().min(1).max(ISSUE_TIMER_LABEL_MAX_LENGTH).optional(),
    prompt: z.string().trim().min(1).max(ISSUE_TIMER_PROMPT_MAX_LENGTH).optional(),
    timezone: z.string().trim().min(1).max(ISSUE_TIMER_TIMEZONE_MAX_LENGTH).nullable().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.fireAt !== undefined ||
      value.label !== undefined ||
      value.prompt !== undefined ||
      value.timezone !== undefined,
    { message: "At least one timer field must be provided" },
  );

export type UpdateIssueTimerInput = z.infer<typeof updateIssueTimerSchema>;

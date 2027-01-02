import { z } from "zod";
import {
  DOCUMENT_ANNOTATION_ANCHOR_CONFIDENCES,
  DOCUMENT_ANNOTATION_ANCHOR_STATES,
  DOCUMENT_ANNOTATION_COMMENT_REACTIONS,
  DOCUMENT_ANNOTATION_THREAD_KINDS,
  DOCUMENT_ANNOTATION_THREAD_STATUSES,
} from "../constants.js";
import { multilineTextSchema } from "./text.js";

export const documentAnnotationThreadStatusSchema = z.enum(DOCUMENT_ANNOTATION_THREAD_STATUSES);
export const documentAnnotationCommentReactionSchema = z.enum(DOCUMENT_ANNOTATION_COMMENT_REACTIONS);
export const documentAnnotationAnchorStateSchema = z.enum(DOCUMENT_ANNOTATION_ANCHOR_STATES);
export const documentAnnotationAnchorConfidenceSchema = z.enum(DOCUMENT_ANNOTATION_ANCHOR_CONFIDENCES);

export const documentAnnotationTextQuoteSelectorSchema = z.object({
  exact: z.string().min(1).max(10_000),
  prefix: z.string().max(1_000).default(""),
  suffix: z.string().max(1_000).default(""),
}).strict();

export const documentAnnotationTextPositionSelectorSchema = z.object({
  normalizedStart: z.number().int().nonnegative(),
  normalizedEnd: z.number().int().nonnegative(),
  markdownStart: z.number().int().nonnegative(),
  markdownEnd: z.number().int().nonnegative(),
}).strict().superRefine((value, ctx) => {
  if (value.normalizedEnd <= value.normalizedStart) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "normalizedEnd must be greater than normalizedStart",
      path: ["normalizedEnd"],
    });
  }
  if (value.markdownEnd <= value.markdownStart) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "markdownEnd must be greater than markdownStart",
      path: ["markdownEnd"],
    });
  }
});

export const documentAnnotationAnchorSelectorSchema = z.object({
  quote: documentAnnotationTextQuoteSelectorSchema,
  position: documentAnnotationTextPositionSelectorSchema,
}).strict();

export const documentSuggestionPatchInputSchema = z.object({
  original: z.string().max(200_000),
  replacement: z.string().max(200_000),
  prefix: z.string().max(1_000).optional(),
  suffix: z.string().max(1_000).optional(),
  start: z.number().int().nonnegative().optional(),
}).strict().refine((value) => value.original !== value.replacement, {
  message: "A suggestion must change the text",
  path: ["replacement"],
});

export const createDocumentAnnotationThreadSchema = z.object({
  baseRevisionId: z.string().guid(),
  baseRevisionNumber: z.number().int().positive(),
  kind: z.enum(DOCUMENT_ANNOTATION_THREAD_KINDS).optional(),
  selector: documentAnnotationAnchorSelectorSchema.optional(),
  suggestion: documentSuggestionPatchInputSchema.optional(),
  body: multilineTextSchema.pipe(z.string().min(1).max(20_000)).optional(),
  issueCommentId: z.string().guid().nullable().optional(),
  askedAgentId: z.string().guid().optional(),
}).strict().superRefine((value, ctx) => {
  const kind = value.kind ?? "comment";
  const require = (path: "selector" | "suggestion" | "body", present: boolean, wanted: boolean) => {
    if (present === wanted) return;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: wanted ? `${path} is required for a ${kind} thread` : `${path} is not allowed for a ${kind} thread`,
      path: [path],
    });
  };
  require("selector", value.selector !== undefined, kind === "comment");
  require("suggestion", value.suggestion !== undefined, kind === "suggestion");
  if (kind !== "suggestion") require("body", value.body !== undefined, true);
});

export const createDocumentAnnotationCommentSchema = z.object({
  body: multilineTextSchema.pipe(z.string().min(1).max(20_000)),
  issueCommentId: z.string().guid().nullable().optional(),
  askedAgentId: z.string().guid().optional(),
}).strict();

export const updateDocumentAnnotationThreadSchema = z.object({
  status: documentAnnotationThreadStatusSchema.optional(),
  suggestion: documentSuggestionPatchInputSchema.optional(),
  suggestionOutcome: z.enum(["rejected", "withdrawn"]).optional(),
}).strict().refine(
  (value) => [value.status, value.suggestion, value.suggestionOutcome].filter((field) => field != null).length === 1,
  { message: "Provide exactly one of status, suggestion or suggestionOutcome" },
);

export type CreateDocumentAnnotationThread = z.infer<typeof createDocumentAnnotationThreadSchema>;
export type CreateDocumentAnnotationComment = z.infer<typeof createDocumentAnnotationCommentSchema>;
export type UpdateDocumentAnnotationThread = z.infer<typeof updateDocumentAnnotationThreadSchema>;

export const acceptedDocumentSuggestionsSchema = z.array(z.object({
  id: z.string().guid(),
  original: z.string().max(200_000),
  replacement: z.string().max(200_000),
  start: z.number().int().nonnegative(),
}).strict()).max(200);

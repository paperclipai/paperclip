import { questionSetSchema } from "../protocol/generated/schema-bundle.js";

// Inline the protocol's local references so each provider tool schema is
// self-contained, without a second definition of the canonical question form.
const canonicalQuestionSchema = {
  ...questionSetSchema.$defs.question,
  properties: {
    ...questionSetSchema.$defs.question.properties,
    options: { ...questionSetSchema.$defs.question.properties.options, items: questionSetSchema.$defs.option },
    customAnswer: questionSetSchema.$defs.customAnswer,
    textValidation: questionSetSchema.$defs.textValidation,
  },
} as const;

export const questionPayloadSchema = {
  type: "object",
  description: "Kind-specific interaction data. For questions, send one complete questionSet containing every text and choice question. Paperclip generates compatibility questions. Each canonical question needs id, prompt, required, and answerMode: text, single_select, or multi_select. Text questions have no options or customAnswer. Choice questions need at least two meaningful options with id/label. Paperclip review cards include a written Other answer on choice questions. Set customAnswer.enabled to false to require a listed option, or set it to true to customize the label or placeholder. For legacy choices use allowOther: false to opt out. Legacy questions remain supported; if both representations are supplied, they must describe the same complete form. Keep IDs stable across retries. For required output quality review, confirmation payload must contain qualityReview:{key:<required deliverable key>} and target:{type:issue_document,key:<output document key>,revisionId:<saved revision>} or target:{type:issue_attachment,attachmentId,assetId,sha256}. For item_verdicts put qualityReview and target on each reviewed item. Keep supersedeOnUserComment:false inside payload. Never discard these bindings to work around a validation error; an unbound confirmation cannot satisfy required quality review.",
  properties: {
    projectId: { type: "string", pattern: "^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$", description: "Project needing background GitHub authorization. Required for interactionKind=project_git_authorization." },
    // Paperclip stores payload version 1 itself. Models commonly send the
    // number as a string or omit it; rejecting those forms only cost retries.
    version: { enum: [1, "1"], description: "Optional. Paperclip stores version 1; you may omit it." },
    qualityReview: {
      type: "object", required: ["key"],
      properties: { key: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,79}$" } },
      additionalProperties: false,
    },
    // Keep the compact schema within the provider budget. The server completes
    // document bindings from run context and validates each target variant.
    target: {
      type: ["object", "null"],
      description: "A confirmation target object requires type: issue_document, issue_attachment, or custom. For a pull request use custom with key (repository and PR number), label (visible PR name), href (PR URL), and revisionId (head commit SHA). Use an output document revision or immutable attachment for quality review; a plan does not qualify.",
      required: ["type"],
      properties: {
        type: { enum: ["issue_document", "issue_attachment", "custom"] },
        key: { type: "string" },
        label: { type: ["string", "null"] },
        href: { type: ["string", "null"] },
        revisionId: { type: ["string", "null"] },
        attachmentId: { type: "string" },
        assetId: { type: "string" },
        sha256: { type: "string" },
      },
      additionalProperties: true,
    },
    supersedeOnUserComment: { type: "boolean" },
    questionSet: {
      type: "object",
      required: questionSetSchema.required,
      properties: {
        ...questionSetSchema.properties,
        questions: { ...questionSetSchema.properties.questions, items: canonicalQuestionSchema },
      },
      additionalProperties: false,
    },
    questions: {
      type: "array", minItems: 1, maxItems: 64,
      items: {
        type: "object", required: ["id", "prompt", "selectionMode", "options"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 160 },
          prompt: { type: "string", minLength: 1, maxLength: 4000 },
          selectionMode: { enum: ["single", "multi"] },
          required: { type: "boolean" },
          allowOther: { type: "boolean" },
          options: {
            type: "array", minItems: 1, maxItems: 129,
            items: {
              type: "object", required: ["id", "label"],
              properties: {
                id: { type: "string", minLength: 1, maxLength: 160 },
                label: { type: "string", minLength: 1, maxLength: 1000 },
                freeText: { type: "boolean" },
              },
              additionalProperties: true,
            },
          },
        },
        additionalProperties: true,
      },
    },
  },
  additionalProperties: true,
} as const;

export const createRoutineTemplateInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "tagline", "instructions", "defaultSchedule"],
  properties: {
    name: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Display name for the routine template in the Routines Directory.",
    },
    slug: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
      description: "Optional URL slug (lowercase letters, numbers, hyphens). Auto-generated from name if omitted.",
    },
    tagline: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description: "One-line summary shown on the Routines Directory card.",
    },
    instructions: {
      type: "string",
      minLength: 1,
      maxLength: 50000,
      description: "Markdown instructions for the routine. May include {{field_key}} placeholders matching setupFields.",
    },
    category: {
      type: "string",
      description: "Optional category: management, coding, chief-of-staff, engineering, quality-ops, support, or community.",
    },
    icon: {
      type: "string",
      description: "Optional icon: sunrise, git-pull-request, flask-conical, bug, message-square, life-buoy, file-text, or repeat.",
    },
    tags: {
      type: "array",
      maxItems: 20,
      items: { type: "string" },
      description: "Optional search tags.",
    },
    recommendedRole: {
      type: ["string", "null"],
      description: "Optional recommended agent role.",
    },
    defaultSchedule: {
      type: "object",
      additionalProperties: true,
      required: ["frequency"],
      properties: {
        frequency: { type: "string", enum: ["hourly", "daily", "weekdays", "weekly", "monthly"] },
      },
      description:
        "Default schedule: { frequency: hourly|daily|weekdays|weekly|monthly, hour?, minute?, intervalHours?, dayOfWeek?, dayOfMonth? }. Weekly requires dayOfWeek; monthly requires dayOfMonth.",
    },
    requiredConnections: {
      type: "array",
      maxItems: 20,
      items: { type: "string" },
      description: "Optional required connection service keys (e.g. github, slack).",
    },
    optionalConnections: {
      type: "array",
      maxItems: 20,
      items: { type: "string" },
      description: "Optional connection service keys.",
    },
    recommendedSkills: {
      type: "array",
      maxItems: 20,
      items: { type: "string" },
      description: "Optional recommended skill keys.",
    },
    setupFields: {
      type: "array",
      maxItems: 20,
      items: { type: "object", additionalProperties: true },
      description: "Optional setup fields: [{ key, label, type?, placeholder?, hint?, required?, default?, options? }].",
    },
  },
} as const;

export const createRoutineTemplateDescription =
  "Add a reusable routine template to the company Routines Directory so anyone in the company can install it. Attributed to the creating agent. Requires Installable Routines.";

/** Canonical definition and documentation for `create_routine_template`. */
export const createRoutineTemplateAction = {
  id: "create_routine_template",
  canonical: {
    operationId: "create_routine_template",
    surfaces: ["live"],
    placement: "optional_agent_tool",
    optionalGroup: "routines",
    requiredClaims: [],
    taskModes: ["standard", "planning", "skill_test"],
    sideEffectClass: "company_write",
    idempotency: "none",
    disabledByDefault: false,
    realBindingStatus: "live_codex",
    realServiceBinding: "callRoutineTool",
    prpEvidence:
      "Authenticated company routine-template creation route adding an agent-attributed template to the Routines Directory.",
    prpBindingStatus: "bound",
    legacyAliases: [],
  },
  documentation: {
    title: "Create routine template",
    description: createRoutineTemplateDescription,
    note:
      "Creates a company-scoped routine template in the Routines Directory. Weekly schedules require `dayOfWeek`; monthly schedules require `dayOfMonth`.",
  },
  examples: {
    call: {
      operationId: "create_routine_template",
      input: {
        name: "Weekly Release Notes Digest",
        tagline: "Summarizes merged PRs and open release blockers every Friday morning.",
        instructions: "## Weekly Release Notes\nReview merged PRs from the past 7 days and summarize highlights.",
        category: "engineering",
        icon: "file-text",
        defaultSchedule: { frequency: "weekly", dayOfWeek: "friday", hour: 9, minute: 0 },
      },
    },
    scenarioCall: null,
    success: { ok: true, operationId: "create_routine_template", result: {} },
  },
  live: {
    order: 114,
    descriptor: {
      schema: "paperclip.semantic-tool.v1",
      operationId: "create_routine_template",
      version: 1,
      title: "Create routine template",
      description: createRoutineTemplateDescription,
      exposure: "optional",
      requiredClaims: [],
      allowedModes: ["standard", "planning", "skill_test"],
      inputSchema: createRoutineTemplateInputSchema,
      outputSchema: { type: "object", additionalProperties: true },
    },
  },
  scenario: null,
} as const;

const uuidPattern = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

export const recommendRoutineTemplateInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["templateRef", "reason", "idempotencyKey"],
  properties: {
    templateRef: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Template slug or catalog key from search_routine_templates.",
    },
    reason: {
      type: "string",
      minLength: 1,
      maxLength: 1000,
      description: "One plain sentence explaining why this routine helps right now.",
    },
    idempotencyKey: {
      type: "string",
      minLength: 1,
      maxLength: 255,
      description: "Stable retry key so retries reuse the same recommendation card.",
    },
    taskId: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Task UUID or identifier (e.g. PAP-42). Omit for the active task or chat.",
    },
    title: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Custom routine title overriding the template default.",
    },
    assigneeAgentId: {
      type: ["string", "null"],
      pattern: uuidPattern,
      description: "Agent UUID to run the installed routine.",
    },
    projectId: {
      type: ["string", "null"],
      pattern: uuidPattern,
      description: "Project UUID for the installed routine.",
    },
    schedule: {
      type: "object",
      additionalProperties: false,
      required: ["frequency"],
      properties: {
        frequency: { type: "string", enum: ["hourly", "daily", "weekdays", "weekly", "monthly"] },
        hour: { type: "integer", minimum: 0, maximum: 23 },
        minute: { type: "integer", minimum: 0, maximum: 59 },
        intervalHours: { type: "integer", enum: [1, 2, 3, 4, 6, 8, 12, 24] },
        dayOfWeek: {
          type: "string",
          enum: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
          description: "Required when frequency is weekly.",
        },
        dayOfMonth: {
          type: "integer",
          minimum: 1,
          maximum: 28,
          description: "Required when frequency is monthly.",
        },
      },
      description: "Schedule override. Weekly requires dayOfWeek; monthly requires dayOfMonth.",
    },
    timezone: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      description: "IANA timezone (e.g. America/Los_Angeles).",
    },
    setupValues: {
      type: "object",
      additionalProperties: { type: "string", maxLength: 4000 },
      description: "Setup field values keyed by the template's setup field keys.",
    },
    customizedInstructions: {
      type: "string",
      minLength: 1,
      maxLength: 50000,
      description: "Customized instructions overriding the template default.",
    },
  },
} as const;

export const recommendRoutineTemplateDescription =
  "Post an inline routine template recommendation card on a task or chat for one-click install. Call get_routine_template first and skip alreadyInstalled templates unless asked. Requires Installable Routines.";

/** Canonical definition and documentation for `recommend_routine_template`. */
export const recommendRoutineTemplateAction = {
  id: "recommend_routine_template",
  canonical: {
    operationId: "recommend_routine_template",
    surfaces: ["live"],
    placement: "optional_agent_tool",
    optionalGroup: "routines",
    requiredClaims: [],
    taskModes: ["standard", "planning", "skill_test"],
    sideEffectClass: "task_write",
    idempotency: "required",
    disabledByDefault: false,
    realBindingStatus: "live_codex",
    realServiceBinding: "callRoutineTool",
    prpEvidence:
      "Authenticated issue-scoped routine-template offer route creating an idempotent human-only inline installation card.",
    prpBindingStatus: "bound",
    legacyAliases: [],
  },
  documentation: {
    title: "Recommend routine template",
    description: recommendRoutineTemplateDescription,
    note:
      "Weekly schedules require `dayOfWeek` (for example `{ frequency: \"weekly\", dayOfWeek: \"monday\", hour: 9, minute: 0 }`); monthly schedules require `dayOfMonth` (for example `{ frequency: \"monthly\", dayOfMonth: 1, hour: 9, minute: 0 }`).",
  },
  examples: {
    call: {
      operationId: "recommend_routine_template",
      input: {
        templateRef: "hourly-pr-followup",
        reason: "Keeps open PR reviews and CI checks moving automatically every hour.",
        idempotencyKey: "recommend:hourly-pr-followup:v1",
      },
    },
    scenarioCall: null,
    success: { ok: true, operationId: "recommend_routine_template", result: {} },
  },
  live: {
    order: 113,
    descriptor: {
      schema: "paperclip.semantic-tool.v1",
      operationId: "recommend_routine_template",
      version: 1,
      title: "Recommend routine template",
      description: recommendRoutineTemplateDescription,
      exposure: "optional",
      requiredClaims: [],
      allowedModes: ["standard", "planning", "skill_test"],
      inputSchema: recommendRoutineTemplateInputSchema,
      outputSchema: { type: "object", additionalProperties: true },
    },
  },
  scenario: null,
} as const;

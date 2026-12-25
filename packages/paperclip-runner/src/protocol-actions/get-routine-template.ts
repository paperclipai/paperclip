export const getRoutineTemplateInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["templateRef"],
  properties: {
    templateRef: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Template slug (hourly-pr-followup) or catalog key from search_routine_templates.",
    },
  },
} as const;

export const getRoutineTemplateDescription =
  "Read a routine template's instructions, setup fields, defaults, schedule, and installed copies. Requires Installable Routines.";

/** Canonical definition and documentation for `get_routine_template`. */
export const getRoutineTemplateAction = {
  id: "get_routine_template",
  canonical: {
    operationId: "get_routine_template",
    surfaces: ["live"],
    placement: "optional_agent_tool",
    optionalGroup: "routines",
    requiredClaims: [],
    taskModes: ["standard", "ask", "planning", "skill_test"],
    sideEffectClass: "read",
    idempotency: "none",
    disabledByDefault: false,
    realBindingStatus: "live_codex",
    realServiceBinding: "callRoutineTool",
    prpEvidence:
      "Authenticated company routine-template detail read with instructions, setup fields, and connection readiness.",
    prpBindingStatus: "bound",
    legacyAliases: [],
  },
  documentation: {
    title: "Get routine template",
    description: getRoutineTemplateDescription,
    note: null,
  },
  examples: {
    call: {
      operationId: "get_routine_template",
      input: { templateRef: "hourly-pr-followup" },
    },
    scenarioCall: null,
    success: { ok: true, operationId: "get_routine_template", result: {} },
  },
  live: {
    order: 112,
    descriptor: {
      schema: "paperclip.semantic-tool.v1",
      operationId: "get_routine_template",
      version: 1,
      title: "Get routine template",
      description: getRoutineTemplateDescription,
      exposure: "optional",
      requiredClaims: [],
      allowedModes: ["standard", "ask", "planning", "skill_test"],
      inputSchema: getRoutineTemplateInputSchema,
      outputSchema: { type: "object", additionalProperties: true },
    },
  },
  scenario: null,
} as const;

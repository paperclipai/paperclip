export const searchRoutineTemplatesInputSchema = {
  type: "object",
  additionalProperties: false,
  required: [],
  properties: {
    query: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Keywords matching name, tagline, tags, or category.",
    },
    category: {
      type: "string",
      enum: ["management", "coding", "chief-of-staff", "engineering", "quality-ops", "support", "community"],
      description: "Filter by template category.",
    },
    connection: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      description: "Filter by connection service (for example github or slack).",
    },
    role: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      description: "Filter by recommended agent role.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 25,
      description: "Max templates to return (default 10, max 25).",
    },
  },
} as const;

export const searchRoutineTemplatesDescription =
  "Search vetted installable routine templates with company connection readiness and installed status. Check this catalog before drafting a bespoke routine. Requires Installable Routines.";

/** Canonical definition and documentation for `search_routine_templates`. */
export const searchRoutineTemplatesAction = {
  id: "search_routine_templates",
  canonical: {
    operationId: "search_routine_templates",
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
      "Authenticated company routine-template catalog read with company connection readiness and installed-copy status.",
    prpBindingStatus: "bound",
    legacyAliases: [],
  },
  documentation: {
    title: "Search routine templates",
    description: searchRoutineTemplatesDescription,
    note: null,
  },
  examples: {
    call: {
      operationId: "search_routine_templates",
      input: { query: "pull request", category: "coding", limit: 10 },
    },
    scenarioCall: null,
    success: { ok: true, operationId: "search_routine_templates", result: {} },
  },
  live: {
    order: 111,
    descriptor: {
      schema: "paperclip.semantic-tool.v1",
      operationId: "search_routine_templates",
      version: 1,
      title: "Search routine templates",
      description: searchRoutineTemplatesDescription,
      exposure: "optional",
      requiredClaims: [],
      allowedModes: ["standard", "ask", "planning", "skill_test"],
      inputSchema: searchRoutineTemplatesInputSchema,
      outputSchema: { type: "object", additionalProperties: true },
    },
  },
  scenario: null,
} as const;

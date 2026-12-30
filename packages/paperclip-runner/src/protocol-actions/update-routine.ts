const uuidPattern = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const description = "Update a routine's title, instructions, agent, project, status, schedule, event triggers, or responsibility. You may change your own routines, and those the person who directed your run is responsible for. Pausing stops new runs only: a task that the routine already started keeps running, so check lastRun from list_routines and tell the person when that task is still active.";

export const updateRoutineInputSchema = {
  type: "object", additionalProperties: false, required: ["routineId"],
  properties: {
    routineId: { type: "string", pattern: uuidPattern, description: "Routine ID from list_routines." },
    title: { type: "string", minLength: 1, maxLength: 200 },
    instructions: { type: ["string", "null"], maxLength: 200000, description: "What each run should do, written out in full." },
    assigneeAgentId: { type: ["string", "null"], pattern: uuidPattern, description: "The agent that runs it." },
    projectId: { type: ["string", "null"], pattern: uuidPattern },
    status: { type: "string", enum: ["active", "paused", "archived"] },
    priority: { type: "string", enum: ["critical", "high", "medium", "low"] },
    schedule: {
      type: ["object", "null"], additionalProperties: true,
      description: "When it runs: { frequency: daily|weekdays|weekly|monthly, dayOfWeek?, dayOfMonth?, time: HH:MM, timezone? }, or null to turn schedule off.",
    },
    eventTriggers: {
      type: "array",
      items: { type: "object", additionalProperties: true },
      description: "Record/review event triggers: each { triggerId?, kind: record_event|review_event, watchDatabase, watchRequirementId?, eventTypes: string[], enteredCel?, filterCel?, batchWindowSeconds?, maxBatchSize?, enabled? }.",
    },
    deleteEventTriggerIds: {
      type: "array",
      items: { type: "string" },
      description: "Event trigger UUIDs to delete.",
    },
    fileUnder: { type: "string", pattern: uuidPattern, description: "A responsibility ID to file the routine under." },
  },
} as const;

/** Canonical definition and documentation for `update_routine`. */
export const updateRoutineAction = {
  id: "update_routine",
  canonical: {
    operationId: "update_routine", surfaces: ["live"], placement: "optional_agent_tool", optionalGroup: "routines",
    requiredClaims: [], taskModes: ["standard"], sideEffectClass: "company_write", idempotency: "none",
    disabledByDefault: false, realBindingStatus: "live_codex", realServiceBinding: "callRoutineTool",
    prpEvidence: "Authenticated routine routes with routine revisions and run-bound activity for the person the agent works for.",
    prpBindingStatus: "bound", legacyAliases: [],
  },
  documentation: { title: "Update routine", description, note: null },
  examples: {
    call: { operationId: "update_routine", input: { routineId: "00000000-0000-4000-8000-000000000002", schedule: { frequency: "weekly", dayOfWeek: "monday", time: "09:00" } } },
    scenarioCall: null,
    success: { ok: true, operationId: "update_routine", result: {} },
  },
  live: { order: 96, descriptor: {
    schema: "paperclip.semantic-tool.v1", operationId: "update_routine", version: 1,
    title: "Update routine", description, exposure: "optional", requiredClaims: [],
    allowedModes: ["standard"], inputSchema: updateRoutineInputSchema, outputSchema: { type: "object", additionalProperties: true },
  } },
  scenario: null,
} as const;

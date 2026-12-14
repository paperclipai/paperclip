/** Canonical definitions for Workflow Coordination native agent tools over Record Databases. */
const binding = "callCoordinationTool";
const outputSchema = { type: "object", additionalProperties: true } as const;
const openObject = { type: "object", additionalProperties: true } as const;

const openObjectArray = (description: string) =>
  ({
    type: "array",
    items: openObject,
    description,
  }) as const;

function coordinationAction<const Id extends string, const Schema, const Input>(input: {
  id: Id;
  title: string;
  description: string;
  order: number;
  write: boolean;
  schema: Schema;
  example: Input;
}) {
  const modes = input.write
    ? (["standard"] as const)
    : (["standard", "ask", "planning", "skill_test"] as const);
  return {
    id: input.id,
    canonical: {
      operationId: input.id,
      surfaces: ["live"],
      placement: "optional_agent_tool",
      optionalGroup: "discovery",
      requiredClaims: [],
      taskModes: modes,
      sideEffectClass: input.write ? "company_write" : "read",
      idempotency: "none",
      disabledByDefault: false,
      realBindingStatus: "live_codex",
      realServiceBinding: binding,
      prpEvidence: input.write
        ? "Authenticated workflow coordination routes with company/database permission checks and activity logging."
        : "Authenticated workflow coordination routes enforcing company and database read permissions.",
      prpBindingStatus: "bound",
      legacyAliases: [],
    },
    documentation: { title: input.title, description: input.description, note: null },
    examples: {
      call: { operationId: input.id, input: input.example },
      scenarioCall: null,
      success: { ok: true, operationId: input.id, result: {} },
    },
    live: {
      order: input.order,
      descriptor: {
        schema: "paperclip.semantic-tool.v1",
        operationId: input.id,
        version: 1,
        title: input.title,
        description: input.description,
        exposure: "optional",
        requiredClaims: [],
        allowedModes: modes,
        inputSchema: input.schema,
        outputSchema,
      },
    },
    scenario: null,
  } as const;
}

export const upsertRequirementAction = coordinationAction({
  id: "upsert_requirement",
  title: "Upsert workflow requirement",
  order: 107,
  write: true,
  description: "Create or update a workflow Requirement and optional database auto-attach rule.",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      requirementId: { type: "string" },
      key: { type: "string", description: "Stable lowercase kebab/snake key (e.g. brief-signoff)." },
      title: { type: "string" },
      kind: { type: "string", enum: ["existence", "state", "quantity", "quality", "temporal"] },
      strength: { type: "string", enum: ["required", "expected", "optional"] },
      scope: { type: "string", enum: ["reusable", "record_local"] },
      responsibilityId: { type: ["string", "null"] },
      database: { type: ["string", "null"], description: "Owner database slash-path or UUID." },
      localRecordId: { type: ["string", "null"] },
      description: { type: ["string", "null"] },
      blocksWhenCel: { type: ["string", "null"] },
      predicate: { type: ["object", "null"], additionalProperties: true },
      reviewConfig: { type: ["object", "null"], additionalProperties: true },
      autoAttach: { type: ["object", "null"], additionalProperties: true },
      archived: { type: "boolean" },
    },
  },
  example: {
    key: "brief-signoff",
    title: "Messaging brief sign-off",
    kind: "quality",
    strength: "required",
    database: "marketing/campaigns",
    blocksWhenCel: 'r.props.status in ["in_production", "published"]',
    reviewConfig: {
      reviewerKind: "human",
      invalidateOnChange: { body: true },
    },
    autoAttach: { appliesWhenCel: "true" },
  },
});

export const setRecordRequirementsAction = coordinationAction({
  id: "set_record_requirements",
  title: "Manage record requirements and reviews",
  order: 108,
  write: true,
  description: "Attach or update record requirements, lock scope, request review, or decide review.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["record"],
    properties: {
      record: { type: "string" },
      database: { type: "string" },
      mode: { type: "string", enum: ["merge", "replace"] },
      items: openObjectArray("Entries: { requirementId?, requirementKey?, scopeFinalized?, overrideOutcome?, resolutionReason?, detach? }."),
      requestReview: openObject,
      reviewDecision: openObject,
    },
  },
  example: {
    database: "marketing/campaigns",
    record: "slack-in-paperclip",
    requestReview: { requirementKeys: ["brief-signoff"], note: "Messaging brief ready for human sign-off." },
  },
});

export const inspectWorkFrontierAction = coordinationAction({
  id: "inspect_work_frontier",
  title: "Inspect executable work frontier",
  order: 109,
  write: false,
  description: "Inspect frontier requirements, pending reviews, tasks, and convergence.",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      responsibilityId: { type: "string" },
      database: { type: "string" },
      recordId: { type: "string" },
      depth: { type: ["integer", "string"] },
    },
  },
  example: { database: "marketing/campaigns", depth: 1 },
});

export const createCoordinatedTasksAction = coordinationAction({
  id: "create_coordinated_tasks",
  title: "Create coordinated tasks",
  order: 110,
  write: true,
  description: "Batch-create tasks linked to records, requirements, and local DAG keys.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["tasks"],
    properties: {
      tasks: openObjectArray("Tasks: each { key?, title, description?, assigneeAgentId?, projectId?, responsibilityId?, parentId?, priority?, status?, records?: [{ recordId, relationship? }], fulfillsRecordRequirementIds?, blockedByRecordRequirementIds?, blockedByIssueIds?, blockedByKeys?, dedupeOnOpenFulfillment? }."),
    },
  },
  example: {
    tasks: [
      {
        key: "draft-post",
        title: "Draft launch post",
        records: [{ recordId: "00000000-0000-4000-8000-000000000010", relationship: "work" }],
      },
    ],
  },
});

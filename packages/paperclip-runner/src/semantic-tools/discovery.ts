import { CAPABILITY_SEMANTIC_TOOL_CATALOG } from "./catalog.js";
import { decideCapabilitySemanticAuthorization } from "./policy.js";
import type {
  CapabilitySemanticOperationId,
  CapabilitySemanticPolicyContext,
  CapabilitySemanticToolDefinition,
  CapabilitySemanticToolDescriptor,
} from "./types.js";

export type CapabilityToolExposureMode = "eager" | "lazy";

export interface CapabilityDiscoveryResult {
  readonly schema: "paperclip.capability-discovery.v1";
  readonly query: string;
  readonly namespace: string | null;
  readonly operations: readonly CapabilitySemanticToolDefinition[];
  readonly truncated: boolean;
}

const MAX_DISCOVERY_RESULTS = 10;

const NAMESPACE: Readonly<Record<CapabilitySemanticOperationId, string>> = Object.freeze({
  set_task_title: "active_task",
  send_chat_message: "active_task",
  set_task_monitor: "continuation",
  schedule_timer: "continuation",
  list_task_timers: "continuation",
  cancel_task_timer: "continuation",
  search_api: "api_fallback",
  call_api: "api_fallback",
  get_task_context: "active_task", get_task_history: "active_task",
  list_documents: "documents", read_document: "documents", list_document_revisions: "documents",
  report_progress: "active_task", answer_status_question: "active_task", write_document: "documents",
  request_human_input: "documents", register_deliverable: "documents", finish_task: "active_task",
  block_task: "active_task", request_review: "active_task", search_tasks: "discovery",
  list_agents: "discovery", get_agent: "discovery",
  read_agent_instructions: "agent_instructions",
  update_agent_instructions: "agent_instructions",
  get_agent_instruction_history: "agent_instructions",
  restore_agent_instructions: "agent_instructions",
 create_skill: "skills", update_skill: "skills", create_task: "delegation", get_workspace: "workspace", list_workspaces: "workspace", select_workspace: "workspace", prepare_repository: "workspace", create_project: "projects", list_project_repositories: "projects", list_projects: "projects",
  list_responsibilities: "responsibilities", get_responsibility: "responsibilities", find_responsibilities_for: "responsibilities",
  create_area: "responsibilities", update_area: "responsibilities", delete_area: "responsibilities",
  create_responsibility: "responsibilities", update_responsibility: "responsibilities", delete_responsibility: "responsibilities",
  file_under_responsibility: "responsibilities", remove_from_responsibility: "responsibilities",
  list_routines: "routines", update_routine: "routines",
  search_routine_templates: "routines", get_routine_template: "routines", recommend_routine_template: "routines", create_routine_template: "routines",
  update_skill_details: "skills",
  list_record_databases: "records", get_record_database: "records",
  create_record_database: "records", update_record_database: "records",
  query_records: "records", get_record: "records",
  upsert_record: "records", update_record: "records",
  attach_record_file: "records",
  upsert_requirement: "records", set_record_requirements: "records",
  inspect_work_frontier: "records", create_coordinated_tasks: "delegation",
  set_dependencies: "delegation", reassign_task: "delegation", list_approvals: "governance", get_approval: "governance",
  get_approval_context: "governance", request_approval: "governance",
  decide_approval: "governance", comment_on_approval: "governance",
  get_workspace_runtime: "workspace", control_workspace_service: "workspace",
  schedule_wake: "continuation", generic_api_request: "test_infrastructure",
  submit_complaint: "feedback", submit_suggestion: "feedback",
});

export const CAPABILITY_DISCOVERY_NAMESPACES = Object.freeze([
  { name: "api_fallback", description: "API escape hatch for work unsupported by available dedicated tools." },
  { name: "discovery", description: "Find company tasks and agents." },
  { name: "records", description: "Create, inspect, query, upsert, link, and attach files to company Record Databases." },
  { name: "delegation", description: "Task assignment, parentage, and dependencies." },
  { name: "governance", description: "Read, request, discuss, and decide approvals." },
  { name: "workspace", description: "Inspect task files, prepare repositories, select workspaces, and control workspace services." },
  { name: "continuation", description: "Schedule a bounded continuation wake." },
  { name: "feedback", description: "Submit internal complaints and improvement suggestions." },
]);

export const CAPABILITY_DISCOVERY_GATEWAY_DEFINITIONS = Object.freeze([{
  name: "discover_capabilities",
  title: "Discover optional capabilities",
  description: `Search authorized optional Paperclip capabilities. Namespaces: ${CAPABILITY_DISCOVERY_NAMESPACES.map((item) => `${item.name} (${item.description})`).join("; ")}`,
  inputSchema: {
    type: "object", properties: {
      query: { type: "string", minLength: 1, maxLength: 500 },
      namespace: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: MAX_DISCOVERY_RESULTS },
    }, required: ["query"], additionalProperties: false,
  },
  outputSchema: {
    type: "object", properties: {
      schema: { const: "paperclip.capability-discovery.v1" },
      query: { type: "string" }, namespace: { type: ["string", "null"] },
      operations: { type: "array", items: { type: "object", additionalProperties: true } },
      truncated: { type: "boolean" },
    }, required: ["schema", "query", "namespace", "operations", "truncated"], additionalProperties: false,
  },
}, {
  name: "invoke_discovered_capability",
  title: "Invoke a discovered capability",
  description: "Invoke one optional Paperclip operation returned by discover_capabilities. Authority is rechecked at invocation.",
  inputSchema: {
    type: "object", properties: {
      operationId: { type: "string" }, input: { type: "object", additionalProperties: true },
    }, required: ["operationId", "input"], additionalProperties: false,
  },
  outputSchema: {
    type: "object", properties: {
      success: { type: "boolean" },
      contentItems: { type: "array", items: { type: "object", additionalProperties: true } },
    }, required: ["success", "contentItems"], additionalProperties: false,
  },
}] as const);

export function capabilityToolNamespace(operationId: CapabilitySemanticOperationId): string {
  return NAMESPACE[operationId];
}

export function alwaysCapabilityDefinitions(): readonly CapabilitySemanticToolDefinition[] {
  return CAPABILITY_SEMANTIC_TOOL_CATALOG.filter((item) => item.exposure === "always").map(toDefinition);
}

export function discoverCapabilityDefinitions(
  query: string,
  context: CapabilitySemanticPolicyContext,
  options: { namespace?: string; limit?: number } = {},
): CapabilityDiscoveryResult {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) throw new Error("discovery_query_empty");
  const limit = Math.max(
    1,
    Math.min(options.limit ?? 5, MAX_DISCOVERY_RESULTS),
  );
  const tokens = normalized.split(/[^a-z0-9]+/).filter((token) => token.length > 1);
  const permitted = CAPABILITY_SEMANTIC_TOOL_CATALOG
    .filter((descriptor) => descriptor.exposure === "optional")
    // Retain dispatch support for pre-upgrade sessions, but do not advertise
    // revision history/restore as a capability of current agent directories.
    .filter((descriptor) => descriptor.operationId !== "get_agent_instruction_history" && descriptor.operationId !== "restore_agent_instructions")
    .filter((descriptor) => options.namespace === undefined || capabilityToolNamespace(descriptor.operationId) === options.namespace)
    .filter((descriptor) => decideCapabilitySemanticAuthorization(descriptor, context, "exposure").allowed)
    .map((descriptor) => ({ descriptor, score: score(descriptor, tokens, normalized) }))
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score || left.descriptor.operationId.localeCompare(right.descriptor.operationId));
  return Object.freeze({
    schema: "paperclip.capability-discovery.v1",
    query,
    namespace: options.namespace ?? null,
    operations: Object.freeze(permitted.slice(0, limit).map(({ descriptor }) => toDefinition(descriptor))),
    truncated: permitted.length > limit,
  });
}

function score(descriptor: CapabilitySemanticToolDescriptor, tokens: readonly string[], query: string): number {
  const namespace = capabilityToolNamespace(descriptor.operationId);
  const id = descriptor.operationId.toLowerCase();
  const haystack = `${id} ${descriptor.title} ${descriptor.description} ${namespace}`.toLowerCase();
  let value = id === query ? 100 : namespace === query ? 50 : 0;
  for (const token of tokens) {
    if (id.includes(token)) value += 12;
    if (namespace.includes(token)) value += 8;
    if (haystack.includes(token)) value += 3;
  }
  return value;
}

function toDefinition(descriptor: CapabilitySemanticToolDescriptor): CapabilitySemanticToolDefinition {
  return {
    name: descriptor.operationId, description: descriptor.description,
    inputSchema: descriptor.inputSchema, outputSchema: descriptor.outputSchema,
    annotations: {
      semanticContract: descriptor.schema, operationId: descriptor.operationId,
      version: descriptor.version, exposure: descriptor.exposure,
      requiredClaims: descriptor.requiredClaims,
    },
  };
}

import { listAgentsAction } from "../protocol-actions/list-agents.js";
import { getTaskHistoryAction } from "../protocol-actions/get-task-history.js";
import { createTaskKvLabelsSchema } from "../protocol-actions/create-task.js";
import { taskDocumentKeySchema } from "../protocol-actions/task-document-key-schema.js";
import { getWorkspaceAction } from "../protocol-actions/get-workspace.js";
import { listWorkspacesAction } from "../protocol-actions/list-workspaces.js";
import { selectWorkspaceAction } from "../protocol-actions/select-workspace.js";
import { prepareRepositoryAction } from "../protocol-actions/prepare-repository.js";
import { setTaskMonitorInputSchema } from "../protocol-actions/set-task-monitor.js";
import {
  cancelTaskTimerInputSchema,
  listTaskTimersInputSchema,
  scheduleTimerInputSchema,
} from "../protocol-actions/task-timers.js";
import { listProjectsDescription, listProjectsInputSchema } from "../protocol-actions/list-projects.js";
import { setTaskTitleAction } from "../protocol-actions/set-task-title.js";
import { sendChatMessageAction } from "../protocol-actions/send-chat-message.js";
import { reassignTaskAction } from "../protocol-actions/reassign-task.js";
import { listRoutinesAction } from "../protocol-actions/list-routines.js";
import { updateRoutineAction } from "../protocol-actions/update-routine.js";
import { searchRoutineTemplatesAction } from "../protocol-actions/search-routine-templates.js";
import { getRoutineTemplateAction } from "../protocol-actions/get-routine-template.js";
import { recommendRoutineTemplateAction } from "../protocol-actions/recommend-routine-template.js";
import { createRoutineTemplateAction } from "../protocol-actions/create-routine-template.js";
import { updateSkillDetailsAction } from "../protocol-actions/update-skill-details.js";
import {
  createAreaAction, createResponsibilityAction, deleteAreaAction, deleteResponsibilityAction, fileUnderResponsibilityAction,
  findResponsibilitiesForAction, getResponsibilityAction, listResponsibilitiesAction, removeFromResponsibilityAction,
  updateAreaAction, updateResponsibilityAction,
} from "../protocol-actions/responsibilities.js";
import {
  attachRecordFileAction, createRecordDatabaseAction, getRecordAction, getRecordDatabaseAction,
  listRecordDatabasesAction, queryRecordsAction, updateRecordAction,
  updateRecordDatabaseAction, upsertRecordAction,
} from "../protocol-actions/records.js";
import type {
  PaperclipJsonSchema,
  PaperclipSemanticActionDescriptor,
  PaperclipSemanticActionId,
  PaperclipSemanticActionMode,
} from "./semantic-action-types.js";
import { createSkillAction } from "../protocol-actions/create-skill.js";
import { searchApiAction } from "../protocol-actions/search-api.js";
import { callApiAction } from "../protocol-actions/call-api.js";
import { finishTaskAction } from "../protocol-actions/finish-task.js";
import { getTaskContextAction } from "../protocol-actions/get-task-context.js";
import { projectIconSchema, projectRepositoryUrlSchema } from "../protocol-actions/create-project.js";
import {
  REQUEST_HUMAN_INPUT_PROMPT_MAX_LENGTH,
  REQUEST_HUMAN_INPUT_TITLE_MAX_LENGTH,
} from "../protocol-actions/request-human-input.js";

const ALL_MODES = ["standard", "ask", "planning", "skill_test"] as const;
const WORK_MODES = ["standard", "planning", "skill_test"] as const;
const STANDARD_MODE = ["standard", "skill_test"] as const;

const text = (
  description: string,
  maxLength = 20_000,
): PaperclipJsonSchema => ({
  type: "string",
  description,
  minLength: 1,
  maxLength,
});

const nullableText = (
  description: string,
  maxLength = 20_000,
): PaperclipJsonSchema => ({
  type: ["string", "null"],
  description,
  maxLength,
});

const stringArray = (description: string): PaperclipJsonSchema => ({
  type: "array",
  description,
  items: { type: "string", minLength: 1 },
  maxItems: 200,
  uniqueItems: true,
});

const object = (
  properties: Readonly<Record<string, PaperclipJsonSchema>> = {},
  required: readonly string[] = [],
): PaperclipJsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const openObject: PaperclipJsonSchema = {
  type: "object",
  additionalProperties: true,
};
const idempotency = {
  idempotencyKey: text("Caller-stable retry key.", 240),
} as const;
const operationReceipt = object(
  {
    commandId: text("Stable command identifier.", 200),
    disposition: { enum: ["applied", "duplicate"] },
    stateRevision: { type: "integer", minimum: 0 },
    entityRefs: stringArray("Entities affected by the operation."),
    scheduledWakeIds: stringArray(
      "Wake identifiers scheduled by the operation.",
    ),
  },
  [
    "commandId",
    "disposition",
    "stateRevision",
    "entityRefs",
    "scheduledWakeIds",
  ],
);

interface DescriptorInput {
  readonly operationId: PaperclipSemanticActionId;
  readonly title: string;
  readonly description: string;
  readonly placement?: "always" | "optional";
  readonly effect?: "read" | "write" | "governance";
  readonly requiredClaims?: readonly string[];
  readonly allowedModes?: readonly PaperclipSemanticActionMode[];
  readonly allowedRoles?: readonly string[];
  readonly inputSchema?: PaperclipJsonSchema;
  readonly outputSchema?: PaperclipJsonSchema;
}

function descriptor(input: DescriptorInput): PaperclipSemanticActionDescriptor {
  return {
    schema: "paperclip.semantic-action.v1",
    operationId: input.operationId,
    version: 1,
    title: input.title,
    description: input.description,
    placement: input.placement ?? "always",
    effect: input.effect ?? "read",
    requiredClaims: input.requiredClaims ?? [],
    allowedModes: input.allowedModes ?? ALL_MODES,
    ...(input.allowedRoles === undefined
      ? {}
      : { allowedRoles: input.allowedRoles }),
    inputSchema: input.inputSchema ?? object(),
    outputSchema: input.outputSchema ?? openObject,
  };
}

const descriptors: readonly PaperclipSemanticActionDescriptor[] = [
  descriptor({ ...createSkillAction.live.descriptor, placement: "optional", effect: "write" }),
  ...[searchApiAction, callApiAction].map(action => descriptor({
    operationId: action.id,
    title: action.live.descriptor.title,
    description: action.live.descriptor.description,
    placement: "optional",
    effect: action.id === "search_api" ? "read" : "write",
    requiredClaims: action.live.descriptor.requiredClaims,
    allowedModes: action.live.descriptor.allowedModes,
    inputSchema: action.live.descriptor.inputSchema,
    outputSchema: action.live.descriptor.outputSchema,
  })),
  descriptor({
    operationId: "get_task_context",
    title: "Get active task context",
    description: getTaskContextAction.live.descriptor.description,
    inputSchema: getTaskContextAction.live.descriptor.inputSchema,
  }),
  descriptor({
    operationId: "get_task_history",
    title: "Get active task history",
    description: getTaskHistoryAction.live.descriptor.description,
    inputSchema: object({
      limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    }),
  }),
  descriptor({
    operationId: "list_documents",
    title: "List task documents",
    description: "List revisioned documents on the active task.",
  }),
  descriptor({
    operationId: "read_document",
    title: "Read task document",
    description: "Read the current revision of one active-task document.",
    inputSchema: object({ key: taskDocumentKeySchema }, [
      "key",
    ]),
  }),
  descriptor({
    operationId: "list_document_revisions",
    title: "List document revisions",
    description: "Read bounded revision history for one active-task document.",
    inputSchema: object(
      {
        key: taskDocumentKeySchema,
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      ["key"],
    ),
  }),
  descriptor({
    operationId: "set_task_title",
    title: "Set task title",
    description: setTaskTitleAction.documentation.description,
    effect: "write",
    placement: "optional",
    inputSchema: setTaskTitleAction.live.descriptor.inputSchema,
    outputSchema: openObject,
  }),
  descriptor({
    operationId: "report_progress",
    title: "Report durable progress",
    description: "Append a durable progress comment to the active task.",
    effect: "write",
    inputSchema: object(
      {
        ...idempotency,
        body: text("Multiline progress update. Fenced ```json schema=<name>@<version> blocks in body are automatically extracted and validated against company and built-in JSON schemas."),
        kvLabels: {
          type: "array",
          description: "Optional key-value metadata attached to the progress comment (max 64 entries). Keys must match ^[a-z0-9][a-z0-9_.-]{0,63}$ and cannot start with 'paperclip.'.",
          maxItems: 64,
          items: object(
            {
              key: { type: "string", pattern: "^[a-z0-9][a-z0-9_.-]{0,63}$", minLength: 1, maxLength: 64 },
              value: { type: "string", minLength: 1, maxLength: 256 },
            },
            ["key", "value"],
          ),
        },
        schemaBlocks: {
          type: "array",
          description: "Optional structured <name>@<version> blocks validated against company or built-in JSON schemas.",
          maxItems: 64,
          items: object(
            {
              schema: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,63}$", minLength: 1, maxLength: 64, description: "Schema name without @version (for example 'test-report')." },
              version: { type: "integer", minimum: 1, description: "Positive integer schema version (for example 1)." },
              dataJson: { type: "string", minLength: 2, maxLength: 65_536, description: "JSON-encoded object matching the schema." },
            },
            ["schema", "version", "dataJson"],
          ),
        },
      },
      ["idempotencyKey", "body"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "send_chat_message", title: "Send message to your chat",
    description: sendChatMessageAction.documentation.description, effect: "write",
    allowedModes: ["standard"], inputSchema: sendChatMessageAction.live.descriptor.inputSchema,
    outputSchema: openObject,
  }),
  descriptor({
    operationId: "answer_status_question",
    title: "Answer status question",
    description:
      "Append an answer to a status-only wake without changing task disposition.",
    effect: "write",
    inputSchema: object(
      { ...idempotency, body: text("Concise status answer.") },
      ["idempotencyKey", "body"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "write_document",
    title: "Write revisioned document",
    description:
      "Create or update an active-task document with optimistic revision safety.",
    effect: "write",
    allowedModes: WORK_MODES,
    inputSchema: object(
      {
        ...idempotency,
        key: taskDocumentKeySchema,
        title: text("Document title.", 300),
        body: text("Markdown document body.", 200_000),
        baseRevisionId: nullableText(
          "Current revision id, or null when creating.",
          240,
        ),
        changeSummary: nullableText("Optional revision summary."),
      },
      ["idempotencyKey", "key", "title", "body", "baseRevisionId"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "request_human_input",
    title: "Request structured human input",
    description:
      "Create a typed, durable interaction on the active task. Always include Markdown links to any Paperclip Records (using their returned `href`), documents, issues, PRs, or URLs the human needs to inspect before deciding — never reference artifacts by name alone. Embed `![alt](url)` image previews when asking the human to compare or approve visual assets.",
    effect: "write",
    allowedModes: ALL_MODES,
    inputSchema: object(
      {
        ...idempotency,
        interactionKind: {
          enum: [
            "confirmation",
            "checkbox",
            "questions",
            "suggest_tasks",
            "item_verdicts",
          ],
        },
        title: text("Interaction card title.", REQUEST_HUMAN_INPUT_TITLE_MAX_LENGTH),
        prompt: text(
          "Question or decision prompt (supports Markdown links, issue refs, and inline image previews).",
          REQUEST_HUMAN_INPUT_PROMPT_MAX_LENGTH,
        ),
        payload: openObject,
        resolverPolicy: { const: "human_only", description: 'Optionally require an authenticated human response for confirmations, checkboxes, or item_verdicts. Disallowed for interactionKind "questions" (omit resolverPolicy for questions).' },
        targetRevisionId: nullableText(
          "Optional bound document revision.",
          240,
        ),
        continuationPolicy: {
          enum: ["none", "wake_assignee", "wake_assignee_on_accept"],
        },
      },
      [
        "idempotencyKey",
        "interactionKind",
        "title",
        "prompt",
        "continuationPolicy",
      ],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "register_deliverable",
    title: "Register inspectable deliverable",
    description:
      "Register attachment metadata and its work product without returning bytes or credentials.",
    effect: "write",
    allowedModes: WORK_MODES,
    inputSchema: object(
      {
        ...idempotency,
        filename: text("Display filename.", 500),
        contentType: text("Media type.", 200),
        byteSize: { type: "integer", minimum: 0, maximum: 100_000_000 },
        sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
        contentRef: text("Opaque content reference.", 2_000),
        title: text("Work-product title.", 500),
      },
      [
        "idempotencyKey",
        "filename",
        "contentType",
        "byteSize",
        "sha256",
        "contentRef",
        "title",
      ],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "finish_task",
    title: "Finish active task",
    description: finishTaskAction.live.descriptor.description,
    effect: "write",
    allowedModes: STANDARD_MODE,
    inputSchema: finishTaskAction.live.descriptor.inputSchema,
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "block_task",
    title: "Block active task",
    description:
      "Block the active task with a durable reason and optional first-class dependencies.",
    effect: "write",
    allowedModes: STANDARD_MODE,
    inputSchema: object(
      {
        ...idempotency,
        reason: text("Block reason."),
        blockedByTaskIds: stringArray("Task identifiers that block this task."),
      },
      ["idempotencyKey", "reason"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "request_review",
    title: "Request task review",
    description: "Move the active task to review with a durable summary.",
    effect: "write",
    allowedModes: STANDARD_MODE,
    inputSchema: object(
      { ...idempotency, summary: text("Review handoff summary.") },
      ["idempotencyKey", "summary"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "list_agents",
    title: "List company agents",
    description: listAgentsAction.live.descriptor.description,
    placement: "optional",
    requiredClaims: ["discovery:agents:read"],
  }),
  descriptor({
    operationId: "hire_agent",
    title: "Hire a native agent",
    description:
      "Create one native Paperclip Runner teammate for the current company and task. The new agent reports to you, inherits your native runtime, and receives no provider, adapter, environment, or credential configuration from the tool. Reuse an existing teammate when appropriate and follow any approval returned by the API.",
    placement: "optional",
    effect: "write",
    requiredClaims: ["delegation:agents:create"],
    allowedModes: STANDARD_MODE,
    inputSchema: object(
      {
        name: text("Name for the new teammate.", 200),
        role: {
          enum: ["ceo", "cto", "cmo", "cfo", "security", "engineer", "designer", "pm", "qa", "devops", "researcher", "general"],
          default: "general",
        },
        title: nullableText("Optional teammate title.", 300),
        capabilities: nullableText("Optional concise capability summary.", 2_000),
        instructions: nullableText("Optional persona or task instructions.", 20_000),
      },
      ["name"],
    ),
    outputSchema: openObject,
  }),
  descriptor({
    operationId: "get_agent",
    title: "Get company agent",
    description: "Read one redacted actor profile in the run company.",
    placement: "optional",
    requiredClaims: ["discovery:agents:read"],
    inputSchema: object({ actorId: text("Actor identifier.", 200) }, [
      "actorId",
    ]),
  }),
  descriptor({
    operationId: "search_tasks",
    title: "Search company tasks",
    description: "Search tasks by text and status within the run company.",
    placement: "optional",
    requiredClaims: ["discovery:tasks:read"],
    inputSchema: object({
      query: { type: "string", maxLength: 500 },
      statuses: {
        type: "array",
        items: {
          enum: [
            "backlog",
            "todo",
            "in_progress",
            "in_review",
            "done",
            "blocked",
            "cancelled",
          ],
        },
        maxItems: 7,
        uniqueItems: true,
      },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      cursor: {
        type: "string",
        pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
        description: "The nextCursor from the previous page. Keep query, statuses, labelFilter, and channel unchanged. Omit for the first page.",
      },
      labelFilter: {
        type: "string",
        minLength: 1,
        maxLength: 256,
        description: "Optional task label filter: 'key=value', 'key=v1|v2', or 'key' (exists on kvLabels or tag labels).",
      },
      channel: {
        type: "string",
        minLength: 1,
        maxLength: 140,
        description: "Optional channel path (for example 'build/auth'), subtree prefix ('build/*' or 'build/'), or channel UUID.",
      },
    }),
  }),
  descriptor({
    operationId: "list_approvals",
    title: "List approvals",
    description: "List approvals in the run company.",
    placement: "optional",
    effect: "governance",
    requiredClaims: ["governance:approvals:read"],
  }),
  descriptor({
    operationId: "get_approval",
    title: "Get approval",
    description: "Read one approval without protected data.",
    placement: "optional",
    effect: "governance",
    requiredClaims: ["governance:approvals:read"],
    inputSchema: object({ approvalId: text("Approval identifier.", 200) }, [
      "approvalId",
    ]),
  }),
  descriptor({
    operationId: "get_approval_context",
    title: "Get approval context",
    description: "Read one approval, its comments, and linked tasks.",
    placement: "optional",
    effect: "governance",
    requiredClaims: ["governance:approvals:read"],
    inputSchema: object({ approvalId: text("Approval identifier.", 200) }, [
      "approvalId",
    ]),
  }),
  descriptor({
    operationId: "get_workspace_runtime",
    title: "Get workspace runtime",
    description: "Read active-task workspace services.",
    placement: "optional",
    requiredClaims: ["workspace:read"],
  }),
  descriptor({
    operationId: "control_workspace_service",
    title: "Control workspace service",
    description: "Start or stop one active-task workspace service.",
    placement: "optional",
    effect: "write",
    requiredClaims: ["workspace:control"],
    allowedModes: STANDARD_MODE,
    inputSchema: object(
      {
        ...idempotency,
        serviceId: text("Workspace service identifier.", 200),
        action: { enum: ["start", "stop"] },
      },
      ["idempotencyKey", "serviceId", "action"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    ...reassignTaskAction.live.descriptor, placement: "optional", effect: "write",
  }),
  descriptor({
    operationId: "set_dependencies",
    title: "Set task dependencies",
    description: "Replace the active task's first-class blocker set.",
    placement: "optional",
    effect: "write",
    requiredClaims: ["dependencies:write"],
    allowedModes: STANDARD_MODE,
    inputSchema: object(
      {
        ...idempotency,
        blockedByTaskIds: stringArray("Replacement blocker task identifiers."),
      },
      ["idempotencyKey", "blockedByTaskIds"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({ ...getWorkspaceAction.live.descriptor, placement: "optional" }),
  descriptor({ ...listWorkspacesAction.live.descriptor, placement: "optional" }),
  descriptor({ ...selectWorkspaceAction.live.descriptor, placement: "optional" }),
  descriptor({ ...prepareRepositoryAction.live.descriptor, placement: "optional" }),
  descriptor({
    operationId: "list_projects",
    title: "List projects",
    requiredClaims: ["discovery:projects:read"],
    description: listProjectsDescription,
    placement: "optional",
    inputSchema: listProjectsInputSchema,
  }),
  descriptor({
    operationId: "list_project_repositories",
    title: "List available repositories",
    description: "List authorized repositories with stable IDs and names. Consider appropriate repositories before creating a project; never invent IDs.",
    placement: "optional",
    inputSchema: object({}),
  }),
  ...[
    listResponsibilitiesAction, getResponsibilityAction, findResponsibilitiesForAction,
    createAreaAction, updateAreaAction, deleteAreaAction,
    createResponsibilityAction, updateResponsibilityAction, deleteResponsibilityAction,
    fileUnderResponsibilityAction, removeFromResponsibilityAction,
    listRoutinesAction, updateRoutineAction,
    searchRoutineTemplatesAction, getRoutineTemplateAction, recommendRoutineTemplateAction, createRoutineTemplateAction,
    updateSkillDetailsAction,
    listRecordDatabasesAction, getRecordDatabaseAction, createRecordDatabaseAction, updateRecordDatabaseAction,
    queryRecordsAction, getRecordAction, upsertRecordAction, updateRecordAction,
    attachRecordFileAction,
  ].map((action) => descriptor({
    operationId: action.id,
    title: action.documentation.title,
    description: action.documentation.description,
    placement: "optional",
    effect: action.canonical.sideEffectClass === "read" ? "read" : "write",
    requiredClaims: action.live.descriptor.requiredClaims,
    allowedModes: action.live.descriptor.allowedModes,
    inputSchema: action.live.descriptor.inputSchema,
    outputSchema: openObject,
  })),
  descriptor({
    operationId: "create_project",
    title: "Create project",
    description: "Create a project after considering existing projects and available repositories. repositoryIds and repositoryUrls accept multiple existing repositories. Use HTTPS GitHub repositoryUrls when an accessible repo is not in the catalog; this registers project repositories, not remote GitHub repositories. Non-code projects may omit repositories. Cannot combine repositoryIds/repositoryUrls with workspace. Reuse the idempotency key on retries.",
    placement: "optional", effect: "write", allowedModes: STANDARD_MODE,
    inputSchema: object({
      ...idempotency, name: text("Project name.", 500), description: nullableText("Project outcome and context."),
      repositoryIds: stringArray("Authorized repository IDs from list_project_repositories; may contain multiple repositories."),
      repositoryUrls: {
        type: "array", items: projectRepositoryUrlSchema, maxItems: 100, uniqueItems: true,
        description: "Existing HTTPS GitHub repository URLs, including repos absent from the catalog.",
      },
      workspace: openObject, status: { enum: ["backlog", "planned", "in_progress", "completed", "cancelled"] },
      goalId: nullableText("Goal ID."), goalIds: stringArray("Goal IDs."), leadAgentId: nullableText("Lead agent ID."),
      targetDate: nullableText("Target date."), color: nullableText("Project color."), icon: projectIconSchema,
      env: openObject, executionWorkspacePolicy: openObject, archivedAt: nullableText("Archive timestamp."),
    }, ["idempotencyKey", "name"]),
    outputSchema: openObject,
  }),
  descriptor({
    operationId: "create_task",
    title: "Create task",
    description: "Create a task. When the user names an existing teammate or project, resolve their IDs with list_agents or list_projects and set assigneeActorId or projectId in this creation call. A todo task can start its assignee immediately; creating it for yourself and reassigning later can start the wrong agent. Persist initialPlan before execution. Use backlog to save or plan without starting work; backlog tasks never wake an agent. Omitted status means todo, subject to blockers. Include required inputs and constraints in self-contained task instructions.",
    placement: "optional",
    effect: "write",
    requiredClaims: ["delegation:tasks:create"],
    allowedModes: STANDARD_MODE,
    inputSchema: object(
      {
        ...idempotency,
        title: text("Task title.", 500),
        projectId: nullableText("Project ID from list_projects. Set the requested project in this creation call so the task does not inherit a different project."),
        initialPlan: nullableText("Remaining execution steps to persist as the task plan. Exclude completed planning, approval, and handoff steps; cite the source plan revision and approval. A copied plan is not a new approval gate."),
        description: nullableText("Task description."),
        requiredQualityReview: object({
          version: { const: 1 },
          deliverables: { type: "array", minItems: 1, maxItems: 10, items: object({ key: text("Stable output key, e.g. copy or visual.", 80), label: text("Human-readable output name.", 120) }, ["key", "label"]) },
        }, ["version", "deliverables"]),
        assigneeActorId: nullableText("Existing company agent ID from list_agents. Set the requested teammate here during creation. Omit or use null to assign the current agent; a todo task can start that agent before a later reassignment. Mutually exclusive with assigneeUserId.", 200),
        assigneeUserId: nullableText("Company person ID from list_people. Mutually exclusive with assigneeActorId.", 200),
        status: { enum: ["backlog", "todo"], description: "Initial status. Use backlog to save work without execution. Defaults to todo (blocked when dependencies are unresolved)." },
        priority: { enum: ["critical", "high", "medium", "low"] },
        blockedByTaskIds: stringArray("Initial blocker task identifiers."),
        kvLabels: createTaskKvLabelsSchema,
        resultSchemaRef: {
          type: ["string", "null"],
          pattern: "^[a-z0-9][a-z0-9_-]{0,63}@[1-9][0-9]*$",
          maxLength: 80,
          description: "Optional required completion schema reference (<name>@<version>, for example 'test-report@1').",
        },
        channel: {
          type: ["string", "null"],
          minLength: 1,
          maxLength: 140,
          description: "Optional channel path (for example 'build/auth') or channel UUID.",
        },
        model: {
          type: ["string", "null"],
          minLength: 1,
          maxLength: 256,
          description: "Optional explicit model ID override for this task (for example 'claude-fable-4-7', 'gpt-6-astra', or 'gemini-4-carbon-high').",
        },
        modelTier: {
          type: ["string", "null"],
          enum: ["default", "frontier", null],
          description: "Optional semantic model tier for this task. Use 'frontier' to run the assignee on its highest-capability available model and reasoning effort without hardcoding a model ID.",
        },
        reasoningEffort: {
          type: ["string", "null"],
          enum: ["low", "medium", "high", "xhigh", "max", "ultra", null],
          description: "Optional reasoning/thinking effort override for this task.",
        },
      },
      ["idempotencyKey", "title"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "request_approval",
    title: "Request approval",
    description: "Create a governed approval and waiting posture.",
    placement: "optional",
    effect: "governance",
    requiredClaims: ["governance:approvals:request"],
    allowedModes: STANDARD_MODE,
    inputSchema: object(
      {
        ...idempotency,
        approvalType: text("Stable approval type.", 200),
        payload: openObject,
      },
      ["idempotencyKey", "approvalType", "payload"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "decide_approval",
    title: "Decide approval",
    description: "Decide an approval as an explicitly authorized approver.",
    placement: "optional",
    effect: "governance",
    requiredClaims: ["governance:approvals:decide"],
    allowedRoles: ["board", "approver", "security"],
    allowedModes: STANDARD_MODE,
    inputSchema: object(
      {
        ...idempotency,
        approvalId: text("Approval identifier.", 200),
        decision: { enum: ["approved", "rejected", "cancelled"] },
        note: text("Decision note."),
      },
      ["idempotencyKey", "approvalId", "decision", "note"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "comment_on_approval",
    title: "Comment on approval",
    description: "Add a durable comment to an approval.",
    placement: "optional",
    effect: "governance",
    requiredClaims: ["governance:approvals:comment"],
    inputSchema: object(
      {
        ...idempotency,
        approvalId: text("Approval identifier.", 200),
        body: text("Approval comment."),
      },
      ["idempotencyKey", "approvalId", "body"],
    ),
    outputSchema: operationReceipt,
  }),
  descriptor({
    operationId: "set_task_monitor", title: "Set task monitor",
    description: "Schedule, replace or clear a persisted one-shot monitor on an owned task.",
    placement: "optional", effect: "write", requiredClaims: [], allowedModes: ["standard"],
    inputSchema: setTaskMonitorInputSchema, outputSchema: openObject,
  }),
  descriptor({
    operationId: "schedule_timer", title: "Schedule task timer",
    description: "Schedule a non-blocking one-shot timer on the current chat or task.",
    placement: "optional", effect: "write", requiredClaims: [], allowedModes: ["standard"],
    inputSchema: scheduleTimerInputSchema, outputSchema: openObject,
  }),
  descriptor({
    operationId: "list_task_timers", title: "List task timers",
    description: "List scheduled (and optionally historical) timers on the current chat or task.",
    placement: "optional", effect: "read", requiredClaims: [], allowedModes: ["standard"],
    inputSchema: listTaskTimersInputSchema, outputSchema: openObject,
  }),
  descriptor({
    operationId: "cancel_task_timer", title: "Cancel task timer",
    description: "Cancel a scheduled timer on the current chat or task.",
    placement: "optional", effect: "write", requiredClaims: [], allowedModes: ["standard"],
    inputSchema: cancelTaskTimerInputSchema, outputSchema: openObject,
  }),
  descriptor({
    operationId: "schedule_wake",
    title: "Schedule bounded wake",
    description: "Schedule a bounded continuation wake.",
    placement: "optional",
    effect: "write",
    requiredClaims: ["control_plane:wakes"],
    allowedModes: STANDARD_MODE,
    inputSchema: object(
      {
        ...idempotency,
        reason: {
          enum: [
            "manual",
            "issue_commented",
            "interaction_resolved",
            "approval_resolved",
            "blockers_resolved",
            "scheduled_retry",
            "resume",
          ],
        },
        payload: openObject,
        delaySeconds: { type: "integer", minimum: 1, maximum: 86_400 },
      },
      ["idempotencyKey", "reason", "delaySeconds"],
    ),
    outputSchema: operationReceipt,
  }),
];

const byId = new Map(
  descriptors.map((item) => [item.operationId, deepFreeze(item)]),
);
if (byId.size !== descriptors.length)
  throw new Error("duplicate semantic action operation id");

/**
 * Canonical declarations only. Consumers must not treat membership as
 * permission to expose or invoke an action.
 */
export const PAPERCLIP_SEMANTIC_ACTION_CATALOG = Object.freeze([
  ...byId.values(),
]);

export function paperclipSemanticAction(
  operationId: string,
): PaperclipSemanticActionDescriptor | undefined {
  return byId.get(operationId as PaperclipSemanticActionId);
}

export function canonicalPaperclipSemanticActionCatalog(): string {
  return `${JSON.stringify(sortKeys(PAPERCLIP_SEMANTIC_ACTION_CATALOG), null, 2)}\n`;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value))
    return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, sortKeys(record[key])]),
  );
}

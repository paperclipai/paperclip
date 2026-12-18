import { projectDiscoverySchema, createProjectSchema, createIssueSchema, setIssueTitleSchema, requiredQualityReviewSchema } from "@paperclipai/shared";
import { z } from "zod";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG } from "../vendor/paperclip-runner/index.js";
import { badRequest } from "../errors.js";
import { fetchPaperclipApi } from "./paperclip-api-loopback.js";

export const PROJECT_TOOL_NAMES = ["create_project", "list_project_repositories", "list_projects"];
/**
 * Status and progress writes for the run's own task. Legacy CLI adapters only
 * received set_task_title here, so agents that finished their work renamed the
 * task instead of changing its status and the disposition recovery loop never
 * saw a durable state change. Every write is read back before it is reported.
 */
export const ACTIVE_TASK_TOOL_NAMES = ["finish_task", "block_task", "report_progress"];
const TASK_TOOL_NAMES = ["create_task", "set_task_title", ...ACTIVE_TASK_TOOL_NAMES];
export function projectToolDefinitions(workMode: string, includeTask = false) {
  return CAPABILITY_SEMANTIC_TOOL_CATALOG.filter(tool =>
    (PROJECT_TOOL_NAMES.includes(tool.operationId) || includeTask && TASK_TOOL_NAMES.includes(tool.operationId))
    && tool.allowedModes.includes(workMode as "standard"),
  ).map(tool => ({ name: tool.operationId, description: tool.description,
    inputSchema: tool.operationId === "create_project"
      ? z.toJSONSchema(createProjectSchema.extend({ idempotencyKey: z.string().min(1).max(255) }))
      : tool.inputSchema,
  }));
}

/** All transports use the normal authenticated API, including its validation and audit path. */
export type ProjectToolCallInput = {
  name: string; arguments: Record<string, unknown>; apiUrl: string; token: string;
  companyId: string; issueId: string; agentId: string; conversation: boolean; receiptOnly?: boolean;
  /** The company's issue prefix; list_projects rows then carry their page href. */
  companyPrefix?: string | null;
};
export async function callProjectTool(input: ProjectToolCallInput) {
  if (input.receiptOnly && input.name !== "create_project") throw badRequest("Receipt recovery is only supported for project creation");
  const args = input.arguments;
  if (ACTIVE_TASK_TOOL_NAMES.includes(input.name)) return callActiveTaskTool(input);
  const page = input.name === "list_projects" ? projectDiscoverySchema.parse(args) : null;
  let path = `/companies/${input.companyId}/projects`;
  let body: unknown;
  if (input.name === "set_task_title") {
    path = `/issues/${input.issueId}/title`;
    body = setIssueTitleSchema.parse(args);
  } else if (input.name === "list_project_repositories") path = `/companies/${input.companyId}/project-repositories`;
  else if (page) {
    const query = new URLSearchParams({ view: "summary", limit: String(page.limit) });
    if (page.cursor) query.set("cursor", page.cursor);
    path += `?${query}`;
  }
  else if (input.name === "create_project") {
    body = createProjectSchema.extend({ idempotencyKey: z.string().min(1).max(255) }).parse(args);
  } else if (input.name === "create_task") {
    const normalizeNullableId = (value: unknown) =>
      value === "null" || value === "undefined" ? null : value;
    const key = z.string().min(1).max(150).parse(args.idempotencyKey);
    const parentTaskId = normalizeNullableId(args.parentTaskId);
    const assigneeActorId = normalizeNullableId(args.assigneeActorId);
    const assigneeUserId = normalizeNullableId(args.assigneeUserId);
    path = `/companies/${input.companyId}/issues`;
    body = createIssueSchema.parse({
      title: args.title, description: args.description, priority: args.priority,
      projectId: normalizeNullableId(args.projectId),
      initialPlan: normalizeNullableId(args.initialPlan),
      ...(args.requiredQualityReview !== undefined ? {
        executionPolicy: { requiredQualityReview: requiredQualityReviewSchema.parse(args.requiredQualityReview) },
      } : {}),
      assigneeAgentId: assigneeActorId ?? (assigneeUserId ? null : input.agentId),
      assigneeUserId,
      // An explicit parent goes through the route's depth placement and
      // authorization; a conversation itself is never a parent.
      parentId: typeof parentTaskId === "string" && parentTaskId
        ? parentTaskId
        : (input.conversation ? null : input.issueId),
      // Same rule as the native tool: backlog is honored and never wakes an
      // agent; otherwise unresolved blockers make the task blocked.
      status: args.status === "backlog" ? "backlog"
        : Array.isArray(args.blockedByTaskIds) && args.blockedByTaskIds.length ? "blocked" : "todo",
      blockedByIssueIds: args.blockedByTaskIds,
      idempotencyKey: `chat-handoff:${input.issueId}:${key}`,
    });
  } else throw badRequest("Unknown project tool");
  const response = await fetchPaperclipApi({
    apiUrl: input.apiUrl, token: input.token, path,
    method: input.name === "set_task_title" ? "PUT" : body ? "POST" : "GET",
    ...(body ? { body } : {}),
    ...(input.receiptOnly ? { headers: { "X-Paperclip-Receipt-Only": "true" } } : {}),
  });
  if (input.receiptOnly && response.status === 204) return undefined;
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : `Project tool failed (${response.status})`);
  // Chat replies link a project only when they know its real page; without an
  // href the agent wrote the route as an unclickable path or omitted it.
  if (page && input.companyPrefix && Array.isArray(result.projects)) {
    return { ...result, projects: result.projects.map((project: { id: string }) => ({ ...project,
      href: `/${encodeURIComponent(input.companyPrefix!)}/projects/${encodeURIComponent(project.id)}` })) };
  }
  return result;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nonEmptyText = z.string().trim().min(1).max(20_000);

type ActiveTaskToolInput = ProjectToolCallInput;
type IssueReadback = { id: string; status: string; completedAt?: string | null };

async function readJson(response: Response, operation: string) {
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const error = result && typeof result.error === "string" ? result.error : `HTTP ${response.status}`;
    throw new Error(`${operation} was NOT saved: ${error}`);
  }
  if (!result || typeof result !== "object") throw new Error(`${operation} was NOT saved: empty response from Paperclip`);
  return result as Record<string, unknown>;
}

async function readIssue(input: ActiveTaskToolInput): Promise<IssueReadback> {
  const issue = await readJson(await fetchPaperclipApi({
    apiUrl: input.apiUrl, token: input.token, method: "GET", path: `/issues/${input.issueId}`,
  }), "Task readback");
  if (typeof issue.status !== "string") throw new Error("Task readback returned no status");
  return { id: String(issue.id ?? input.issueId), status: issue.status,
    completedAt: typeof issue.completedAt === "string" ? issue.completedAt : null };
}

/**
 * Moves the run's own task to a terminal or blocked status through the normal
 * PATCH route, then reads the task back. A write the server did not persist is
 * reported as a failure, and a task already in the requested status is not
 * written again, so a retried call after an uncertain result is safe.
 */
async function setActiveTaskStatus(input: ActiveTaskToolInput, status: "done" | "blocked", comment: string,
  extra: Record<string, unknown> = {}) {
  const before = await readIssue(input);
  if (before.status === status) {
    return { taskId: before.id, status: before.status, completedAt: before.completedAt, changed: false, verified: true };
  }
  await readJson(await fetchPaperclipApi({
    apiUrl: input.apiUrl, token: input.token, method: "PATCH", path: `/issues/${input.issueId}`,
    body: { status, comment, ...extra },
  }), `Task status change to ${status}`);
  const after = await readIssue(input);
  if (after.status !== status) {
    throw new Error(`Task status change to ${status} was NOT saved: readback shows status ${after.status}`);
  }
  return { taskId: after.id, status: after.status, completedAt: after.completedAt, changed: true, verified: true };
}

async function callActiveTaskTool(input: ActiveTaskToolInput) {
  const args = input.arguments;
  if (input.conversation) throw badRequest("Task status tools are unavailable in a conversation");
  if (input.name === "finish_task") {
    return setActiveTaskStatus(input, "done", nonEmptyText.parse(args.summary));
  }
  if (input.name === "block_task") {
    const reason = nonEmptyText.parse(args.reason);
    const blockers = z.array(z.string().trim()).max(100).optional().parse(args.blockedByTaskIds) ?? [];
    const invalid = blockers.filter(id => !UUID_PATTERN.test(id));
    if (invalid.length) {
      throw badRequest(`blockedByTaskIds must be task UUIDs (use search_tasks to resolve identifiers): ${invalid.join(", ")}`);
    }
    return setActiveTaskStatus(input, "blocked", reason, blockers.length ? { blockedByIssueIds: blockers } : {});
  }
  const body = nonEmptyText.parse(args.body);
  const comment = await readJson(await fetchPaperclipApi({
    apiUrl: input.apiUrl, token: input.token, method: "POST", path: `/issues/${input.issueId}/comments`, body: { body },
  }), "Progress comment");
  if (typeof comment.id !== "string") throw new Error("Progress comment was NOT saved: response had no comment id");
  return { taskId: input.issueId, commentId: comment.id, verified: true };
}

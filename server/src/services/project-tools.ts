import { projectDiscoverySchema, createProjectSchema, createIssueSchema, setIssueTitleSchema, requiredQualityReviewSchema } from "@paperclipai/shared";
import { z } from "zod";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG } from "../vendor/paperclip-runner/index.js";
import { badRequest } from "../errors.js";
import { fetchPaperclipApi } from "./paperclip-api-loopback.js";

export const PROJECT_TOOL_NAMES = ["create_project", "list_project_repositories", "list_projects"];
export function projectToolDefinitions(workMode: string, includeTask = false) {
  return CAPABILITY_SEMANTIC_TOOL_CATALOG.filter(tool =>
    (PROJECT_TOOL_NAMES.includes(tool.operationId) || includeTask && ["create_task", "set_task_title"].includes(tool.operationId))
    && tool.allowedModes.includes(workMode as "standard"),
  ).map(tool => ({ name: tool.operationId, description: tool.description,
    inputSchema: tool.operationId === "create_project"
      ? z.toJSONSchema(createProjectSchema.extend({ idempotencyKey: z.string().min(1).max(255) }))
      : tool.inputSchema,
  }));
}

/** All transports use the normal authenticated API, including its validation and audit path. */
export async function callProjectTool(input: {
  name: string; arguments: Record<string, unknown>; apiUrl: string; token: string;
  companyId: string; issueId: string; agentId: string; conversation: boolean; receiptOnly?: boolean;
  /** The company's issue prefix; list_projects rows then carry their page href. */
  companyPrefix?: string | null;
}) {
  if (input.receiptOnly && input.name !== "create_project") throw badRequest("Receipt recovery is only supported for project creation");
  const args = input.arguments;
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

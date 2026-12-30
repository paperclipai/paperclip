import { ISSUE_PRIORITIES, updateIssueSchema } from "@paperclipai/shared";
import { z } from "zod";
import { McpCapabilityError, pathId, pick, requestId, type Capability } from "../../services/public-mcp/contracts.js";
import type { McpPrincipal } from "../../services/public-mcp/oauth.js";

const agentId = z.uuid();
const userId = z.string().trim().min(1).max(200);
const title = z.string().trim().min(1).max(240);
const description = z.string().max(50_000);
const priority = z.enum(ISSUE_PRIORITIES).optional();

function singleAssignee(value: { assigneeAgentId?: string | null; assigneeUserId?: string | null }) {
  return !(value.assigneeAgentId && value.assigneeUserId);
}

const assigneeError = { message: "Assign an agent or a person. A task can have only one assignee.", path: ["assigneeUserId"] };

const taskChangeFields = {
  title: title.optional(),
  description: description.nullable().optional(),
  priority,
  assigneeAgentId: agentId.nullable().optional(),
  assigneeUserId: userId.nullable().optional(),
  status: z.enum(["backlog", "todo", "in_review", "blocked", "done", "cancelled"]).optional(),
  unblockDescriptor: updateIssueSchema.shape.unblockDescriptor,
};
const taskFields = ["id", "companyId", "identifier", "status", "assigneeAgentId", "assigneeUserId"];
const commentFields = ["id", "issueId", "authorAgentId"];

function taskLink(origin: string, principal: McpPrincipal, id: unknown) {
  return `${origin}/${pathId(principal.company.issuePrefix)}/issues/${pathId(id)}`;
}

function assertAgentWritePrincipal(principal: McpPrincipal, companyId: unknown, label: string) {
  const { actor, grant } = principal;
  if (
    actor.type !== "agent" || actor.source !== "mcp_oauth" || actor.runId !== undefined ||
    grant.purpose !== "agent" || !actor.agentId || actor.agentId !== grant.agentId ||
    actor.companyId !== companyId || grant.companyId !== companyId || actor.authorizingUserId !== grant.userId
  ) {
    throw new McpCapabilityError(`Direct task changes require the authorized ${label} agent connection.`);
  }
}

export function directTaskWrites(prefix: string, label: string, createKey: string): Capability[] {
  const taskId = z.uuid().describe(`Use the task UUID returned by ${prefix}_search_tasks, ${prefix}_get_task or ${prefix}_create_task.`);
  return [
    {
      name: `${prefix}_create_task`,
      description: `Create a regular Paperclip task as the connected ${label} agent. Use status backlog to save the task for later, including with an assignee. The default status todo may schedule an assigned agent. Keep the same requestId on retries.`,
      write: true,
      schema: z.strictObject({
        requestId, title,
        description: description.optional(),
        status: z.enum(["backlog", "todo"]).optional().describe("Use backlog to save without scheduling work. Omit for todo."),
        assigneeAgentId: agentId.optional(),
        assigneeUserId: userId.optional(),
        projectId: z.uuid().optional(),
        parentId: z.uuid().optional(),
        priority,
      }).refine(singleAssignee, assigneeError),
      run: async (principal, args, api, origin) => {
        const { companyId, requestId, status = "todo", ...body } = args;
        assertAgentWritePrincipal(principal, companyId, label);
        const result = await api(principal, "POST", `/companies/${pathId(companyId)}/issues`, {
          ...body,
          status,
          allowDuplicate: true,
          idempotencyKey: `${createKey}:${principal.grant.id}:${requestId}`,
        });
        const task = pick(result, taskFields);
        return { task, url: taskLink(origin, principal, task.identifier ?? task.id) };
      },
    },
    {
      name: `${prefix}_comment_task`,
      description: `Post a comment on a regular Paperclip task as the connected ${label} agent. The comment may notify the current assignee. Keep the same requestId on retries.`,
      write: true,
      schema: z.strictObject({ requestId, taskId, body: z.string().trim().min(1).max(50_000) }),
      run: async (principal, args, api, origin) => {
        assertAgentWritePrincipal(principal, args.companyId, label);
        const result = await api(principal, "POST", `/issues/${pathId(args.taskId)}/comments`, { body: args.body });
        const comment = pick(result, commentFields);
        return { comment, url: `${taskLink(origin, principal, args.taskId)}#comment-${pathId(comment.id)}` };
      },
    },
    {
      name: `${prefix}_update_task`,
      description: `Edit a regular Paperclip task as the connected ${label} agent. Change title, description, priority, assignment or status when permitted. Use null to clear an assignee, including the old assignee field when switching between agent and person. Active execution and reviews retain their own controls. Keep the same requestId on retries.`,
      write: true,
      destructive: true,
      schema: z.strictObject({ requestId, taskId, ...taskChangeFields })
        .refine((value) => Object.keys(taskChangeFields).some((key) => key in value), "Supply at least one change.")
        .refine(singleAssignee, assigneeError),
      run: async (principal, args, api, origin) => {
        const { companyId, requestId, taskId, ...changes } = args;
        assertAgentWritePrincipal(principal, companyId, label);
        const task = pick(await api(principal, "PATCH", `/issues/${pathId(taskId)}`, changes), taskFields);
        return { task, url: taskLink(origin, principal, task.identifier ?? taskId) };
      },
    },
  ];
}

import { isSystemIssueDocumentKey, ISSUE_REFERENCE_IDENTIFIER_RE, ISSUE_STATUSES, issueDocumentKeySchema, isUuidLike } from "@paperclipai/shared";
import { z } from "zod";
import {
  McpApiError,
  object,
  pathId,
  pick,
  rows,
  type ApiDispatch,
  type Capability,
} from "../../services/public-mcp/contracts.js";
import type { McpPrincipal } from "../../services/public-mcp/oauth.js";
import { isPersonalDashboardConversation } from "../../services/responsibility-privacy.js";

const taskScope = "board,channel,agent";
const taskSummaryFields = [
  "id", "companyId", "identifier", "title", "status", "priority", "assigneeAgentId", "assigneeUserId",
  "projectId", "createdAt", "updatedAt", "completedAt",
];
const commentSummaryFields = ["id", "authorAgentId", "authorUserId", "createdAt"];
const documentSummaryFields = ["id", "key", "title", "format", "latestRevisionId", "latestRevisionNumber", "updatedAt"];
const attachmentPreviewLimit = 10;
const attachmentPreviewSchema = z.array(z.object({
  id: z.uuid(),
  originalFilename: z.string().nullable(),
  contentType: z.string(),
  byteSize: z.number().int().nonnegative(),
  createdAt: z.iso.datetime({ offset: true }),
}));

function ordinaryTask(issue: Record<string, unknown>) {
  return issue.scope !== "chat"
    && !issue.conversationAgentId
    && !issue.conversationUserId
    && !isPersonalDashboardConversation(typeof issue.originKind === "string" ? issue.originKind : null);
}

export async function readTaskCore(p: McpPrincipal, taskId: unknown, api: ApiDispatch, options?: { includeCommentCount: boolean }) {
  const query = options?.includeCommentCount ? "view=core&includeCommentCount=true" : "view=core";
  const issue = object(await api(p, "GET", `/issues/${pathId(taskId)}?${query}`));
  if (typeof issue.id !== "string" || issue.companyId !== p.company.id || !ordinaryTask(issue)) {
    throw new McpApiError(404);
  }
  return { issue, taskId: issue.id, base: `/issues/${pathId(issue.id)}` };
}

function previewText(key: string, value: unknown, limit: number) {
  if (typeof value !== "string" || value.length <= limit) return { [key]: value ?? null };
  return { [key]: value.slice(0, limit), [`${key}Truncated`]: true };
}

async function optionalRead(read: Promise<unknown>) {
  try {
    return await read;
  } catch (error) {
    if (error instanceof McpApiError && (error.status === 403 || error.status === 404)) return null;
    throw error;
  }
}

async function readTaskAttachments(p: McpPrincipal, taskId: string, api: ApiDispatch) {
  const unavailable = { status: "unavailable" } as const;
  const result = await optionalRead(api(p, "GET", `/issues/${pathId(taskId)}/attachments`));
  if (!Array.isArray(result) || result.some(value => {
    const row = object(value);
    return row.issueId !== taskId || row.companyId !== p.company.id;
  })) return unavailable;
  const preview = attachmentPreviewSchema.safeParse(result.slice(0, attachmentPreviewLimit));
  if (!preview.success) return unavailable;
  return {
    status: "available" as const,
    items: preview.data.map(({ id, originalFilename, contentType, byteSize, createdAt }) => ({
      id,
      ...previewText("originalFilename", originalFilename, 240),
      ...previewText("contentType", contentType, 128),
      byteSize,
      createdAt,
    })),
    truncated: result.length > attachmentPreviewLimit,
  };
}

async function readAssigneeName(p: McpPrincipal, issue: Record<string, unknown>, api: ApiDispatch) {
  if (typeof issue.assigneeAgentId === "string") {
    const agent = object(await optionalRead(api(p, "GET", `/agents/${pathId(issue.assigneeAgentId)}`)));
    return agent.name ?? null;
  }
  if (typeof issue.assigneeUserId === "string") {
    const directory = object(await optionalRead(api(p, "GET", `/companies/${p.company.id}/user-directory`)));
    const member = rows(directory.users).map(object).find((row) => row.principalId === issue.assigneeUserId);
    return object(member?.user).name ?? null;
  }
  return null;
}

async function readBlockers(p: McpPrincipal, base: string, api: ApiDispatch) {
  const diagnostics = await optionalRead(api(p, "GET", base + "/diagnostics/blockers"));
  if (!diagnostics) return null;
  const blockers = rows(object(diagnostics).blockers).map(object)
    .filter((blocker) => typeof blocker.id === "string" && isUuidLike(blocker.id));
  if (blockers.length === 0) return [];

  const params = new URLSearchParams({
    ids: blockers.map((blocker) => blocker.id).join(","),
    limit: String(blockers.length),
    scope: taskScope,
    view: "index",
  });
  const result = await optionalRead(api(p, "GET", `/companies/${p.company.id}/issues?${params}`));
  if (!result) return null;
  const visibleIds = new Set(rows(result).map(object).filter(ordinaryTask).map((issue) => issue.id));
  return blockers.filter((blocker) => visibleIds.has(blocker.id)).slice(0, 10).map((blocker) =>
    pick(blocker, ["id", "identifier", "title", "status", "isUnresolved", "isPendingFinalize"]),
  );
}

export function directTaskReads(prefix: string): Capability[] {
  const task = {
    taskId: z.string().trim().max(100).refine((id) =>
      isUuidLike(id) || ISSUE_REFERENCE_IDENTIFIER_RE.test(id.toUpperCase()),
    ).describe(`Exact task identifier (such as ACME-42) or UUID. Use ${prefix}_search_tasks to find a task by title.`),
  };
  return [
    {
      name: `${prefix}_get_task`,
      description: "Read the current task, its assignee, document keys and newest comments. Supply the identifier or UUID directly. Use task.commentCount for the total number of posted comments excluding deleted ones. A null count means the total is unavailable. commentLimit only limits the preview. Includes visible blockers when the task is blocked or includeBlockers is true. Set includeAttachments to true to verify saved file metadata. Check attachments.status and attachments.truncated when reporting whether a file is attached.",
      schema: z.object({
        ...task,
        commentLimit: z.number().int().min(1).max(10).default(5),
        includeBlockers: z.boolean().optional(),
        includeAttachments: z.boolean().optional().describe("Read metadata for up to 10 saved attachments on this task."),
      }).strict(),
      run: async (p, a, api, origin) => {
        const { issue, taskId, base } = await readTaskCore(p, a.taskId, api, { includeCommentCount: true });
        const { commentCount } = issue;
        const [comments, assigneeName, blockers, attachments] = await Promise.all([
          api(p, "GET", `${base}/comments?order=desc&limit=${a.commentLimit}`),
          readAssigneeName(p, issue, api),
          issue.status === "blocked" || a.includeBlockers === true ? readBlockers(p, base, api) : null,
          a.includeAttachments === true ? readTaskAttachments(p, taskId, api) : null,
        ]);
        return {
          task: {
            ...pick(issue, [...taskSummaryFields, "displayStatus"]),
            ...previewText("description", issue.description, 8_000),
            assigneeName,
            commentCount: typeof commentCount === "number" && Number.isSafeInteger(commentCount) && commentCount >= 0 ? commentCount : null,
          },
          url: `${origin}/${pathId(p.company.issuePrefix)}/issues/${pathId(issue.identifier ?? issue.id)}`,
          comments: rows(comments).map((row) => ({
            ...pick(row, commentSummaryFields),
            ...previewText("body", object(row).body, 2_000),
          })),
          blockers,
          documents: rows(issue.documentSummaries).map((row) => pick(row, documentSummaryFields)),
          ...(attachments ? { attachments } : {}),
        };
      },
    },
    {
      name: `${prefix}_search_tasks`,
      description: `Find visible tasks by title, text or identifier, with optional status, assignee or project filters. Call ${prefix}_get_task for the latest details and comments.`,
      schema: z.object({
        query: z.string().trim().max(300).optional(),
        status: z.enum(ISSUE_STATUSES).optional(),
        assigneeAgentId: z.uuid().optional(),
        projectId: z.uuid().optional(),
        limit: z.number().int().min(1).max(30).default(10),
        offset: z.number().int().min(0).default(0),
      }).strict(),
      run: async (p, a, api) => {
        const params = new URLSearchParams({ view: "index", scope: taskScope, limit: String(a.limit), offset: String(a.offset) });
        if (a.query) params.set("q", String(a.query));
        for (const key of ["status", "assigneeAgentId", "projectId"]) {
          if (a[key]) params.set(key, String(a[key]));
        }
        const result = await api(p, "GET", `/companies/${p.company.id}/issues?${params}`);
        return {
          tasks: rows(result).map(object).filter(ordinaryTask).map((issue) => pick(issue, taskSummaryFields)),
          limit: a.limit,
          offset: a.offset,
        };
      },
    },
    {
      name: `${prefix}_list_agents`,
      description: "List the authorized company's visible agents and availability. Use the returned agent ID to assign work to an agent.",
      schema: z.object({}).strict(),
      run: async (p, _a, api) => ({
        agents: rows(await api(p, "GET", `/companies/${p.company.id}/agents`)).map((row) =>
          pick(row, ["id", "name", "role", "title", "status"]),
        ),
      }),
    },
    {
      name: `${prefix}_list_people`,
      description: "Find active people in the authorized company by name. Use the returned userId to assign a task to a person.",
      schema: z.object({
        query: z.string().trim().max(100).optional(),
        limit: z.number().int().min(1).max(50).default(30),
        offset: z.number().int().min(0).default(0),
      }).strict(),
      run: async (p, a, api) => {
        const directory = object(await api(p, "GET", `/companies/${p.company.id}/user-directory`));
        const query = typeof a.query === "string" ? a.query.toLowerCase() : "";
        const matches = rows(directory.users).map((v) => {
          const row = object(v);
          return { userId: row.principalId, name: object(row.user).name ?? null };
        }).filter((person) =>
          typeof person.userId === "string" &&
          (!query || (typeof person.name === "string" && person.name.toLowerCase().includes(query))),
        );
        const offset = Number(a.offset);
        const end = offset + Number(a.limit);
        return { people: matches.slice(offset, end), nextOffset: end < matches.length ? end : null };
      },
    },
    {
      name: `${prefix}_list_projects`,
      description: "List visible projects. Use nextCursor to fetch another page and the project ID to attach work to a project.",
      schema: z.object({
        limit: z.number().int().min(1).max(50).default(20),
        cursor: z.uuid().optional(),
      }).strict(),
      run: async (p, a, api) => {
        const params = new URLSearchParams({ view: "summary", limit: String(a.limit) });
        if (a.cursor) params.set("cursor", String(a.cursor));
        const result = object(await api(p, "GET", `/companies/${p.company.id}/projects?${params}`));
        return {
          projects: rows(result.projects).map((row) => pick(row, ["id", "name", "description", "descriptionTruncated", "status"])),
          nextCursor: result.nextCursor ?? null,
        };
      },
    },
    {
      name: `${prefix}_read_document`,
      description: `Read the latest saved revision of a task document by key, such as plan or report. Use ${prefix}_get_task to find available keys.`,
      schema: z.object({
        ...task,
        key: issueDocumentKeySchema.refine((key) => !isSystemIssueDocumentKey(key), `Use a task document key shown by ${prefix}_get_task.`),
      }).strict(),
      run: async (p, a, api) => {
        const { base } = await readTaskCore(p, a.taskId, api);
        const document = object(await api(p, "GET", `${base}/documents/${pathId(a.key)}`));
        return { document: {
          ...pick(document, [...documentSummaryFields, "issueId"]),
          ...previewText("body", document.body, 12_000),
        } };
      },
    },
  ];
}

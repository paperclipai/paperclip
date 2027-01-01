import { describe, expect, it, vi } from "vitest";
import { McpApiError, type ApiDispatch } from "../../services/public-mcp/contracts.js";
import type { McpPrincipal } from "../../services/public-mcp/oauth.js";
import { directTaskReads } from "./direct-task-reads.js";

const companyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const taskId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const taskReadPath = `/issues/${taskId}?view=core&includeCommentCount=true`;
const agentId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const blockerId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const chatId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const origin = "https://paperclip.example";
const principal: McpPrincipal = {
  actor: { type: "agent", agentId, companyId, source: "mcp_oauth" },
  grant: {
    agentId, companyId, clientId: "grok-client", userId: "user", id: "grant", purpose: "agent",
    resource: origin + "/mcp", scopes: ["paperclip:agent"], revokedAt: null,
    revocationRevision: 0, revocationIndexReceipt: null, createdAt: new Date(),
  },
  company: { id: companyId, name: "Acme", issuePrefix: "ACME", status: "active" },
};
const ordinaryTask = {
  id: taskId, companyId, identifier: "ACME-42", title: "Check deliveries", status: "todo",
  scope: "board", assigneeAgentId: agentId, description: "Read the delivery tracker.",
};
const savedAttachment = {
  companyId, issueId: taskId, originalFilename: "saved-report.pdf",
  createdAt: "2026-12-21T12:00:00.000Z", contentType: "application/pdf", byteSize: 57,
};

function run(name: string, args: Record<string, unknown>, api: ApiDispatch, prefix = "paperclip_grok") {
  const tool = directTaskReads(prefix).find((entry) => entry.name === `${prefix}_${name}`)!;
  return tool.run(principal, tool.schema.parse(args), api, origin);
}

describe("Grok direct MCP reads", () => {
  it("looks up an identifier with the named agent and includes the newest comment", async () => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === "/issues/acme-42?view=core&includeCommentCount=true") {
        return {
          ...ordinaryTask,
          commentCount: 2,
          documentSummaries: [{ key: "plan", title: "Delivery plan", body: "a body available through document read" }],
          executionState: { internal: "redact" },
        };
      }
      if (path === `/agents/${agentId}`) return { id: agentId, name: "Delivery coordinator", adapterConfig: {} };
      if (path === `/issues/${taskId}/comments?order=desc&limit=5`) return [
        { id: "latest", body: "Shipped today.", authorAgentId: agentId, createdAt: "2026-12-21T12:00:00.000Z" },
        { id: "older", body: "Ready to ship.", authorUserId: "user", createdAt: "2026-12-20T12:00:00.000Z" },
      ];
      throw new Error(`Unexpected path ${path}`);
    });
    const result = await run("get_task", { taskId: "acme-42" }, api);
    expect(result).toEqual({
      task: {
        id: taskId, companyId, identifier: "ACME-42", title: "Check deliveries", status: "todo",
        assigneeAgentId: agentId, assigneeName: "Delivery coordinator", description: "Read the delivery tracker.", commentCount: 2,
      },
      url: `${origin}/ACME/issues/ACME-42`,
      documents: [{ key: "plan", title: "Delivery plan" }],
      comments: [
        { id: "latest", body: "Shipped today.", authorAgentId: agentId, createdAt: "2026-12-21T12:00:00.000Z" },
        { id: "older", body: "Ready to ship.", authorUserId: "user", createdAt: "2026-12-20T12:00:00.000Z" },
      ],
      blockers: null,
    });
    for (const [actor, method, , body] of api.mock.calls) {
      expect(actor).toBe(principal);
      expect(method).toBe("GET");
      expect(body).toBeUndefined();
    }
  });

  it.each([
    { count: 12, expected: 12 },
    { count: 0, expected: 0 },
    { count: undefined, expected: null },
    { count: -1, expected: null },
    { count: 1.5, expected: null },
    { count: "12", expected: null },
  ])("reports the server's comment count independently of the preview (%o)", async ({ count, expected }) => {
    const preview = count === 0 ? [] : [{ id: "latest", body: "Shipped today." }];
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === taskReadPath) return { ...ordinaryTask, assigneeAgentId: null, commentCount: count };
      if (path === `/issues/${taskId}/comments?order=desc&limit=1`) return preview;
      throw new Error(`Unexpected path ${path}`);
    });
    const result = await run("get_task", { taskId, commentLimit: 1 }, api);
    expect(result.task).toMatchObject({ commentCount: expected });
    expect(result.comments).toEqual(preview);
    expect(api).toHaveBeenCalledWith(principal, "GET", taskReadPath);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it.each(["paperclip_grok", "paperclip_dot"])("uses the task's attachment records for %s and returns only a bounded metadata preview", async (prefix) => {
    const filename = "x".repeat(241);
    const attachments = Array.from({ length: 11 }, (_, index) => ({
      ...savedAttachment,
      id: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
      originalFilename: index === 0 ? savedAttachment.originalFilename : index === 1 ? filename : null,
      assetId: agentId, objectKey: "private-storage-key", sha256: "a".repeat(64),
      contentPath: "/api/attachments/private/content",
      downloadPath: "https://storage.example/file?token=private", bytes: [1, 2, 3],
    }));
    const api = vi.fn<ApiDispatch>(async (actor, method, path) => {
      expect(actor).toBe(principal);
      expect(method).toBe("GET");
      if (path === "/issues/ACME-42?view=core&includeCommentCount=true") return { ...ordinaryTask, assigneeAgentId: null };
      if (path === `/issues/${taskId}/comments?order=desc&limit=5`) return [{ body: "mentioned-only.pdf" }];
      if (path === `/issues/${taskId}/attachments`) return attachments;
      throw new Error(`Unexpected path ${path}`);
    });
    const result = await run("get_task", { taskId: "ACME-42", includeAttachments: true }, api, prefix);
    expect(result.attachments).toEqual({
      status: "available",
      items: attachments.slice(0, 10).map(({ id, contentType, byteSize, createdAt }, index) => ({
        id, contentType, byteSize, createdAt,
        originalFilename: index === 0 ? savedAttachment.originalFilename : index === 1 ? filename.slice(0, 240) : null,
        ...(index === 1 ? { originalFilenameTruncated: true } : {}),
      })),
      truncated: true,
    });
  });

  it.each([
    { label: "empty list", response: [], expected: { status: "available", items: [], truncated: false } },
    { label: "forbidden", response: new McpApiError(403), expected: { status: "unavailable" } },
    { label: "missing", response: new McpApiError(404), expected: { status: "unavailable" } },
    { label: "invalid response", response: { attachments: [] }, expected: { status: "unavailable" } },
  ])("distinguishes attachment metadata availability for $label", async ({ response, expected }) => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === taskReadPath) return { ...ordinaryTask, assigneeAgentId: null };
      if (path === `/issues/${taskId}/comments?order=desc&limit=5`) return [];
      if (path === `/issues/${taskId}/attachments`) {
        if (response instanceof McpApiError) throw response;
        return response;
      }
      throw new Error(`Unexpected path ${path}`);
    });
    expect((await run("get_task", { taskId, includeAttachments: true }, api)).attachments).toEqual(expected);
  });

  it.each([{ issueId: chatId }, { companyId: "elsewhere" }])("rejects an attachment outside task scope beyond the preview (%o)", async fields => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === taskReadPath) return { ...ordinaryTask, assigneeAgentId: null };
      if (path === `/issues/${taskId}/comments?order=desc&limit=5`) return [];
      if (path === `/issues/${taskId}/attachments`) return Array.from({ length: 11 }, (_, index) => ({
        ...savedAttachment,
        id: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
        ...(index === 10 ? fields : {}),
      }));
      throw new Error(`Unexpected path ${path}`);
    });
    expect((await run("get_task", { taskId, includeAttachments: true }, api)).attachments).toEqual({ status: "unavailable" });
  });

  it.each([429, 503])("keeps an attachment HTTP %i error visible", async status => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === taskReadPath) return { ...ordinaryTask, assigneeAgentId: null };
      if (path === `/issues/${taskId}/comments?order=desc&limit=5`) return [];
      if (path === `/issues/${taskId}/attachments`) throw new McpApiError(status);
      throw new Error(`Unexpected path ${path}`);
    });
    await expect(run("get_task", { taskId, includeAttachments: true }, api)).rejects.toMatchObject({ status });
  });

  it("returns a blocked task with permitted ordinary blockers when assignee metadata is restricted", async () => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === taskReadPath) return { ...ordinaryTask, status: "blocked" };
      if (path === `/agents/${agentId}`) throw new McpApiError(404);
      if (path.endsWith("/comments?order=desc&limit=2")) return [];
      if (path.endsWith("/diagnostics/blockers")) return {
        blockers: [
          { id: blockerId, title: "Shipping approval pending", status: "todo", isUnresolved: true },
          { id: chatId, title: "Sensitive chat", status: "todo", isUnresolved: true },
        ],
        omittedUnauthorizedBlockerCount: 1,
      };
      if (path.startsWith(`/companies/${companyId}/issues?`)) {
        const query = new URL(path, origin).searchParams;
        expect(query.get("ids")).toBe(`${blockerId},${chatId}`);
        expect(query.get("scope")).toBe("board,channel,agent");
        return [{ id: blockerId, scope: "board" }, { id: chatId, scope: "chat" }];
      }
      throw new Error(`Unexpected path ${path}`);
    });

    const result = await run("get_task", { taskId, commentLimit: 2 }, api);
    expect(result.task).toMatchObject({ id: taskId, status: "blocked", assigneeName: null });
    expect(result.blockers).toEqual([{ id: blockerId, title: "Shipping approval pending", status: "todo", isUnresolved: true }]);
    expect(result).not.toHaveProperty("omittedUnauthorizedBlockerCount");
  });

  it.each([
    { scope: "chat" },
    { conversationAgentId: agentId },
    { conversationUserId: "user" },
    { originKind: "responsibility_dashboard" },
    { companyId: "elsewhere" },
  ])("conceals excluded tasks from direct reads and document reads (%o)", async (fields) => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === taskReadPath || path === `/issues/${taskId}?view=core`) return { ...ordinaryTask, ...fields };
      throw new Error(`Unexpected access to task contents at ${path}`);
    });
    await expect(run("get_task", { taskId, includeAttachments: true }, api)).rejects.toMatchObject({ status: 404 });
    await expect(run("read_document", { taskId, key: "plan" }, api)).rejects.toMatchObject({ status: 404 });
  });

  it("searches the verified company for ordinary task summaries", async () => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      const request = new URL(path, origin);
      expect(request.pathname).toBe(`/companies/${companyId}/issues`);
      expect(Object.fromEntries(request.searchParams)).toEqual({
        view: "index", scope: "board,channel,agent", limit: "10", offset: "0", q: "ships & orders",
        assigneeAgentId: agentId, status: "todo",
      });
      return [ordinaryTask, { ...ordinaryTask, id: chatId, scope: "chat" },
        { ...ordinaryTask, id: chatId, originKind: "automation_conversation" }];
    });
    expect(await run("search_tasks", { query: "ships & orders", status: "todo", assigneeAgentId: agentId }, api))
      .toEqual({
        tasks: [{ id: taskId, companyId, identifier: "ACME-42", title: "Check deliveries", status: "todo", assigneeAgentId: agentId }],
        limit: 10, offset: 0,
      });
  });

  it("reads only the selected task document and preserves its revision metadata", async () => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === "/issues/ACME-42?view=core") return ordinaryTask;
      if (path === `/issues/${taskId}/documents/plan`) return {
        id: "doc", issueId: taskId, key: "plan", body: "Ship today.", latestRevisionId: "revision", privateMetadata: true,
      };
      throw new Error(`Unexpected path ${path}`);
    });
    expect(await run("read_document", { taskId: "ACME-42", key: "plan" }, api)).toEqual({
      document: { id: "doc", issueId: taskId, key: "plan", body: "Ship today.", latestRevisionId: "revision" },
    });
  });

  it("lists active people for assignment using only names and user IDs", async () => {
    const api = vi.fn<ApiDispatch>(async (p, method, path) => {
      expect(p).toBe(principal);
      expect(method).toBe("GET");
      expect(path).toBe(`/companies/${companyId}/user-directory`);
      return { users: [
        { principalId: "user-1", user: { name: "Alex N", email: "alex@example.com" } },
        { principalId: "user-2", user: { name: "Taylor S", email: "taylor@example.com" } },
        { principalId: "user-3", user: { name: "Alex P", email: "alex2@example.com" } },
      ] };
    });
    expect(await run("list_people", { query: "alex", limit: 1 }, api)).toEqual({
      people: [{ userId: "user-1", name: "Alex N" }],
      nextOffset: 1,
    });
    expect(await run("list_people", { query: "alex", limit: 1, offset: 1 }, api)).toEqual({
      people: [{ userId: "user-3", name: "Alex P" }],
      nextOffset: null,
    });
  });

  it("rejects caller-supplied authority and arbitrary routes in tool arguments", () => {
    const api = vi.fn<ApiDispatch>();
    expect(() => run("list_agents", { companyId }, api)).toThrow();
    expect(() => run("get_task", { taskId: "../tools" }, api)).toThrow();
    expect(() => run("read_document", { taskId, key: "continuation-summary" }, api)).toThrow();
  });
});

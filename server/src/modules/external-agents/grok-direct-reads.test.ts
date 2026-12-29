import { describe, expect, it, vi } from "vitest";
import { McpApiError, type ApiDispatch } from "../../services/public-mcp/contracts.js";
import type { McpPrincipal } from "../../services/public-mcp/oauth.js";
import { directTaskReads } from "./direct-task-reads.js";

const companyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const taskId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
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

function run(name: string, args: Record<string, unknown>, api: ApiDispatch) {
  const tool = directTaskReads("paperclip_grok").find((entry) => entry.name === "paperclip_grok_" + name)!;
  return tool.run(principal, tool.schema.parse(args), api, origin);
}

describe("Grok direct MCP reads", () => {
  it("looks up an identifier with the named agent and includes the newest comment", async () => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === "/issues/acme-42?view=core") {
        return {
          ...ordinaryTask,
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
        assigneeAgentId: agentId, assigneeName: "Delivery coordinator", description: "Read the delivery tracker.",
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

  it("returns a blocked task with permitted ordinary blockers when assignee metadata is restricted", async () => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === `/issues/${taskId}?view=core`) return { ...ordinaryTask, status: "blocked" };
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
    { originKind: "responsibility_dashboard" },
    { companyId: "elsewhere" },
  ])("conceals excluded tasks from direct reads and document reads (%o)", async (fields) => {
    const api = vi.fn<ApiDispatch>(async (_principal, _method, path) => {
      if (path === `/issues/${taskId}?view=core`) return { ...ordinaryTask, ...fields };
      throw new Error(`Unexpected access to task contents at ${path}`);
    });
    await expect(run("get_task", { taskId }, api)).rejects.toMatchObject({ status: 404 });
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

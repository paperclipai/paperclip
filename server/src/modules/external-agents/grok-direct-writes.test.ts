import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { McpPrincipal } from "../../services/public-mcp/oauth.js";
import { directTaskWrites } from "./direct-task-writes.js";

const create = directTaskWrites("paperclip_grok", "Grok Bot", "grok-mcp").find((tool) => tool.name === "paperclip_grok_create_task")!;
const comment = directTaskWrites("paperclip_grok", "Grok Bot", "grok-mcp").find((tool) => tool.name === "paperclip_grok_comment_task")!;
const update = directTaskWrites("paperclip_grok", "Grok Bot", "grok-mcp").find((tool) => tool.name === "paperclip_grok_update_task")!;
const companyId = randomUUID();
const agentId = randomUUID();
const userId = randomUUID();
const taskId = randomUUID();
const requestId = randomUUID();
const origin = "https://paperclip.example";
const principal: McpPrincipal = {
  grant: {
    id: randomUUID(), companyId, userId, agentId, clientId: randomUUID(), resource: `${origin}/mcp/runner`,
    purpose: "agent", scopes: ["paperclip:agent"], revokedAt: null, revocationRevision: 0, revocationIndexReceipt: null, createdAt: new Date(),
  },
  actor: { type: "agent", source: "mcp_oauth", companyId, agentId, authorizingUserId: userId },
  company: { id: companyId, name: "Test company", status: "active", issuePrefix: "GROK" },
};

describe("Grok direct write capabilities", () => {
  it("passes a normal create request as the agent and returns a compact receipt", async () => {
    const task = { id: taskId, companyId, identifier: "GROK-7", status: "todo", assigneeUserId: userId };
    const api = vi.fn().mockResolvedValue({ ...task, title: "Review the roadmap", description: "Private work details" });
    const input = create.schema.parse({ title: "Review the roadmap", requestId, assigneeUserId: userId });
    expect(input).not.toHaveProperty("status");
    expect(await create.run(principal, { ...input, companyId }, api, origin)).toEqual({
      task,
      url: `${origin}/GROK/issues/GROK-7`,
    });
    expect(api).toHaveBeenCalledExactlyOnceWith(principal, "POST", `/companies/${companyId}/issues`, {
      title: "Review the roadmap", assigneeUserId: userId, status: "todo", allowDuplicate: true,
      idempotencyKey: `grok-mcp:${principal.grant.id}:${requestId}`,
    });
  });

  it("passes backlog through the create route with an assignee", async () => {
    const task = { id: taskId, companyId, status: "backlog", assigneeAgentId: agentId };
    const api = vi.fn().mockResolvedValue(task);
    const input = create.schema.parse({ title: "Review the roadmap", requestId, status: "backlog", assigneeAgentId: agentId });
    expect(await create.run(principal, { ...input, companyId }, api, origin)).toMatchObject({ task });
    expect(api).toHaveBeenCalledExactlyOnceWith(principal, "POST", `/companies/${companyId}/issues`, expect.objectContaining({
      status: "backlog", assigneeAgentId: agentId,
    }));
    expect(create.schema.safeParse({ title: "Review the roadmap", requestId, status: "done" }).success).toBe(false);
  });

  it("uses ordinary comment and update routes, with agent attribution and no run metadata", async () => {
    const commentId = randomUUID();
    const api = vi.fn().mockResolvedValueOnce({ id: commentId, issueId: taskId, authorAgentId: agentId, body: "Done" })
      .mockResolvedValueOnce({ id: taskId, status: "done" });
    const a = comment.schema.parse({ taskId, requestId, body: "Done" });
    expect(await comment.run(principal, { ...a, companyId }, api, origin)).toEqual({
      comment: { id: commentId, issueId: taskId, authorAgentId: agentId },
      url: `${origin}/GROK/issues/${taskId}#comment-${commentId}`,
    });
    const b = update.schema.parse({ taskId, requestId, status: "done" });
    expect(await update.run(principal, { ...b, companyId }, api, origin)).toEqual({
      task: { id: taskId, status: "done" },
      url: `${origin}/GROK/issues/${taskId}`,
    });
    expect(api.mock.calls).toEqual([
      [principal, "POST", `/issues/${taskId}/comments`, { body: "Done" }],
      [principal, "PATCH", `/issues/${taskId}`, { status: "done" }],
    ]);
  });

  it("requires a retry ID and limits ordinary writes to one assignee", () => {
    const a = { requestId, title: "Review roadmap" };
    const b = { requestId, taskId, body: "Ready" };
    const c = { requestId, taskId, status: "done" };
    for (const field of ["companyId", "assignmentId", "runId", "onBehalfOfUserId"]) {
      expect(create.schema.safeParse({ ...a, [field]: randomUUID() }).success).toBe(false);
      expect(comment.schema.safeParse({ ...b, [field]: randomUUID() }).success).toBe(false);
      expect(update.schema.safeParse({ ...c, [field]: randomUUID() }).success).toBe(false);
    }
    expect(create.schema.safeParse({ title: a.title }).success).toBe(false);
    expect(create.schema.safeParse({ ...a, assigneeAgentId: agentId, assigneeUserId: userId }).success).toBe(false);
    expect(comment.schema.safeParse({ ...b, interrupt: true }).success).toBe(false);
    expect(update.schema.safeParse({ requestId, taskId }).success).toBe(false);
    expect(update.schema.safeParse({ ...c, status: "in_progress" }).success).toBe(false);
    expect(update.schema.safeParse({ ...c, assigneeAgentId: agentId, assigneeUserId: userId }).success).toBe(false);
    expect(update.schema.safeParse({ ...c, assigneeAgentId: null, assigneeUserId: userId }).success).toBe(true);
  });

  it("rejects a mismatched company, impersonated agent, board actor or bound run", async () => {
    const api = vi.fn();
    const args = { companyId, taskId, requestId, body: "Ready" };
    const candidates: Array<[McpPrincipal, typeof args]> = [
      [principal, { ...args, companyId: randomUUID() }],
      [{ ...principal, actor: { ...principal.actor, agentId: randomUUID() } }, args],
      [{ ...principal, actor: { ...principal.actor, authorizingUserId: randomUUID() } }, args],
      [{ ...principal, actor: { type: "board", source: "mcp_oauth", userId } }, args],
      [{ ...principal, actor: { ...principal.actor, runId: randomUUID() } }, args],
    ];
    for (const [candidate, input] of candidates) await expect(comment.run(candidate, input, api, origin)).rejects.toThrow("Grok Bot agent connection");
    expect(api).not.toHaveBeenCalled();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVE_TASK_TOOL_NAMES, callProjectTool, projectToolDefinitions } from "../services/project-tools.js";

const ISSUE = "11111111-1111-4111-8111-111111111111";
const BLOCKER = "22222222-2222-4222-8222-222222222222";
const base = {
  apiUrl: "http://paperclip.test", token: "run-token", companyId: "company", issueId: ISSUE,
  agentId: "agent", conversation: false,
};

type Call = { url: string; method: string; body: unknown };
/** A fake Paperclip API that applies PATCHes to one stored issue, like the real route. */
function fakeApi(initial: { status: string }, options: { persist?: boolean; patchStatus?: number } = {}) {
  const issue: Record<string, unknown> = { id: ISSUE, status: initial.status, completedAt: null };
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (method === "GET") return Response.json(issue);
    if (method === "PATCH") {
      if (options.patchStatus && options.patchStatus >= 400) {
        return Response.json({ error: "Agent cannot mutate this issue" }, { status: options.patchStatus });
      }
      if (options.persist !== false) {
        issue.status = body.status;
        if (body.status === "done") issue.completedAt = "2026-12-18T00:00:00.000Z";
      }
      return Response.json({ ...issue, status: body.status });
    }
    if (method === "POST") return Response.json({ id: "comment-1", body: body.body }, { status: 201 });
    throw new Error(`unexpected ${method}`);
  });
  vi.stubGlobal("fetch", fetch);
  return { issue, calls, fetch };
}

afterEach(() => vi.unstubAllGlobals());

describe("legacy adapter task status tools", () => {
  it("offers finish, block and progress tools to task-bound standard runs only", () => {
    const standard = projectToolDefinitions("standard", true).map((tool) => tool.name);
    for (const name of ACTIVE_TASK_TOOL_NAMES) expect(standard).toContain(name);
    expect(projectToolDefinitions("standard", false).map((tool) => tool.name)).not.toContain("finish_task");
    const ask = projectToolDefinitions("ask", true).map((tool) => tool.name);
    expect(ask).not.toContain("finish_task");
    expect(ask).not.toContain("block_task");
  });

  it("finishes the run's task through the API and verifies it by readback", async () => {
    const api = fakeApi({ status: "in_progress" });
    const result = await callProjectTool({ ...base, name: "finish_task", arguments: { idempotencyKey: "k", summary: "Fixed and tested" } });
    expect(result).toEqual({ taskId: ISSUE, status: "done", completedAt: "2026-12-18T00:00:00.000Z", changed: true, verified: true });
    expect(api.calls.map((call) => call.method)).toEqual(["GET", "PATCH", "GET"]);
    expect(api.calls[1]).toMatchObject({ url: `http://paperclip.test/api/issues/${ISSUE}`, body: { status: "done", comment: "Fixed and tested" } });
  });

  it("does not repeat a write that already landed", async () => {
    const api = fakeApi({ status: "done" });
    const result = await callProjectTool({ ...base, name: "finish_task", arguments: { idempotencyKey: "k", summary: "again" } });
    expect(result).toMatchObject({ status: "done", changed: false, verified: true });
    expect(api.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("reports a write the server echoed but did not persist as a failure", async () => {
    fakeApi({ status: "in_progress" }, { persist: false });
    await expect(callProjectTool({ ...base, name: "finish_task", arguments: { idempotencyKey: "k", summary: "done" } }))
      .rejects.toThrow(/NOT saved: readback shows status in_progress/);
  });

  it("surfaces a permission denial instead of claiming success", async () => {
    const api = fakeApi({ status: "in_progress" }, { patchStatus: 403 });
    await expect(callProjectTool({ ...base, name: "finish_task", arguments: { idempotencyKey: "k", summary: "done" } }))
      .rejects.toThrow(/NOT saved: Agent cannot mutate this issue/);
    expect(api.calls.filter((call) => call.method === "PATCH")).toHaveLength(1);
  });

  it("blocks with first-class dependencies and rejects identifiers that are not task ids", async () => {
    const api = fakeApi({ status: "in_progress" });
    await expect(callProjectTool({ ...base, name: "block_task", arguments: { idempotencyKey: "k", reason: "waits", blockedByTaskIds: ["SOAA-10"] } }))
      .rejects.toThrow(/must be task UUIDs/);
    expect(api.fetch).not.toHaveBeenCalled();
    const result = await callProjectTool({ ...base, name: "block_task", arguments: { idempotencyKey: "k", reason: "Waits on the gateway fix", blockedByTaskIds: [BLOCKER] } });
    expect(result).toMatchObject({ status: "blocked", changed: true, verified: true });
    expect(api.calls[1]?.body).toEqual({ status: "blocked", comment: "Waits on the gateway fix", blockedByIssueIds: [BLOCKER] });
  });

  it("records progress as a durable comment and returns its id", async () => {
    const api = fakeApi({ status: "in_progress" });
    const result = await callProjectTool({ ...base, name: "report_progress", arguments: { idempotencyKey: "k", body: "Checkpoint: tests pass" } });
    expect(result).toEqual({ taskId: ISSUE, commentId: "comment-1", verified: true });
    expect(api.calls).toEqual([{ url: `http://paperclip.test/api/issues/${ISSUE}/comments`, method: "POST", body: { body: "Checkpoint: tests pass" } }]);
  });

  it("refuses status changes from a conversation", async () => {
    const api = fakeApi({ status: "in_progress" });
    await expect(callProjectTool({ ...base, conversation: true, name: "finish_task", arguments: { idempotencyKey: "k", summary: "x" } }))
      .rejects.toThrow(/conversation/);
    expect(api.fetch).not.toHaveBeenCalled();
  });
});

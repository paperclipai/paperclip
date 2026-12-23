import { describe, expect, it, vi } from "vitest";
import { McpOAuthError } from "../services/public-mcp/oauth.js";
import { maybeIncludeGrokIntakeOffer, maybeIncludeGrokWakeOffer, previewGrokDirectChatTools } from "../modules/external-agents/grok-wake-offer.js";

describe("Grok direct chat tool preview", () => {
  const coreTools = ["get_task_context", "get_task_history", "paperclip_block", "paperclip_finish", "report_progress"]
    .map(operationId => ({ operationId, inputSchema: { type: "object" } }));
  const extraTool = { operationId: "create_coordinated_tasks", inputSchema: { type: "object" } };

  it("keeps full core definitions and defers only the other operation IDs", () => {
    expect(previewGrokDirectChatTools([extraTool, ...coreTools])).toEqual({
      tools: coreTools, deferredToolIds: [extraTool.operationId],
    });
  });

  it("leaves the complete catalog in place when a core operation is absent", () => {
    expect(previewGrokDirectChatTools([...coreTools.slice(1), extraTool])).toBeUndefined();
    expect(previewGrokDirectChatTools([])).toBeUndefined();
  });

  it("leaves the complete catalog in place when there is nothing to defer", () => {
    expect(previewGrokDirectChatTools(coreTools)).toBeUndefined();
  });
});

describe("maybeIncludeGrokWakeOffer", () => {
  const receipt = { status: "acknowledged", assignmentId: "assignment-1", offerAvailable: true };

  it("returns the offered assignment after the authorized read", async () => {
    const read = vi.fn().mockResolvedValue({ assignmentId: "assignment-1", status: "offered" });

    await expect(maybeIncludeGrokWakeOffer(receipt, true, read)).resolves.toEqual({
      ...receipt,
      assignment: { assignmentId: "assignment-1", status: "offered" },
    });
    expect(read).toHaveBeenCalledWith("assignment-1");
  });

  it("omits an assignment that is no longer offered", async () => {
    const result = await maybeIncludeGrokWakeOffer(receipt, true, async () => ({
      assignmentId: "assignment-1",
      status: "accepted",
    }));

    expect(result).toEqual({ status: "acknowledged", offerAvailable: false });
  });

  it("keeps the acknowledgement successful when authority is lost before the read", async () => {
    const result = await maybeIncludeGrokWakeOffer(receipt, true, async () => {
      throw new McpOAuthError("access_denied", "Assignment authority changed.", 409);
    });

    expect(result).toEqual({ status: "acknowledged", offerAvailable: false });
  });

  it("does not read when the client did not request assignment details", async () => {
    const read = vi.fn();

    await expect(maybeIncludeGrokWakeOffer(receipt, false, read)).resolves.toEqual(receipt);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("Grok intake feedback instructions", () => {
  const assignment = { id: "assignment-1", status: "offered" };
  const coreTools = ["get_task_context", "get_task_history", "paperclip_block", "paperclip_finish", "report_progress"]
    .map(operationId => ({ operationId, inputSchema: { type: "object" } }));

  it("points ID-only callers to the current assignment before they check feedback", async () => {
    const read = vi.fn();
    const receipt = { assignment, instruction: "Read the returned assignment ID." };
    const result = await maybeIncludeGrokIntakeOffer(receipt, "reference", read);
    const feedback = "paperclip_grok_inbox({after: assignmentInboxAfter}) and page with its nextCursor";
    expect(result).toMatchObject({
      assignment,
      message: expect.stringMatching(/paperclip_grok_read.*paperclip_grok_accept.*paperclip_grok_inbox/),
      instruction: expect.stringContaining(feedback),
    });
    expect(result.message).toContain(feedback);
    expect(result).not.toHaveProperty("offer");
    expect(read).not.toHaveBeenCalled();
  });

  it("returns just the available conversation tools and preserves the exact assignment context", async () => {
    const tools = [...coreTools, ...["search_tasks", "search_api", "call_api", "write_document"]
      .map(operationId => ({ operationId, inputSchema: { type: "object" } }))];
    const current = { status: "offered", requestOrigin: "grok_conversation", tools, assignmentInboxAfter: 0,
      toolUsageInstructions: "Read only", instructions: "Keep this unchanged", text: "Find my task" };
    const read = vi.fn().mockResolvedValue(current);
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
    expect(result).toMatchObject({
      offer: { ...current, tools: tools.slice(0, -1), deferredToolIds: ["write_document"],
        toolUsageInstructions: expect.stringMatching(/paperclip_grok_read.*after acceptance[\s\S]*Read only/) },
      message: expect.stringContaining("paperclip_grok_inbox({after: 0})"),
    });
    const explicit = await maybeIncludeGrokIntakeOffer({ assignment }, "full", read);
    expect(explicit.offer).toEqual(current);
    expect(current.tools).toHaveLength(9);
  });

  it("keeps an offer containing only immediate tools", async () => {
    const offer = { status: "offered", requestOrigin: "grok_conversation", tools: coreTools, toolUsageInstructions: "Current" };
    const read = vi.fn().mockResolvedValue(offer);
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
    expect(result.offer).toEqual(offer);
  });

  it("returns the reference when a catalog entry lacks an operation ID", async () => {
    const read = vi.fn().mockResolvedValue({ status: "offered", requestOrigin: "grok_conversation",
      tools: [...coreTools, { inputSchema: { type: "object" } }], toolUsageInstructions: "Current" });
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
    expect(result).not.toHaveProperty("offer");
    expect(result).toMatchObject({ assignment, message: expect.stringContaining("paperclip_grok_read") });
  });

  it("falls back to the assignment ID for other origins or incomplete catalogs and fences stale retries", async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ status: "offered", requestOrigin: "paperclip", tools: [], toolUsageInstructions: "Current" })
      .mockResolvedValueOnce({ status: "offered", requestOrigin: "grok_conversation", tools: [], toolUsageInstructions: "Current" })
      .mockRejectedValueOnce(new McpOAuthError("access_denied", "Assignment authority changed.", 409));
    for (let i = 0; i < 2; i++) {
      const result = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
      expect(result).not.toHaveProperty("offer");
      expect(result).toMatchObject({ assignment, message: expect.stringContaining("paperclip_grok_read") });
    }
    const stale = await maybeIncludeGrokIntakeOffer({ assignment }, "compact", read);
    expect(stale).not.toHaveProperty("offer");
    expect(stale).toMatchObject({ assignment: null, offerAvailable: false });
  });

  it.each([0, 418])("uses the supplied inbox anchor %i without an extra read", async after => {
    const offer = { assignmentId: assignment.id, status: "offered", assignmentInboxAfter: after };
    const read = vi.fn().mockResolvedValue(offer);
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "full", read);
    expect(result).toMatchObject({
      offer,
      message: expect.stringContaining(`paperclip_grok_inbox({after: ${after}}) and page with its nextCursor`),
    });
    expect(result).not.toHaveProperty("instruction");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([-1, 0.5, "418", Number.MAX_SAFE_INTEGER + 1])("omits feedback guidance for invalid inbox cursor %p", async after => {
    const offer = { assignmentId: assignment.id, status: "offered", assignmentInboxAfter: after };
    const read = vi.fn().mockResolvedValue(offer);
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "full", read);
    expect(result).toMatchObject({ offer, message: expect.not.stringContaining("paperclip_grok_inbox") });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not invent an anchor or direct absent and accepted assignments to accept", async () => {
    const read = vi.fn().mockResolvedValue({ status: "offered" });
    const queued = { assignment: null, message: "queued" };
    await expect(maybeIncludeGrokIntakeOffer(queued, "reference", read)).resolves.toBe(queued);
    const accepted = { assignment: { ...assignment, status: "accepted" }, instruction: "old" };
    await expect(maybeIncludeGrokIntakeOffer(accepted, "reference", read)).resolves.toMatchObject({
      instruction: expect.stringContaining("without accepting again"),
    });
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, "full", read);
    expect(result).toMatchObject({ message: expect.not.stringContaining("after:") });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

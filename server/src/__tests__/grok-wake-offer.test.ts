import { describe, expect, it, vi } from "vitest";
import { McpOAuthError } from "../services/public-mcp/oauth.js";
import { compactGrokChatOffer, maybeIncludeGrokIntakeOffer, maybeIncludeGrokWakeOffer, previewGrokDirectChatTools } from "../modules/external-agents/grok-wake-offer.js";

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

  const notes = {
    paperclipTaskMarkdownAssignment: "Full end note",
    paperclipGrokChatOfferMarkdown: "Short end note",
  };
  const history = "The user quoted Full end note from a prior message. This history stays.";
  const model = {
    schema: "paperclip.native-model-envelope.v3",
    task: { prompt: `${history}\n\n${notes.paperclipTaskMarkdownAssignment}` },
    completionContract: { objective: "Use the same criterion", criteria: [{ id: "A", requirement: "User criteria" }] },
  };
  const projectCompact = (prompt: string, tools = coreTools) => compactGrokChatOffer({
    context: notes, tools, assignmentInboxAfter: 10,
    projection: {
      text: JSON.stringify({ ...model, task: { prompt } }),
      completionContract: { revision: "2", criterionIds: ["A"] },
    },
  });

  it("replaces only the rendered task-note suffix and preserves user context and completion criteria", () => {
    const offer = projectCompact(model.task.prompt);
    expect(JSON.parse(offer!.text)).toEqual({
      ...model, task: { prompt: `${history}\n\n${notes.paperclipGrokChatOfferMarkdown}` },
    });
    expect(offer?.deferredToolIds).toEqual(["paperclip_block", "paperclip_finish", "report_progress"]);
    expect(offer?.replyReport.arguments.completionClaim).toMatchObject({
      contractRevision: "2", criteria: [{ criterionId: "A", status: "passed" }],
    });
  });

  it("keeps the full offer for supplemental context or missing required tools", () => {
    expect(projectCompact(`${model.task.prompt}\n\nSupplemental inputs`)).toBeUndefined();
    expect(projectCompact(model.task.prompt, coreTools.slice(1))).toBeUndefined();
  });
});

describe("maybeIncludeGrokWakeOffer", () => {
  const receipt = { status: "acknowledged", assignmentId: "assignment-1", offerAvailable: true };

  it("uses the default only for a compact direct chat offer", async () => {
    const ordinary = { assignmentId: "assignment-1", status: "offered" };
    await expect(maybeIncludeGrokWakeOffer(receipt, "compact", async () => ordinary)).resolves.toEqual(receipt);
    const compact = { ...ordinary, offerView: "compact_direct_chat" };
    await expect(maybeIncludeGrokWakeOffer(receipt, "compact", async () => compact)).resolves.toEqual({
      ...receipt, assignment: compact,
    });
  });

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

  it("points ID-only callers to the current assignment before they check feedback", async () => {
    const read = vi.fn();
    const receipt = { assignment, instruction: "Read the returned assignment ID." };
    const result = await maybeIncludeGrokIntakeOffer(receipt, false, read);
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

  it.each([0, 418])("uses the supplied inbox anchor %i without an extra read", async after => {
    const offer = { assignmentId: assignment.id, status: "offered", assignmentInboxAfter: after };
    const read = vi.fn().mockResolvedValue(offer);
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, true, read);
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
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, true, read);
    expect(result).toMatchObject({ offer, message: expect.not.stringContaining("paperclip_grok_inbox") });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not invent an anchor or direct absent and accepted assignments to accept", async () => {
    const read = vi.fn().mockResolvedValue({ status: "offered" });
    const queued = { assignment: null, message: "queued" };
    await expect(maybeIncludeGrokIntakeOffer(queued, false, read)).resolves.toBe(queued);
    const accepted = { assignment: { ...assignment, status: "accepted" }, instruction: "old" };
    await expect(maybeIncludeGrokIntakeOffer(accepted, false, read)).resolves.toMatchObject({
      instruction: expect.stringContaining("without accepting again"),
    });
    const result = await maybeIncludeGrokIntakeOffer({ assignment }, true, read);
    expect(result).toMatchObject({ message: expect.not.stringContaining("after:") });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

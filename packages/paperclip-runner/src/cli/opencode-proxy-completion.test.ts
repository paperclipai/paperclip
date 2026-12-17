import { describe, expect, it, vi } from "vitest";
import { openCodeProxyCompletionFeedback, openCodeProxyOffersCompletionTools } from "./opencode-proxy-input.js";
import type { PrpStructuredRunResult } from "../protocol/replay-contract.js";

const result = { reportedWorkDisposition: "done" } as PrpStructuredRunResult;
const call = { tool: "paperclip_finish", callId: "call-finish", threadId: "thread", turnId: "turn" };

describe("OpenCode completion tools", () => {
  it("are offered only when the controller's catalog has them", () => {
    expect(openCodeProxyOffersCompletionTools([])).toBe(false);
    expect(openCodeProxyOffersCompletionTools([{ name: "request_human_input" }])).toBe(false);
    expect(openCodeProxyOffersCompletionTools([{ name: "documents.read" }, { name: "paperclip_finish" }, { name: "paperclip_block" }])).toBe(true);
    // A controller that sends no catalog keeps the earlier behavior.
    expect(openCodeProxyOffersCompletionTools(undefined)).toBe(true);
  });
});

describe("OpenCode controller completion feedback", () => {
  it.each(["paperclip_finish", "paperclip_block"])("preserves %s identity and exact accepted response text", async tool => {
    const feedback = "Include [Saved document](/PAP/issues/PAP-1#document-plan) in your final response.";
    const request = vi.fn().mockResolvedValue({ success: true, contentItems: [{ type: "inputText", text: feedback }] });
    await expect(openCodeProxyCompletionFeedback(request)(result, { ...call, tool })).resolves.toBe(feedback);
    expect(request).toHaveBeenCalledExactlyOnceWith("item/tool/call", { ...call, tool, arguments: result }, undefined);
  });

  it("withdraws an abandoned completion through its signal without sending the signal as data", async () => {
    const client = new AbortController();
    const request = vi.fn((_method: string, _params: Record<string, unknown>, signal?: AbortSignal) =>
      new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("abandoned before dispatch")))));
    const pending = openCodeProxyCompletionFeedback(request)(result, { ...call, signal: client.signal });
    client.abort();
    await expect(pending).rejects.toThrow("abandoned before dispatch");
    expect(request).toHaveBeenCalledExactlyOnceWith("item/tool/call", { ...call, arguments: result }, client.signal);
  });

  it("preserves the controller rejection for same-turn correction", async () => {
    const request = vi.fn().mockResolvedValue({ success: false, contentItems: [{ type: "inputText", text: "Resolve the pending approval first." }] });
    await expect(openCodeProxyCompletionFeedback(request)(result, call)).rejects.toThrow("Resolve the pending approval first.");
  });

  it.each(["paperclip_finish", "paperclip_block"])("rejects a stopped %s with a typed cancellation", async tool => {
    const message = "Paperclip stopped the active provider turn";
    const request = vi.fn().mockResolvedValue({
      success: false, outcome: "cancelled", contentItems: [{ type: "inputText", text: message }],
    });
    await expect(openCodeProxyCompletionFeedback(request)(result, { ...call, tool }))
      .rejects.toMatchObject({ name: "OpenCodeStoppedToolError", message });
  });

  it.each([null, { accepted: true }, { success: true }, { success: true, contentItems: [{ type: "inputText", text: "" }] }, { success: true, contentItems: [{ type: "image", text: "accepted" }] }])("fails closed for malformed acceptance %j", async response => {
    await expect(openCodeProxyCompletionFeedback(vi.fn().mockResolvedValue(response))(result, call)).rejects.toThrow(/Completion controller/);
  });
});

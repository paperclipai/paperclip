import { describe, expect, it, vi } from "vitest";
import { createGrokLiveSteering, grokInterjectRequest } from "./grok-live-steering.js";

/** The message shapes come from Grok Build 1.0.13 runs against a local model. */
function session() {
  const cancel = vi.fn();
  const steering = createGrokLiveSteering(cancel);
  steering.begin("s1");
  steering.observe("outbound", { id: 7, method: "session/prompt", params: { sessionId: "s1" } });
  const update = (value: Record<string, unknown>, sessionId = "s1") =>
    steering.observe("inbound", { method: "session/update", params: { sessionId, update: value } });
  const notify = (sessionUpdate: string) =>
    steering.observe("inbound", { method: "_x.ai/session_notification", params: { sessionId: "s1", update: { sessionUpdate } } });
  return {
    steering, cancel, update,
    text: () => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } }),
    callEnded: () => notify("response_completed"),
    tool: () => update({ sessionUpdate: "tool_call", toolCallId: "t1" }),
    toolDone: () => update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }),
    reads: () => steering.takeReads().length,
  };
}

describe("Grok live steering", () => {
  it("sends a message that starts with a slash as text, not as a command", () => {
    expect(grokInterjectRequest("s1", "/compact", "i1").params).toEqual({ sessionId: "s1", text: "Message:\n/compact", interjectionId: "i1" });
    const { accepted } = grokInterjectRequest("s1", "Update", "i1");
    expect([accepted({ status: "queued" }), accepted({ result: { status: "queued" } }), accepted({ status: "dropped" }), accepted({})])
      .toEqual([true, true, false, false]);
  });

  it("reports messages sent during a command as read when the next model call answers", () => {
    const grok = session();
    grok.callEnded();
    expect(grok.reads()).toBe(1);
    grok.tool();
    for (let index = 0; index < 3; index += 1) grok.steering.steered();
    grok.toolDone();
    expect(grok.reads()).toBe(0);
    grok.text();
    expect(grok.reads()).toBe(3);
  });

  it("does not report a message sent during a model call as read by that call", () => {
    const grok = session();
    grok.text();
    expect(grok.reads()).toBe(1);
    grok.steering.steered();
    grok.text();
    grok.callEnded();
    expect(grok.reads()).toBe(0);
    grok.text();
    expect(grok.reads()).toBe(1);
  });

  it("ignores the output of a subagent session", () => {
    const grok = session();
    grok.update({ sessionUpdate: "agent_message_chunk" }, "child");
    expect(grok.reads()).toBe(0);
  });

  it("cancels only the turn that Grok starts for a message that missed its turn", () => {
    const grok = session();
    const queue = (runningPromptId: string, sessionId = "s1") => grok.steering.observe("inbound", {
      method: "_x.ai/queue/changed", params: { sessionId, entries: [], runningPromptId } });
    queue("9bc145be-38c9-4295-b638-8f0c0dffaae8");
    queue("interject-fallback-01a2b951", "other");
    expect(grok.cancel).not.toHaveBeenCalled();
    expect(grok.steering.turnAnswered()).toBe(false);
    grok.steering.observe("inbound", { id: 7, result: { stopReason: "end_turn" } });
    expect(grok.steering.turnAnswered()).toBe(true);
    queue("interject-fallback-01a2b951");
    expect(grok.cancel).toHaveBeenCalledExactlyOnceWith("s1");
  });
});

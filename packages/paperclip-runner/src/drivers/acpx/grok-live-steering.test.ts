import { describe, expect, it, vi } from "vitest";
import { createGrokLiveSteering, grokBackgroundCommandRequest, grokInterjectRequest } from "./grok-live-steering.js";

/** The message shapes come from Grok Build 1.0.13 runs against a local model. */
function session() {
  const cancel = vi.fn();
  const background = vi.fn();
  const steering = createGrokLiveSteering({ cancelStrayTurn: cancel, backgroundCommand: background });
  steering.begin("s1");
  steering.observe("outbound", { id: 7, method: "session/prompt", params: { sessionId: "s1" } });
  const update = (value: Record<string, unknown>, sessionId = "s1") =>
    steering.observe("inbound", { method: "session/update", params: { sessionId, update: value } });
  const notify = (sessionUpdate: string) =>
    steering.observe("inbound", { method: "_x.ai/session_notification", params: { sessionId: "s1", update: { sessionUpdate } } });
  return {
    steering, cancel, background, update,
    text: () => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } }),
    callEnded: () => notify("response_completed"),
    tool: (name = "run_terminal_command") => update({ sessionUpdate: "tool_call", toolCallId: "t1", _meta: { "x.ai/tool": { name } } }),
    permitted: () => steering.observe("inbound", { method: "_x.ai/session_notification",
      params: { sessionId: "s1", update: { sessionUpdate: "interaction_resolved", tool_call_id: "t1" } } }),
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

  it("moves a running command to the background when a message arrives", () => {
    const grok = session();
    grok.callEnded();
    grok.tool();
    grok.permitted();
    expect(grok.background).not.toHaveBeenCalled();
    grok.steering.steered();
    expect(grok.background).toHaveBeenCalledExactlyOnceWith("s1", "t1");
    expect(grokBackgroundCommandRequest("s1", "t1")).toEqual({ method: "_x.ai/terminal/background", params: { sessionId: "s1", terminalId: "t1" } });
    grok.toolDone();
    grok.steering.steered();
    expect(grok.background).toHaveBeenCalledOnce();
  });

  it("moves a command to the background when it starts with a message still unread", () => {
    const grok = session();
    grok.text();
    grok.steering.steered();
    grok.callEnded();
    grok.tool();
    expect(grok.background).not.toHaveBeenCalled();
    grok.permitted();
    expect(grok.background).toHaveBeenCalledExactlyOnceWith("s1", "t1");
  });

  it("leaves other tools in the foreground", () => {
    const grok = session();
    grok.callEnded();
    grok.tool("web_search");
    grok.steering.steered();
    grok.permitted();
    expect(grok.background).not.toHaveBeenCalled();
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

  it.each(["task-completed-t1", "notifications-01a2ba15"])("cancels the turn that Grok starts when a background command ends (%s)", (runningPromptId) => {
    const grok = session();
    grok.steering.observe("inbound", { method: "_x.ai/queue/changed", params: { sessionId: "s1", entries: [], runningPromptId } });
    expect(grok.cancel).toHaveBeenCalledExactlyOnceWith("s1");
  });

  it("latches backgrounded work when a command is backgrounded or a stray turn is cancelled", () => {
    const quiet = session();
    expect((quiet.steering as unknown as { hasBackgroundedWork(): boolean }).hasBackgroundedWork()).toBe(false);
    quiet.tool();
    expect((quiet.steering as unknown as { hasBackgroundedWork(): boolean }).hasBackgroundedWork()).toBe(true);
    quiet.toolDone();
    expect((quiet.steering as unknown as { hasBackgroundedWork(): boolean }).hasBackgroundedWork()).toBe(false);

    const backgrounded = session();
    backgrounded.callEnded();
    backgrounded.tool();
    backgrounded.permitted();
    backgrounded.steering.steered();
    backgrounded.toolDone();
    expect((backgrounded.steering as unknown as { hasBackgroundedWork(): boolean }).hasBackgroundedWork()).toBe(true);
    backgrounded.steering.begin("s1");
    expect((backgrounded.steering as unknown as { hasBackgroundedWork(): boolean }).hasBackgroundedWork()).toBe(true);

    const stray = session();
    stray.steering.observe("inbound", { method: "_x.ai/queue/changed", params: { sessionId: "s1", entries: [], runningPromptId: "task-completed-t1" } });
    expect((stray.steering as unknown as { hasBackgroundedWork(): boolean }).hasBackgroundedWork()).toBe(true);

    const nativeBgCmd = session();
    nativeBgCmd.tool();
    nativeBgCmd.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      rawOutput: { type: "BackgroundTaskStarted", terminalId: "t1" },
    });
    expect(nativeBgCmd.steering.hasBackgroundedWork()).toBe(true);

    const subagent = session();
    subagent.update({
      sessionUpdate: "tool_call",
      toolCallId: "spawn-1",
      title: "spawn_subagent",
      rawInput: { description: "Audit", subagent_type: "explore", background: true },
      _meta: { "x.ai/tool": { name: "spawn_subagent" } },
    });
    expect(subagent.steering.hasBackgroundedWork()).toBe(true);
    subagent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "spawn-1",
      status: "completed",
      rawOutput: { type: "Text", text: "Subagent started in background.\nsubagent_id: sess-child-1\ntype: explore" },
    });
    expect(subagent.steering.hasBackgroundedWork()).toBe(true);
    subagent.steering.observe("inbound", {
      method: "_x.ai/session_notification",
      params: { sessionId: "sess-child-1", update: { sessionUpdate: "subagent_finished", status: "completed" } },
    });
    expect(subagent.steering.hasBackgroundedWork()).toBe(false);
  });
});

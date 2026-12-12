import { describe, expect, it } from "vitest";

import {
  describePriorSandboxLeaseStatuses,
  describeUnansweredToolInputs,
  isToolInputEvent,
  toolInputCallId,
} from "./native-unanswered-tool-inputs.js";

function toolInput(sourceEventId: string, operationId: string, callId: string, eventType = "semantic_tool.input") {
  return {
    sourceEventId,
    eventType,
    envelope: {
      payload: {
        payload: {
          semantic_tool: {
            phase: "input",
            operationId,
            callId,
            input: { secret: "tool input body must never be reported" },
          },
        },
      },
    },
  };
}

function result(sourceEventId: string, callId: string, status: string) {
  return {
    type: "semantic_tool.result",
    status,
    payload: { sourceEventId, callId, operationId: "ignored", result: { body: "never reported" } },
  };
}

describe("toolInputCallId", () => {
  it("reads the provider call ID of a saved tool input and rejects a missing or empty one", () => {
    expect(toolInputCallId(toolInput("e1", "connections_search", "call-1"))).toBe("call-1");
    expect(toolInputCallId(toolInput("e2", "connections_search", "", "mcp_app.tool_input"))).toBeNull();
    expect(toolInputCallId({ sourceEventId: "e3", eventType: "semantic_tool.input", envelope: {} })).toBeNull();
  });
});

describe("describeUnansweredToolInputs", () => {
  it("names the operation and the state of its journaled answer", () => {
    const events = [
      toolInput("e1", "paperclip_finish", "c1"),
      toolInput("e2", "paperclip_call_assigned_tool", "c2"),
      toolInput("e3", "paperclip_finish", "c3"),
    ];
    const commands = [result("e1", "c1", "rejected"), result("e3", "c3", "pending")];
    expect(describeUnansweredToolInputs(events, commands)).toBe(
      "semantic.paperclip_call_assigned_tool.no_result,semantic.paperclip_finish.result_pending,"
      + "semantic.paperclip_finish.result_rejected",
    );
  });

  it("reports a result bound only by call ID, and hides app tool names and payloads", () => {
    const events = [
      toolInput("e1", "app_mcp_github_create_review_a1b2", "c1", "mcp_app.tool_input"),
      toolInput("e2", "paperclip_block", "c2"),
    ];
    const commands = [result("other-event", "c2", "completed")];
    const described = describeUnansweredToolInputs(events, commands);
    expect(described).toBe("mcp_app.other.no_result,semantic.paperclip_block.result_unbound");
    expect(described).not.toContain("github");
    expect(described).not.toContain("secret");
    expect(described).not.toContain("c1");
  });

  it("reports an unknown name that looks like a Paperclip operation as other", () => {
    const described = describeUnansweredToolInputs([toolInput("e1", "paperclip_private_customer_name", "c1")], []);
    expect(described).toBe("semantic.other.no_result");
    expect(described).not.toContain("customer");
  });

  it("bounds the list and reports unknown statuses as other", () => {
    const events = ["paperclip_finish", "paperclip_block", "report_progress", "request_human_input", "set_task_monitor"]
      .map((operation, index) => toolInput(`e${index}`, operation, `c${index}`));
    expect(describeUnansweredToolInputs(events, [result("e0", "c0", "weird")])).toBe(
      "semantic.paperclip_block.no_result,semantic.paperclip_finish.result_other,semantic.report_progress.no_result,"
      + "semantic.request_human_input.no_result,+1",
    );
  });

  it("recognizes only tool input events", () => {
    expect(isToolInputEvent({ eventType: "semantic_tool.input" })).toBe(true);
    expect(isToolInputEvent({ eventType: "mcp_app.tool_input" })).toBe(true);
    expect(isToolInputEvent({ eventType: "semantic_tool.result" })).toBe(false);
  });
});

describe("describePriorSandboxLeaseStatuses", () => {
  it("names each lease state that keeps the prior Runner from counting as gone", () => {
    const released = new Date();
    expect(describePriorSandboxLeaseStatuses([
      { status: "retained", releasedAt: null, cleanupStatus: null, providerLeaseId: "old" },
      { status: "released", releasedAt: released, cleanupStatus: "failed", providerLeaseId: "older" },
      { status: "active", releasedAt: null, cleanupStatus: null, providerLeaseId: "current" },
      { status: "mystery", releasedAt: released, cleanupStatus: "success", providerLeaseId: "x" },
    ], "current")).toBe("active_unreleased_current,other,released_cleanup_failed,retained_unreleased");
  });

  it("reports a run without leases", () => {
    expect(describePriorSandboxLeaseStatuses([])).toBe("none");
  });
});

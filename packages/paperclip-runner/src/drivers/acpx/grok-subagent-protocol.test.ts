import { describe, expect, it } from "vitest";
import { createGrokSubagentProtocolGuard } from "./grok-subagent-protocol.js";

describe("Grok subagent protocol guard", () => {
  it("links child tool updates to their parent spawn_subagent call and suppresses child text chunks", () => {
    const guard = createGrokSubagentProtocolGuard();

    // Open parent session
    guard("outbound", { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/ws" } });
    guard("inbound", { jsonrpc: "2.0", id: 1, result: { sessionId: "sess-parent" } });

    // Parent calls spawn_subagent in background
    guard("inbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-spawn-1",
          title: "spawn_subagent",
          rawInput: { description: "Read alpha", subagent_type: "explore", background: true },
          _meta: { "x.ai/tool": { name: "spawn_subagent" } },
        },
      },
    });
    guard("inbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-spawn-1",
          status: "completed",
          rawOutput: {
            type: "Text",
            text: "Subagent started in background.\nsubagent_id: sess-child-1\ntype: explore",
          },
        },
      },
    });

    // Child emits a tool_call -> annotated with parentToolCallId
    const childTool: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-child-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-child-read",
          title: "read_file",
          _meta: { "x.ai/tool": { name: "read_file" } },
        },
      },
    };
    guard("inbound", childTool);
    const childUpdate = (childTool.params as { update: Record<string, unknown> }).update;
    expect(childUpdate.sessionUpdate).toBe("tool_call");
    expect((childUpdate._meta as Record<string, unknown>).paperclipGrokSubagent).toEqual({
      parentToolCallId: "call-spawn-1",
      childSessionId: "sess-child-1",
    });

    // Child emits agent_message_chunk -> suppressed so it does not pollute parent assistant text
    const childText: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-child-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "child internal text" },
        },
      },
    };
    guard("inbound", childText);
    expect(childText.method).toBe("_paperclip/grok_child_ignored");

    // Parent agent_message_chunk remains untouched
    const parentText: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "parent final text" },
        },
      },
    };
    guard("inbound", parentText);
    expect(parentText.method).toBe("session/update");
    expect((parentText.params as { update: Record<string, unknown> }).update.sessionUpdate).toBe(
      "agent_message_chunk",
    );
  });

  it("correlates foreground subagents via _x.ai/session_notification subagent_spawned", () => {
    const guard = createGrokSubagentProtocolGuard();
    guard("outbound", {
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: "sess-parent", prompt: [] },
    });

    guard("inbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-fg-1",
          title: "spawn_subagent",
          rawInput: { description: "Read alpha", subagent_type: "explore", background: false },
          _meta: { "x.ai/tool": { name: "spawn_subagent" } },
        },
      },
    });
    guard("inbound", {
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "subagent_spawned",
          subagent_id: "sess-child-fg",
          child_session_id: "sess-child-fg",
          subagent_type: "explore",
          description: "Read alpha",
        },
      },
    });

    const childTool: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-child-fg",
        update: { sessionUpdate: "tool_call", toolCallId: "call-child-1", title: "list_dir" },
      },
    };
    guard("inbound", childTool);
    const meta = ((childTool.params as { update: Record<string, unknown> }).update._meta ?? {}) as Record<
      string,
      unknown
    >;
    expect(meta.paperclipGrokSubagent).toEqual({
      parentToolCallId: "call-fg-1",
      childSessionId: "sess-child-fg",
    });
  });

  it("drops failed spawn_subagent calls from pendingSpawns so retries bind to the new call", () => {
    const guard = createGrokSubagentProtocolGuard();
    guard("outbound", {
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: "sess-parent", prompt: [] },
    });

    // First spawn fails before a child session is created.
    guard("inbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-failed-1",
          title: "spawn_subagent",
          rawInput: { description: "Read alpha", subagent_type: "explore" },
          _meta: { "x.ai/tool": { name: "spawn_subagent" } },
        },
      },
    });
    guard("inbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-failed-1",
          status: "failed",
        },
      },
    });

    // Retried spawn with the exact same description and subagent_type succeeds.
    guard("inbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-retry-2",
          title: "spawn_subagent",
          rawInput: { description: "Read alpha", subagent_type: "explore" },
          _meta: { "x.ai/tool": { name: "spawn_subagent" } },
        },
      },
    });
    guard("inbound", {
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "subagent_spawned",
          subagent_id: "sess-child-retry",
          child_session_id: "sess-child-retry",
          subagent_type: "explore",
          description: "Read alpha",
        },
      },
    });

    // A later update on the bound spawn call without rawOutput does not re-add it to pendingSpawns.
    guard("inbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-retry-2",
          title: "Read alpha",
        },
      },
    });

    const childTool: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-child-retry",
        update: { sessionUpdate: "tool_call", toolCallId: "call-child-retry", title: "read_file" },
      },
    };
    guard("inbound", childTool);
    const meta = ((childTool.params as { update: Record<string, unknown> }).update._meta ?? {}) as Record<
      string,
      unknown
    >;
    expect(meta.paperclipGrokSubagent).toEqual({
      parentToolCallId: "call-retry-2",
      childSessionId: "sess-child-retry",
    });
  });
});

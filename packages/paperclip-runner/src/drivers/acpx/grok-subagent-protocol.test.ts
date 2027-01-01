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
    const spawnNotification: Record<string, unknown> = {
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
          model: "grok-4.7",
        },
      },
    };
    guard("inbound", spawnNotification);
    expect(spawnNotification.method).toBe("session/update");
    expect((spawnNotification.params as { update: Record<string, unknown> }).update).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-fg-1",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-fg-1",
          childSessionId: "sess-child-fg",
          event: "spawned",
          model: "grok-4.7",
          subagentType: "explore",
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

  it("rewrites correlated subagent_progress and subagent_finished notifications to parent tool_call_update frames", () => {
    const guard = createGrokSubagentProtocolGuard();
    guard("outbound", {
      jsonrpc: "2.0",
      id: 4,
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
          toolCallId: "call-bg-1",
          title: "spawn_subagent",
          rawInput: { description: "Audit repo", subagent_type: "explore", background: true },
          _meta: { "x.ai/tool": { name: "spawn_subagent" } },
        },
      },
    });
    // Background launch output binds childSessionId before subagent_spawned arrives.
    guard("inbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-bg-1",
          status: "completed",
          rawOutput: {
            type: "Text",
            text: "Subagent started in background.\nsubagent_id: sess-child-bg\ntype: explore",
          },
        },
      },
    });

    // subagent_spawned arriving after bind still forwards model to parentToolCallId.
    const lateSpawned: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "subagent_spawned",
          child_session_id: "sess-child-bg",
          subagent_type: "explore",
          description: "Audit repo",
          model: "grok-4.7",
        },
      },
    };
    guard("inbound", lateSpawned);
    expect(lateSpawned.method).toBe("session/update");
    expect((lateSpawned.params as { update: Record<string, unknown> }).update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-bg-1",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-bg-1",
          childSessionId: "sess-child-bg",
          event: "spawned",
          model: "grok-4.7",
        },
      },
    });

    const progressNotification: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "subagent_progress",
          child_session_id: "sess-child-bg",
          duration_ms: 4200,
          turn_count: 2,
          tool_call_count: 3,
          tokens_used: 1850,
          context_usage_pct: 12.5,
          tools_used: ["list_dir", "read_file", "grep_search"],
        },
      },
    };
    guard("inbound", progressNotification);
    expect(progressNotification.method).toBe("session/update");
    expect((progressNotification.params as { update: Record<string, unknown> }).update).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-bg-1",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-bg-1",
          childSessionId: "sess-child-bg",
          event: "progress",
          progress: {
            durationMs: 4200,
            turnCount: 2,
            toolCallCount: 3,
            tokensUsed: 1850,
            contextUsagePct: 12.5,
            toolsUsed: ["list_dir", "read_file", "grep_search"],
          },
        },
      },
    });

    const finishedNotification: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "subagent_finished",
          child_session_id: "sess-child-bg",
          status: "completed",
          output: "Found 5 files\n\n<subagent_meta>id=sess-child-bg</subagent_meta>",
          duration_ms: 6100,
          tool_calls: 4,
          tokens_used: 2400,
        },
      },
    };
    guard("inbound", finishedNotification);
    expect(finishedNotification.method).toBe("session/update");
    expect((finishedNotification.params as { update: Record<string, unknown> }).update).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-bg-1",
      rawOutput: {
        type: "SubagentFinished",
        output: "Found 5 files\n\n<subagent_meta>id=sess-child-bg</subagent_meta>",
      },
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-bg-1",
          childSessionId: "sess-child-bg",
          event: "finished",
          status: "completed",
        },
      },
    });

    // Uncorrelated child notifications remain untouched.
    const unknownProgress: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "subagent_progress",
          child_session_id: "sess-unknown",
          tool_call_count: 1,
        },
      },
    };
    guard("inbound", unknownProgress);
    expect(unknownProgress.method).toBe("_x.ai/session_notification");
  });

  it("keeps a command completed when its output arrives after it moved to the background", () => {
    const guard = createGrokSubagentProtocolGuard();
    const update = (toolCallId: string, status: string, rawOutput: Record<string, unknown>) => {
      const message = { method: "session/update", params: { sessionId: "sess-parent",
        update: { sessionUpdate: "tool_call_update", toolCallId, status, rawOutput } as Record<string, unknown> } };
      guard("inbound", message);
      return message.params.update;
    };
    const output = { type: "Bash", output: [111, 107] };
    expect(update("call-1", "in_progress", output).status).toBe("in_progress");
    expect(update("call-1", "completed", { type: "BackgroundTaskStarted", task_id: "call-1" }).status).toBe("completed");
    expect(update("call-1", "in_progress", output)).toMatchObject({ status: "completed", rawOutput: "ok" });
    expect(update("call-2", "in_progress", output).status).toBe("in_progress");
  });

  it("retains the latest 32 tools_used entries and decodes Grok Bash UTF-8 byte arrays", () => {
    const guard = createGrokSubagentProtocolGuard();
    guard("outbound", {
      jsonrpc: "2.0",
      id: 5,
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
          toolCallId: "call-many-tools",
          title: "spawn_subagent",
          rawInput: { description: "Long run", subagent_type: "explore", background: true },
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
          child_session_id: "sess-many",
          subagent_type: "explore",
          description: "Long run",
          model: "grok-4.7",
        },
      },
    });

    const toolsUsed = Array.from({ length: 40 }, (_, i) => `tool_${i + 1}`);
    const progress: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: {
        sessionId: "sess-parent",
        update: {
          sessionUpdate: "subagent_progress",
          child_session_id: "sess-many",
          tool_call_count: 40,
          tools_used: toolsUsed,
        },
      },
    };
    guard("inbound", progress);
    const meta = (
      (progress.params as { update: { _meta: { paperclipGrokSubagent: { progress: { toolsUsed: string[] } } } } })
        .update._meta.paperclipGrokSubagent
    );
    expect(meta.progress.toolsUsed).toHaveLength(32);
    expect(meta.progress.toolsUsed[0]).toBe("tool_9");
    expect(meta.progress.toolsUsed.at(-1)).toBe("tool_40");

    // Child Bash tool_call_update decodes UTF-8 byte array rawOutput in-place.
    const childBash: Record<string, unknown> = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-many",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-child-bash",
          status: "completed",
          rawOutput: { type: "Bash", output: Array.from(Buffer.from("   5 files\n", "utf8")) },
        },
      },
    };
    guard("inbound", childBash);
    expect((childBash.params as { update: Record<string, unknown> }).update.rawOutput).toBe("   5 files\n");
  });
});

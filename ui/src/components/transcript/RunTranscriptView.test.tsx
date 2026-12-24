// @vitest-environment node

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { parseAcpxStdoutLine } from "@paperclipai/adapter-utils/acpx-engine/ui";
import { buildTranscript, type RunLogChunk, type TranscriptEntry } from "../../adapters";
import type { ToolRunDecision } from "@paperclipai/shared";
import { ThemeProvider } from "../../context/ThemeContext";
import { LIVE_TRANSCRIPT_RENDER_LIMIT } from "../../lib/live-log-buffer";
import { RunTranscriptView, keyTranscriptBlocks, normalizeTranscript } from "./RunTranscriptView";

describe("RunTranscriptView", () => {
  it("folds interleaved provider tool updates in first-seen order without changing raw history", () => {
    let idReads = 0;
    const count = LIVE_TRANSCRIPT_RENDER_LIMIT + 1;
    const tool = (executionId: string, status: "running" | "failed" | "completed", output: string): TranscriptEntry => ({
      kind: "provider_activity", ts: "2026-03-12T00:00:00.000Z", family: "tool_execution",
      eventType: status === "running" ? "tool.execution.progressed" : "tool.execution.completed",
      status, title: "Tool execution", summary: "Bash", payload: {
        get executionId() {
          if (++idReads > count * 24) throw new Error("Too many execution ID reads");
          return executionId;
        },
        output,
      },
    });
    const entries = Array.from({ length: count }, (_, i) => tool(String(i), "running", "null"));
    for (let i = count - 1; i >= 0; i--) {
      entries.push(tool(String(i), "running", "null"), tool(String(i), i ? "completed" : "failed", String(i)));
    }
    const blocks = normalizeTranscript(entries, false);
    expect(blocks).toHaveLength(count);
    expect(idReads).toBeGreaterThanOrEqual(entries.length);
    expect(blocks[0]).toMatchObject({ status: "failed", payload: { output: "0" } });
    expect(blocks.at(-1)).toMatchObject({ status: "completed", payload: { output: String(count - 1) } });
    expect(entries[0]).toMatchObject({ status: "running", payload: { output: "null" } });
    expect(normalizeTranscript([tool("", "running", ""), tool("", "completed", "ok")], false)).toHaveLength(2);
    const html = renderToStaticMarkup(<RunTranscriptView entries={entries} streaming limit={LIVE_TRANSCRIPT_RENDER_LIMIT} />);
    expect(html.match(/data-provider-family="tool_execution"/g)).toHaveLength(LIVE_TRANSCRIPT_RENDER_LIMIT);
    expect(html.includes("✕")).toBe(true);
  });

  it("renders provider activity semantically without dumping the payload", () => {
    const html = renderToStaticMarkup(<RunTranscriptView entries={[{ kind: "provider_activity", ts: "2026-08-21T12:00:00.000Z", family: "plan", eventType: "plan.updated", status: "completed", title: "Plan", summary: "Plan completed", payload: { steps: [{ stepId: "s1", body: "Validate schemas", status: "completed" }], hiddenSecret: "must-not-render" } }]} />);
    expect(html).toContain("Plan");
    expect(html).toContain("Plan completed");
    expect(html).not.toContain("must-not-render");
  });
  it("folds repeated tool_call status updates for the same toolUseId into one block", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "tool_call",
        ts: "2026-03-12T00:00:00.000Z",
        name: "read",
        toolUseId: "tool-1",
        input: { text: "read README.md", status: "pending" },
      },
      {
        kind: "tool_call",
        ts: "2026-03-12T00:00:01.000Z",
        name: "read",
        toolUseId: "tool-1",
        input: { status: "in_progress" },
      },
      {
        kind: "tool_call",
        ts: "2026-03-12T00:00:02.000Z",
        name: "search",
        toolUseId: "tool-2",
        input: { text: "grep TODO", status: "pending" },
      },
      {
        kind: "tool_result",
        ts: "2026-03-12T00:00:03.000Z",
        toolUseId: "tool-1",
        toolName: "read",
        content: "ok",
        isError: false,
      },
    ];

    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "tool_group",
      items: [
        {
          name: "Read",
          status: "completed",
          result: "ok",
          // Later status updates merge into the original input instead of
          // spawning duplicate "Running" cards.
          input: { text: "read README.md", status: "in_progress" },
        },
        { name: "Search", status: "running" },
      ],
    });
  });

  it("renders a streamed acpx tool call as a single card once completed", () => {
    const ts = "2026-03-12T00:00:00.000Z";
    const jsonLines = [
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-1", status: "pending", text: "read README.md" },
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-1", status: "in_progress", text: "read README.md" },
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-1", status: "completed", text: "ok" },
    ];
    const chunks: RunLogChunk[] = [
      { ts, stream: "stdout", chunk: jsonLines.map((line) => JSON.stringify(line)).join("\n") + "\n" },
    ];

    const entries = buildTranscript(chunks, parseAcpxStdoutLine);
    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "tool_group",
      items: [{ name: "Read", status: "completed", result: "ok" }],
    });
  });

  it("renders streamed acpx tool calls with input payloads as readable status cards", () => {
    const ts = "2026-03-12T00:00:00.000Z";
    const jsonLines = [
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-2", status: "running", input: { file: "README.md" } },
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-2", status: "in_progress", text: "opening file", input: { line: 1 } },
      { type: "acpx.tool_call", name: "read", toolCallId: "tool-2", status: "completed", text: "ok" },
    ];
    const chunks: RunLogChunk[] = [
      { ts, stream: "stdout", chunk: jsonLines.map((line) => JSON.stringify(line)).join("\n") + "\n" },
    ];

    const entries = buildTranscript(chunks, parseAcpxStdoutLine);
    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "tool_group",
      items: [{ name: "Read", status: "completed", result: "ok" }],
    });
  });

  it("keeps running command stdout inside the command fold instead of a standalone stdout block", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "tool_call",
        ts: "2026-03-12T00:00:00.000Z",
        name: "command_execution",
        toolUseId: "cmd_1",
        input: { command: "ls -la" },
      },
      {
        kind: "stdout",
        ts: "2026-03-12T00:00:01.000Z",
        text: "file-a\nfile-b",
      },
    ];

    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "command_group",
      items: [{ result: "file-a\nfile-b", status: "running" }],
    });
  });

  it("renders assistant and thinking content as markdown in compact mode", () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView
          density="compact"
          entries={[
            {
              kind: "assistant",
              ts: "2026-03-12T00:00:00.000Z",
              text: "Hello **world**",
            },
            {
              kind: "thinking",
              ts: "2026-03-12T00:00:01.000Z",
              text: "- first\n- second",
            },
          ]}
        />
      </ThemeProvider>,
    );

    expect(html).toContain("<strong>world</strong>");
    expect(html).toMatch(/<li[^>]*>first<\/li>/);
    expect(html).toMatch(/<li[^>]*>second<\/li>/);
  });

  it("hides saved-session resume skip stderr from nice mode normalization", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "stderr",
        ts: "2026-03-12T00:00:00.000Z",
        text: "[paperclip] Skipping saved session resume for task \"PAP-485\" because wake reason is issue_assigned.",
      },
      {
        kind: "assistant",
        ts: "2026-03-12T00:00:01.000Z",
        text: "Working on the task.",
      },
    ];

    const blocks = normalizeTranscript(entries, false);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "message",
      role: "assistant",
      text: "Working on the task.",
    });
  });

  it("renders successful result summaries as markdown in nice mode", () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView
          density="compact"
          entries={[
            {
              kind: "result",
              ts: "2026-03-12T00:00:02.000Z",
              text: "## Summary\n\n- fixed deploy config\n- posted issue update",
              inputTokens: 10,
              outputTokens: 20,
              cachedTokens: 0,
              costUsd: 0,
              subtype: "success",
              isError: false,
              errors: [],
            },
          ]}
        />
      </ThemeProvider>,
    );

    expect(html).toContain("<h2>Summary</h2>");
    expect(html).toMatch(/<li[^>]*>fixed deploy config<\/li>/);
    expect(html).toMatch(/<li[^>]*>posted issue update<\/li>/);
    expect(html).not.toContain("result");
  });

  it("links tool rows to pending governed action decisions", () => {
    const invocationId = "11111111-1111-4111-8111-111111111111";
    const actionRequestId = "22222222-2222-4222-8222-222222222222";
    const decision: ToolRunDecision = {
      invocation: {
        id: invocationId,
        companyId: "company-1",
        idempotencyKey: null,
        actorType: "agent",
        actorId: "agent-1",
        agentId: "agent-1",
        issueId: "issue-1",
        runId: "run-1",
        applicationId: null,
        connectionId: null,
        catalogEntryId: null,
        toolName: "send_email",
        argumentsHash: "hash-1",
        argumentsSummary: { summary: "{\"to\":\"redacted\"}" },
        policyDecision: "require_approval",
        matchedPolicyIds: [],
        approvalState: "pending",
        status: "awaiting_approval",
        upstreamRequestId: null,
        resultHash: null,
        resultSummary: null,
        resultSizeBytes: null,
        resultArtifactId: null,
        errorCode: null,
        errorMessage: null,
        startedAt: null,
        completedAt: null,
        createdAt: new Date("2026-03-12T00:00:00.000Z"),
        updatedAt: new Date("2026-03-12T00:00:00.000Z"),
      },
      actionRequest: {
        id: actionRequestId,
        companyId: "company-1",
        invocationId,
        issueId: "issue-1",
        interactionId: "33333333-3333-4333-8333-333333333333",
        approvalId: null,
        status: "pending",
        canonicalArgumentsHash: "hash-1",
        canonicalArgumentsSummary: { summary: "{\"to\":\"redacted\"}" },
        signedArguments: null,
        previewMarkdown: "Tool: `send_email`",
        requestedByAgentId: "agent-1",
        requestedByUserId: null,
        resolvedByAgentId: null,
        resolvedByUserId: null,
        decidedByAgentId: null,
        decidedByUserId: null,
        decidedAt: null,
        expiresAt: null,
        resolvedAt: null,
        createdAt: new Date("2026-03-12T00:00:00.000Z"),
        updatedAt: new Date("2026-03-12T00:00:00.000Z"),
      },
      auditEvents: [],
      latestAuditEvent: null,
      decision: "require_approval",
      outcome: "pending",
      reasonCode: "requires_approval_policy",
      denialReason: null,
      pendingAction: {
        actionRequestId,
        issueId: "issue-1",
        interactionId: "33333333-3333-4333-8333-333333333333",
        approvalId: null,
        status: "pending",
        previewMarkdown: "Tool: `send_email`",
      },
    };

    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView
          density="compact"
          entries={[
            {
              kind: "tool_call",
              ts: "2026-03-12T00:00:00.000Z",
              name: "send_email",
              invocationId,
              input: { to: "redacted@example.com" },
            },
          ]}
          toolDecisions={[decision]}
        />
      </ThemeProvider>,
    );

    expect(html).toContain("Needs approval");
    expect(html).toContain(`Action request ${actionRequestId.slice(0, 8)}`);
  });

  it("windows large raw transcripts instead of rendering every entry at once", () => {
    const entries: TranscriptEntry[] = Array.from({ length: 500 }, (_, index) => ({
      kind: "stdout",
      ts: `2026-03-12T00:${String(index % 60).padStart(2, "0")}:00.000Z`,
      text: `line-${index}`,
    }));

    const html = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView mode="raw" entries={entries} />
      </ThemeProvider>,
    );

    expect(html).toContain("line-0");
    expect(html).toContain("line-179");
    expect(html).not.toContain("line-250");
    expect(html).not.toContain("line-499");
  });

  it("keeps the streaming tail block's key stable as deltas merge in", () => {
    // A streaming assistant message accumulates deltas; each delta advances the
    // block's `ts`. The React key must stay anchored to the block's opening
    // timestamp so the tail does not unmount/remount (restarting its fade).
    const firstDelta: TranscriptEntry[] = [
      { kind: "assistant", ts: "2026-03-12T00:00:00.000Z", text: "Hel", delta: true },
    ];
    const withMoreDeltas: TranscriptEntry[] = [
      ...firstDelta,
      { kind: "assistant", ts: "2026-03-12T00:00:00.400Z", text: "lo the", delta: true },
      { kind: "assistant", ts: "2026-03-12T00:00:00.900Z", text: "re", delta: true },
    ];

    const keyOf = (entries: TranscriptEntry[]) => {
      const keyed = keyTranscriptBlocks(normalizeTranscript(entries, true));
      return keyed[keyed.length - 1]!.key;
    };

    // Same opening timestamp → identical key even though `ts` advanced.
    expect(keyOf(withMoreDeltas)).toBe(keyOf(firstDelta));
    // And that key is anchored to the opening ts, not the latest one.
    expect(keyOf(withMoreDeltas)).toContain("2026-03-12T00:00:00.000Z");
    expect(keyOf(withMoreDeltas)).not.toContain("2026-03-12T00:00:00.900Z");
  });

  it("assigns unique keys and does not remount earlier blocks when a new tail arrives", () => {
    const base: TranscriptEntry[] = [
      { kind: "assistant", ts: "2026-03-12T00:00:00.000Z", text: "first message", delta: true },
      { kind: "thinking", ts: "2026-03-12T00:00:01.000Z", text: "pondering", delta: true },
    ];
    const withNewTail: TranscriptEntry[] = [
      ...base,
      { kind: "assistant", ts: "2026-03-12T00:00:02.000Z", text: "second message", delta: true },
    ];

    const baseKeys = keyTranscriptBlocks(normalizeTranscript(base, true)).map((b) => b.key);
    const nextKeys = keyTranscriptBlocks(normalizeTranscript(withNewTail, true)).map((b) => b.key);

    // Keys are unique within a render.
    expect(new Set(nextKeys).size).toBe(nextKeys.length);
    // Existing blocks keep their identity when a new block appends after them.
    expect(nextKeys.slice(0, baseKeys.length)).toEqual(baseKeys);
  });

  it("hides uneventful passed hooks in nice mode while keeping them in raw mode", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "provider_activity",
        ts: "2026-03-12T00:00:00.000Z",
        family: "hook",
        eventType: "hook.started",
        status: "running",
        title: "Hook",
        summary: "",
        payload: { schema: "paperclip.hook.v1", hookId: "quiet-1", event: "PreToolUse", status: "running", outcome: "running" },
      },
      {
        kind: "provider_activity",
        ts: "2026-03-12T00:00:01.000Z",
        family: "hook",
        eventType: "hook.completed",
        status: "completed",
        title: "Hook",
        summary: "",
        payload: { schema: "paperclip.hook.v1", hookId: "quiet-1", event: "PreToolUse", status: "completed", outcome: "passed", message: null, summary: null },
      },
    ];

    expect(normalizeTranscript(entries, false)).toEqual([]);

    const rawHtml = renderToStaticMarkup(<RunTranscriptView entries={entries} mode="raw" />);
    expect(rawHtml).toContain("hook.started");
    expect(rawHtml).toContain("hook.completed");

    const niceHtml = renderToStaticMarkup(<RunTranscriptView entries={entries} mode="nice" />);
    expect(niceHtml).not.toContain("hook.started");
    expect(niceHtml).not.toContain("hook.completed");
  });

  it("filters and renders a large mixed transcript in nice mode for live and settled states within a linear read budget", () => {
    const rawEntries: TranscriptEntry[] = [];
    const baseMs = Date.parse("2026-03-12T00:00:00.000Z");
    const tsAt = (offset: number) => new Date(baseMs + offset * 1000).toISOString();

    for (let i = 0; i < 100; i += 1) {
      const base = i * 10;
      rawEntries.push(
        {
          kind: "assistant",
          ts: tsAt(base),
          text: `Step ${i}`,
        },
        {
          kind: "tool_call",
          ts: tsAt(base + 1),
          name: "read",
          toolUseId: `tool-${i}`,
          input: { text: `read file-${i}.ts`, status: "pending" },
        },
        {
          kind: "tool_result",
          ts: tsAt(base + 2),
          toolUseId: `tool-${i}`,
          toolName: "read",
          content: `content-${i}`,
          isError: false,
        },
        {
          kind: "provider_activity",
          ts: tsAt(base + 3),
          family: "hook",
          eventType: "hook.started",
          status: "running",
          title: `Hook quiet-${i}`,
          summary: "",
          payload: { schema: "paperclip.hook.v1", hookId: `quiet-${i}`, event: "PreToolUse", status: "running", outcome: "running" },
        },
        {
          kind: "provider_activity",
          ts: tsAt(base + 4),
          family: "hook",
          eventType: "hook.completed",
          status: "completed",
          title: `Hook quiet-${i}`,
          summary: "",
          payload: { schema: "paperclip.hook.v1", hookId: `quiet-${i}`, event: "PreToolUse", status: "completed", outcome: "passed", message: null, summary: null },
        },
      );
      if (i % 2 === 0) {
        rawEntries.push(
          {
            kind: "provider_activity",
            ts: tsAt(base + 5),
            family: "hook",
            eventType: "hook.started",
            status: "running",
            title: `Hook blocked-start-${i}`,
            summary: "",
            payload: { schema: "paperclip.hook.v1", hookId: `blocked-${i}`, event: "PreToolUse", status: "running", outcome: "running" },
          },
          {
            kind: "provider_activity",
            ts: tsAt(base + 6),
            family: "hook",
            eventType: "hook.completed",
            status: "completed",
            title: `Hook blocked-${i}`,
            summary: `Blocked ${i}`,
            payload: { schema: "paperclip.hook.v1", hookId: `blocked-${i}`, event: "PreToolUse", status: "blocked", outcome: "blocked", message: `Denied ${i}` },
          },
        );
      } else {
        rawEntries.push({
          kind: "provider_activity",
          ts: tsAt(base + 5),
          family: "hook",
          eventType: "hook.started",
          status: "running",
          title: `Hook orphan-${i}`,
          summary: "",
          payload: { schema: "paperclip.hook.v1", hookId: `orphan-${i}`, event: "PreToolUse", status: "running", outcome: "running" },
        });
      }
    }

    expect(rawEntries).toHaveLength(650);

    const budget = rawEntries.length * 40;
    const instrument = () => {
      let reads = 0;
      const countRead = () => {
        reads += 1;
        if (reads > budget) {
          throw new Error(`Exceeded linear property read budget: ${reads} > ${budget}`);
        }
      };
      const entries = rawEntries.map((entry) => {
        const wrappedTarget =
          entry.kind === "provider_activity" && entry.payload
            ? {
                ...entry,
                payload: new Proxy(entry.payload, {
                  get(target, prop, receiver) {
                    if (typeof prop === "string") countRead();
                    return Reflect.get(target, prop, receiver);
                  },
                }),
              }
            : entry;
        return new Proxy(wrappedTarget, {
          get(target, prop, receiver) {
            if (typeof prop === "string") countRead();
            return Reflect.get(target, prop, receiver);
          },
        });
      });
      return { entries, getReads: () => reads };
    };

    const live = instrument();
    const liveHtml = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView entries={live.entries} mode="nice" streaming={true} />
      </ThemeProvider>,
    );
    expect(liveHtml).toContain("Step 0");
    expect(liveHtml).toContain("Step 99");
    expect(liveHtml).toContain("Hook blocked-0");
    expect(liveHtml).toContain("Hook blocked-98");
    expect(liveHtml).not.toContain("Hook quiet-");
    expect(liveHtml).not.toContain("Hook blocked-start-");
    expect(liveHtml).not.toContain("Hook orphan-");
    expect(live.getReads()).toBeLessThanOrEqual(budget);

    const settled = instrument();
    const settledHtml = renderToStaticMarkup(
      <ThemeProvider>
        <RunTranscriptView entries={settled.entries} mode="nice" streaming={false} />
      </ThemeProvider>,
    );
    expect(settledHtml).toContain("Hook orphan-1");
    expect(settledHtml).toContain("Hook orphan-99");
    expect(settledHtml).not.toContain("Hook quiet-");
    expect(settledHtml).not.toContain("Hook blocked-start-");
    expect(settled.getReads()).toBeLessThanOrEqual(budget);
  });
});

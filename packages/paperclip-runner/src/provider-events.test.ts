import { describe, expect, it } from "vitest";

import { RUNNERD_CANONICAL_ITEM } from "./drivers/codex/codex-driver-values.js";
import {
  CODEX_THREAD_ITEM_CLASSIFICATION,
  type CodexSubagentMetadata,
  claudePlanProposalEvent,
  PROVIDER_EVENT_FAMILIES,
  canonicalProviderEventsFromAcpxRuntimeEvent,
  canonicalProviderEventsFromCodex,
  canonicalProviderEventsFromCodexDescendant,
  canonicalProviderEventsFromOpenCodePart,
  acpxToolDetailFromRuntimeEvent,
  boundedAcpMeta,
  createAcpxToolEventNormalizer,
  createAcpxToolBoundaryMessageNormalizer,
  createGrokMessageNormalizer,
  providerFamilyCapabilities,
} from "./provider-events.js";
import { validatePrpEvent } from "./protocol/replay-contract.js";

function envelope(
  event: ReturnType<typeof canonicalProviderEventsFromCodex>[number],
) {
  return {
    schema: "paperclip.prp.event.v1",
    sourceEventId: `source:${event.itemId}`,
    sourceSeq: 1,
    sourceInstanceId: "runner-1",
    sourceKind: "runner",
    runId: "run-1",
    normalizedSessionId: "session-1",
    turnId: "turn-1",
    itemId: event.itemId,
    eventType: event.eventType,
    schemaVersion: 1,
    priority: 1,
    emittedAt: "2026-08-21T12:00:00.000Z",
    payload: event.payload,
  };
}

describe("provider-neutral events", () => {
  it("keeps unrelated information as bounded run-log evidence without a provider notice", () => {
    const [event] = canonicalProviderEventsFromCodex("warning", {
      classification: "unrelated_information",
      message: "ignored unrelated provider information",
      providerMethod: "account/updated",
      expectedThreadId: "root",
      receivedThreadId: "x".repeat(300),
      expectedTurnId: "turn-1",
      receivedTurnId: null,
      accessToken: "not-for-the-log",
      planType: "private-account-data",
    });
    expect(event).toEqual({
      eventType: "harness.diagnostic",
      itemId: "provider-item",
      payload: {
        code: "codex_unrelated_information",
        classification: "unrelated_information",
        providerMethod: "account/updated",
        expectedThreadId: "root",
        receivedThreadId: "x".repeat(244) + "…[truncated]",
        expectedTurnId: "turn-1",
        receivedTurnId: null,
      },
    });
    expect(validatePrpEvent(envelope(event)).ok).toBe(true);
    const [unicodeEvent] = canonicalProviderEventsFromCodex("warning", {
      classification: "unrelated_information",
      expectedThreadId: "token=not-for-the-log",
      receivedThreadId: "😀".repeat(300),
    });
    expect(unicodeEvent.payload).toMatchObject({
      expectedThreadId: "token=[REDACTED]",
      receivedThreadId: "😀".repeat(244) + "…[truncated]",
      receivedTurnId: null,
    });
    expect(canonicalProviderEventsFromCodex("error", {
      classification: "unrelated_information",
      message: "Provider connection failed",
    })[0].eventType).toBe("provider.notice.recorded");
  });

  it("maps Codex TurnError text, retries and error info into the notice", () => {
    const [retry] = canonicalProviderEventsFromCodex("error", {
      threadId: "thread-1",
      turnId: "turn-1",
      willRetry: true,
      error: {
        message: "Reconnecting... 2/5",
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
        additionalDetails: "stream closed before response.completed",
      },
    });
    expect(retry.payload).toMatchObject({
      severity: "warning",
      category: "provider_retry",
      recoverable: true,
      summary: "stream closed before response.completed",
      details: [
        { name: "Attempt", value: "2" },
        { name: "Max attempts", value: "5" },
        { name: "Reason", value: "responseStreamDisconnected" },
        { name: "HTTP status", value: "502" },
      ],
    });
    expect(validatePrpEvent(envelope(retry)).ok).toBe(true);

    const [fatal] = canonicalProviderEventsFromCodex("error", {
      turnId: "turn-1",
      willRetry: false,
      error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null },
    });
    expect(fatal.payload).toMatchObject({
      severity: "error",
      category: "error",
      recoverable: false,
      summary: "You've hit your usage limit.",
      details: [{ name: "Reason", value: "usageLimitExceeded" }],
    });
    expect(fatal.payload.noticeId).not.toBe(retry.payload.noticeId);
    expect(validatePrpEvent(envelope(fatal)).ok).toBe(true);
  });

  it("preserves Codex notice summaries with legacy and empty-message fallbacks", () => {
    for (const method of ["configWarning", "deprecationNotice", "warning"]) {
      for (const [params, expected] of [
        [{ summary: "Repository is not trusted", message: "old message" }, "Repository is not trusted"],
        [{ summary: " ", message: "Legacy warning" }, "Legacy warning"],
        [{ details: "Additional warning details" }, "Additional warning details"],
        [{}, "Provider notice"],
      ] as const) {
        const [event] = canonicalProviderEventsFromCodex(method, params);
        expect(event.eventType).toBe("provider.notice.recorded");
        expect(event.payload.summary).toBe(expected);
        expect(event.payload.userActionable).toBe(false);
        expect(validatePrpEvent(envelope(event)).ok).toBe(true);
      }
    }
  });

  it("maps a failed Codex MCP server start to a user-facing notice", () => {
    const [event] = canonicalProviderEventsFromCodex("mcpServer/startupStatus/updated", {
      threadId: null,
      name: "paperclip",
      status: "failed",
      error: "MCP client for `paperclip` failed to start: program not found: paperclip-mcp",
      failureReason: null,
    });
    expect(event).toMatchObject({
      eventType: "provider.notice.recorded",
      itemId: "mcp-startup:paperclip",
      payload: {
        severity: "warning",
        category: "mcp_server_startup_failed",
        scope: "session",
        userActionable: true,
        summary: "paperclip MCP server failed to start: program not found: paperclip-mcp",
        details: [
          { name: "server", value: "paperclip" },
          { name: "reason", value: "program not found: paperclip-mcp" },
        ],
      },
    });
    expect(validatePrpEvent(envelope(event)).ok).toBe(true);

    const [reauth] = canonicalProviderEventsFromCodex("mcpServer/startupStatus/updated", {
      name: "linear", status: "failed", error: null, failureReason: "reauthenticationRequired",
    });
    expect(reauth.payload.summary).toBe("linear MCP server failed to start: needs re-authentication");
    // Codex 0.160's own wording, observed on a live run.
    const [live] = canonicalProviderEventsFromCodex("mcpServer/startupStatus/updated", {
      name: "github", status: "failed",
      error: "MCP client for `github` failed to start: MCP startup failed: No such file or directory (os error 2)",
    });
    expect(live.payload.summary).toBe("github MCP server failed to start: No such file or directory (os error 2)");
    expect(validatePrpEvent(envelope(reauth)).ok).toBe(true);

    for (const status of ["starting", "ready", "cancelled"]) {
      expect(canonicalProviderEventsFromCodex("mcpServer/startupStatus/updated", { name: "paperclip", status })).toEqual([]);
    }
  });

  it("classifies the complete qualified 18-variant Codex ThreadItem inventory", () => {
    expect(Object.keys(CODEX_THREAD_ITEM_CLASSIFICATION)).toEqual([
      "userMessage",
      "hookPrompt",
      "agentMessage",
      "plan",
      "reasoning",
      "commandExecution",
      "fileChange",
      "mcpToolCall",
      "dynamicToolCall",
      "collabAgentToolCall",
      "subAgentActivity",
      "webSearch",
      "imageView",
      "sleep",
      "imageGeneration",
      "enteredReviewMode",
      "exitedReviewMode",
      "contextCompaction",
    ]);
    expect(Object.values(CODEX_THREAD_ITEM_CLASSIFICATION)).not.toContain(
      "unclassified",
    );
    expect(CODEX_THREAD_ITEM_CLASSIFICATION.plan).toBe("plan");
  });

  it("negotiates every declared family and preserves explicit unsupported states", () => {
    const capabilities = providerFamilyCapabilities({
      plan: "available",
      artifact: "policy_disabled",
    });
    expect(capabilities).toHaveLength(PROVIDER_EVENT_FAMILIES.length);
    expect(
      capabilities.find((entry) => entry.family === "plan")?.detailLevel,
    ).toBe("structured");
    expect(
      capabilities.find((entry) => entry.family === "artifact")?.availability,
    ).toBe("policy_disabled");
    expect(
      capabilities.find((entry) => entry.family === "memory")?.availability,
    ).toBe("unsupported");
  });

  it("maps representative Codex variants across every canonical family to valid PRP", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      [
        "turn/plan/updated",
        { turnId: "turn-1", plan: [{ step: "Ship it", status: "inProgress" }] },
      ],
      [
        "item/completed",
        {
          item: {
            id: "exec-1",
            type: "commandExecution",
            status: "completed",
            output: "ok",
          },
        },
      ],
      [
        "item/completed",
        {
          item: {
            id: "web-1",
            type: "webSearch",
            action: { type: "search", query: "PRP" },
            results: [
              {
                ref_id: "source-1",
                title: "Protocol notes",
                url: "https://example.com/prp",
                snippet: "Canonical event details",
              },
            ],
          },
        },
      ],
      [
        "item/completed",
        {
          item: {
            id: "child-1",
            type: "collabAgentToolCall",
            tool: "spawnAgent",
          },
        },
      ],
      [
        "model/rerouted",
        {
          turnId: "turn-1",
          fromModel: "gpt-5",
          toModel: "gpt-5.1",
          reason: "capacity",
        },
      ],
      ["thread/compacted", { itemId: "compact-1" }],
      [
        "item/completed",
        { item: { id: "image-1", type: "imageView", path: "artifacts/a.png" } },
      ],
      [
        "item/completed",
        { item: { id: "review-1", type: "enteredReviewMode" } },
      ],
      [
        "hook/completed",
        {
          run: {
            id: "hook-1",
            eventName: "post-tool",
            scope: "workspace",
            status: "completed",
          },
        },
      ],
      [
        "item/completed",
        {
          item: {
            id: "message-1",
            type: "agentMessage",
            memoryCitation: { entries: [{ label: "Decision" }] },
          },
        },
      ],
      [
        "item/autoApprovalReview/completed",
        { reviewId: "safety-1", targetItemId: "exec-1" },
      ],
      [
        "item/commandExecution/terminalInteraction",
        { itemId: "exec-1", stdin: "secret input" },
      ],
      [
        "item/completed",
        { item: { id: "wait-1", type: "sleep", durationMs: 1000 } },
      ],
      ["warning", { message: "Update the provider configuration" }],
    ];
    const mapped = cases.flatMap(([method, params]) =>
      canonicalProviderEventsFromCodex(method, params),
    );
    expect(mapped).toHaveLength(cases.length);
    for (const event of mapped)
      expect(validatePrpEvent(envelope(event))).toEqual({
        ok: true,
        event: expect.any(Object),
        issues: [],
      });
    expect(
      JSON.stringify(
        mapped.find((entry) => entry.eventType === "terminal.input.sent"),
      ),
    ).not.toContain("secret input");
    expect(
      mapped.find((entry) => entry.eventType === "research.completed")?.payload
        .sources,
    ).toEqual([
      {
        sourceId: "source-1",
        title: "Protocol notes",
        url: "https://example.com/prp",
        snippet: "Canonical event details",
      },
    ]);
  });

  it("bounds and filters Codex research sources before they enter PRP", () => {
    const event = canonicalProviderEventsFromCodex("item/completed", {
      item: {
        id: "web-1",
        type: "webSearch",
        results: [
          {
            ref_id: "good",
            title: "Good",
            url: "https://example.com/good",
            snippet: "x".repeat(5000),
          },
          { ref_id: "unsafe", title: "Unsafe", url: "file:///etc/passwd" },
        ],
      },
    })[0]!;
    expect(event.payload.sources).toEqual([
      expect.objectContaining({
        sourceId: "good",
        url: "https://example.com/good",
        snippet: "x".repeat(4000),
      }),
    ]);
    expect(validatePrpEvent(envelope(event))).toEqual({
      ok: true,
      event: expect.any(Object),
      issues: [],
    });
  });

  it("bounds Codex plan explanations before they enter PRP", () => {
    const event = canonicalProviderEventsFromCodex("turn/plan/updated", {
      turnId: "turn-1",
      explanation: "x".repeat(5000),
      plan: [{ step: "Ship it", status: "inProgress" }],
    })[0]!;
    expect(event.payload.explanation).toBe("x".repeat(4000));
    expect(validatePrpEvent(envelope(event))).toEqual({
      ok: true,
      event: expect.any(Object),
      issues: [],
    });
  });

  it("normalizes malformed or non-positive Codex plan revisions", () => {
    for (const revision of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const event = canonicalProviderEventsFromCodex("turn/plan/updated", {
        turnId: "turn-revision",
        revision,
        plan: [{ step: "Ship it", status: "inProgress" }],
      })[0]!;
      expect(event.payload.revision).toBe(1);
      expect(validatePrpEvent(envelope(event))).toEqual({
        ok: true,
        event: expect.any(Object),
        issues: [],
      });
    }
    expect(
      canonicalProviderEventsFromCodex("turn/plan/updated", {
        turnId: "turn-revision",
        revision: 7,
        plan: [],
      })[0]?.payload.revision,
    ).toBe(7);
  });

  it("marks a turn plan complete when every native step is complete", () => {
    const event = canonicalProviderEventsFromCodex("turn/plan/updated", {
      turnId: "turn-1",
      plan: [
        { step: "Inspect", status: "completed" },
        { step: "Implement", status: "completed" },
      ],
    })[0]!;
    expect(event).toMatchObject({
      itemId: "turn-1",
      eventType: "plan.updated",
      payload: {
        planId: "turn-1",
        complete: true,
        syncStatus: "not_applicable",
        documentRevision: null,
      },
    });
  });

  it("maps the Codex proposed-plan item to plan.proposed, not a checklist", () => {
    expect(
      canonicalProviderEventsFromCodex("item/started", {
        item: { id: "proposed-plan-1", type: "plan", text: "" },
      }),
    ).toEqual([
      {
        eventType: "plan.proposed",
        itemId: "proposed-plan-1",
        payload: {
          schema: "paperclip.plan.proposed.v1",
          proposalId: "proposed-plan-1",
          status: "streaming",
          markdown: "",
          source: "codex_plan_item",
        },
      },
    ]);
    expect(
      canonicalProviderEventsFromCodex("item/completed", {
        item: {
          id: "proposed-plan-1",
          type: "plan",
          text: "<proposed_plan>\n# Proposed implementation\n\nShip it.\n</proposed_plan>",
        },
      }),
    ).toEqual([
      {
        eventType: "plan.proposed",
        itemId: "proposed-plan-1",
        payload: {
          schema: "paperclip.plan.proposed.v1",
          proposalId: "proposed-plan-1",
          status: "completed",
          markdown: "# Proposed implementation\n\nShip it.",
          source: "codex_plan_item",
        },
      },
    ]);
  });

  it("reads a <proposed_plan> block in a completed Codex message as a proposal", () => {
    expect(
      canonicalProviderEventsFromCodex("item/completed", {
        item: { id: "msg-1", type: "agentMessage", text: "Plan below.\n<proposed_plan>\n# Fix\n1. Ship\n</proposed_plan>" },
      }),
    ).toEqual([
      {
        eventType: "plan.proposed",
        itemId: "msg-1",
        payload: {
          schema: "paperclip.plan.proposed.v1",
          proposalId: "msg-1",
          status: "completed",
          markdown: "# Fix\n1. Ship",
          source: "codex_plan_item",
        },
      },
    ]);
    expect(
      canonicalProviderEventsFromCodex("item/completed", {
        item: { id: "msg-2", type: "agentMessage", text: "No plan here." },
      }),
    ).toEqual([]);
    // Quoting or documenting the tag, or a non-final message, is not a proposal.
    expect(
      canonicalProviderEventsFromCodex("item/completed", {
        item: { id: "msg-3", type: "agentMessage", text: "Use this format:\n```\n<proposed_plan>\n# Plan\n</proposed_plan>\n```" },
      }),
    ).toEqual([]);
    expect(
      canonicalProviderEventsFromCodex("item/completed", {
        item: { id: "msg-4", type: "agentMessage", text: "Inline <proposed_plan>x</proposed_plan> mention." },
      }),
    ).toEqual([]);
    expect(
      canonicalProviderEventsFromCodex("item/completed", {
        item: { id: "msg-5", type: "agentMessage", phase: "commentary", text: "<proposed_plan>\n# Plan\n</proposed_plan>" },
      }),
    ).toEqual([]);
  });

  it("leaves runnerd-forwarded items to the proposal Rust already emitted", () => {
    const item = { id: "plan-1", type: "plan", text: "<proposed_plan>\n# Cut\n", [RUNNERD_CANONICAL_ITEM]: true };
    expect(canonicalProviderEventsFromCodex("item/completed", { item })).toEqual([]);
    const message = {
      id: "msg-1", type: "agentMessage", phase: "final_answer",
      text: "<proposed_plan>\n# Plan\n</proposed_plan>", [RUNNERD_CANONICAL_ITEM]: true,
    };
    expect(canonicalProviderEventsFromCodex("item/completed", { item: message })).toEqual([]);
  });

  it("keeps a plan whole when it contains a fenced closing-tag example", () => {
    const body = "# Plan\n\n1. Document the format:\n```\n<proposed_plan>\nexample\n</proposed_plan>\n```\n2. Ship";
    expect(
      canonicalProviderEventsFromCodex("item/completed", {
        item: { id: "msg-9", type: "agentMessage", text: `Ready.\n<proposed_plan>\n${body}\n</proposed_plan>` },
      })[0]?.payload.markdown,
    ).toBe(body);
  });

  it("keeps literal proposed_plan tags inside a plan body", () => {
    const body = "# Plan\n\n1. Teach the format: `<proposed_plan>example</proposed_plan>`\n\n```\n<proposed_plan>\nsample\n</proposed_plan>\n```";
    expect(claudePlanProposalEvent({ toolCallId: "toolu_1", markdown: body }).payload.markdown).toBe(body);
    expect(
      canonicalProviderEventsFromCodex("item/completed", {
        item: { id: "plan-2", type: "plan", text: `<proposed_plan>\n${body}\n</proposed_plan>` },
      })[0]?.payload.markdown,
    ).toBe(body);
  });

  it("maps a captured Claude ExitPlanMode plan to a completed proposal", () => {
    expect(
      claudePlanProposalEvent({ toolCallId: "toolu_01", markdown: "# Plan\n\n1. Fix it" }),
    ).toEqual({
      eventType: "plan.proposed",
      itemId: "toolu_01",
      payload: {
        schema: "paperclip.plan.proposed.v1",
        proposalId: "toolu_01",
        status: "completed",
        markdown: "# Plan\n\n1. Fix it",
        source: "claude_exit_plan_mode",
      },
    });
  });

  it("uses an empty native plan as a stable clearing snapshot", () => {
    const event = canonicalProviderEventsFromCodex("turn/plan/updated", {
      turnId: "turn-1",
      plan: [],
    })[0]!;
    expect(event).toMatchObject({
      itemId: "turn-1",
      payload: { planId: "turn-1", steps: [], complete: false },
    });
  });

  it("normalizes provider plan statuses without accepting malformed steps", () => {
    const event = canonicalProviderEventsFromCodex("turn/plan/updated", {
      turnId: "turn-statuses",
      plan: [
        { step: "Active", status: "inProgress" },
        { step: "Blocked", status: "failed" },
        { step: "Later", status: "unexpected" },
        { step: "   ", status: "completed" },
      ],
    })[0]!;
    expect(event.payload.steps).toEqual([
      { stepId: "step-1", body: "Active", status: "in_progress" },
      { stepId: "step-2", body: "Blocked", status: "blocked" },
      { stepId: "step-3", body: "Later", status: "pending" },
    ]);
    expect(event.payload.complete).toBe(false);
  });

  it("maps an ACPX 0.22 plan status event, including a cleared plan, to a plan update", () => {
    const [updated] = canonicalProviderEventsFromAcpxRuntimeEvent(
      { type: "status", tag: "plan", text: "plan", entries: [
        { content: "Inspect", status: "completed", priority: "high" },
        { content: "Verify", status: "pending", priority: "low" },
      ] } as never,
      "fallback",
      "turn-acp",
    );
    expect(updated).toMatchObject({ eventType: "plan.updated", itemId: "turn-acp", payload: { planId: "turn-acp", complete: false } });
    expect((updated!.payload as { steps: unknown[] }).steps).toHaveLength(2);
    const [cleared] = canonicalProviderEventsFromAcpxRuntimeEvent(
      { type: "status", tag: "plan", text: "plan", entries: [] } as never,
      "fallback",
      "turn-acp",
    );
    expect(cleared).toMatchObject({ eventType: "plan.updated", payload: { planId: "turn-acp" } });
    expect((cleared!.payload as { steps: unknown[] }).steps).toEqual([]);
  });

  it("preserves every structured ACPX plan entry in a stable turn snapshot", () => {
    const event = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "plan",
        tag: "plan",
        entries: [
          { content: "Inspect", status: "completed", priority: "high" },
          { content: "Implement", status: "in_progress", priority: "medium" },
          { content: "Verify", status: "pending", priority: "low" },
        ],
      } as never,
      "fallback",
      "turn-acp",
    )[0]!;

    expect(event).toMatchObject({
      itemId: "turn-acp",
      eventType: "plan.updated",
      payload: {
        planId: "turn-acp",
        complete: false,
        syncStatus: "not_applicable",
        steps: [
          { body: "Inspect", status: "completed" },
          { body: "Implement", status: "in_progress" },
          { body: "Verify", status: "pending" },
        ],
      },
    });
    expect(validatePrpEvent(envelope(event))).toEqual({
      ok: true,
      event: expect.any(Object),
      issues: [],
    });
  });

  it("does not infer an ACPX checklist from legacy status text", () => {
    const events = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "status",
        tag: "plan",
        text: "Implement (in progress)",
      } as never,
      "fallback",
      "turn-acp",
    );
    expect(events.some((event) => event.eventType === "plan.updated")).toBe(
      false,
    );
  });

  it("bounds and sanitizes structured ACPX plan snapshots", () => {
    const entries = Array.from({ length: 300 }, (_, index) => ({
      content: index === 3 ? "   " : `Step ${index} ${"x".repeat(5_000)}`,
      status: index === 0 ? "completed" : "pending",
    }));
    const event = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "plan",
        tag: "plan",
        entries,
      } as never,
      "fallback",
      "turn-bounded",
    )[0]!;
    const steps = event.payload.steps as Array<{ body: string }>;
    expect(steps).toHaveLength(255);
    expect(steps.every((step) => step.body.length <= 4_000)).toBe(true);
    expect(validatePrpEvent(envelope(event))).toEqual({
      ok: true,
      event: expect.any(Object),
      issues: [],
    });
  });

  it("classifies only structured OpenCode parts and never assistant prose", () => {
    expect(
      canonicalProviderEventsFromOpenCodePart({
        id: "tool-1",
        type: "tool",
        tool: "read",
        state: { status: "completed", output: "done" },
      })[0]?.eventType,
    ).toBe("tool.execution.completed");
    expect(
      canonicalProviderEventsFromOpenCodePart({
        id: "text-1",
        type: "text",
        text: "I ran a command and delegated work",
      }),
    ).toEqual([]);
  });

  it.each([0, 37, -1])("preserves OpenCode bash metadata exit %i without changing tool completion", (exit) => {
    const event = canonicalProviderEventsFromOpenCodePart({
      id: "bash-part", type: "tool", tool: "bash", callID: "bash-call",
      state: { status: "completed", input: { command: "node verify.mjs" },
        output: "Work validation finished", metadata: { exit, truncated: false }, time: { start: 1, end: 2 } },
    })[0]!;
    expect(event).toMatchObject({ eventType: "tool.execution.completed", itemId: "bash-part",
      payload: { executionId: "bash-part", name: "bash", status: "completed", exitCode: exit } });
    expect(validatePrpEvent(envelope(event)).ok).toBe(true);
  });

  it.each([undefined, null, "37", 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("does not infer a bash exit from invalid metadata %s", (exit) => {
    const event = canonicalProviderEventsFromOpenCodePart({ id: "bash-invalid", type: "tool", tool: "bash",
      state: { status: "completed", output: "exitCode=37", metadata: { exit } } })[0]!;
    expect(event.payload.exitCode).toBeNull();
  });

  it.each([
    { type: "tool", tool: "read", state: { status: "completed" } },
    { type: "tool", tool: "mcp_bash", state: { status: "completed" } },
    { type: "tool", tool: "unknown", callID: "functions.bash:0", state: { status: "completed" } },
    { type: "bash", state: { status: "completed" } },
    { type: "tool", tool: "bash", state: { status: "running" } },
    { type: "tool", tool: "bash", state: { status: "error", error: "Tool execution aborted" } },
  ])("rejects metadata exits outside a completed builtin bash part %#", (part) => {
    const event = canonicalProviderEventsFromOpenCodePart({ id: "not-bash-complete", ...part,
      state: { ...part.state, metadata: { exit: 37 } } })[0]!;
    expect(event.payload.exitCode).toBeNull();
  });

  it.each([0, 37, "37", 1.5])("rejects conflicting legacy and metadata exits %s", (exit) => {
    const event = canonicalProviderEventsFromOpenCodePart({ id: "bash-conflict", type: "tool", tool: "bash",
      state: { status: "completed", exit, metadata: { exit: 1 } } })[0]!;
    expect(event.payload.exitCode).toBeNull();
  });

  it.each([
    { tool: "bash", exit: 37, metadata: undefined },
    { tool: "bash", exit: 37, metadata: { exit: 37 } },
    { tool: "bash", exit: 37, metadata: { exit: "37" } },
    { tool: "read", exit: 37, metadata: { exit: 1 } },
  ])("preserves an existing legacy numeric exit %#", ({ tool, exit, metadata }) => {
    const event = canonicalProviderEventsFromOpenCodePart({ id: "legacy-exit", type: "tool", tool,
      state: { status: "completed", exit, metadata } })[0]!;
    expect(event.payload.exitCode).toBe(exit);
  });

  it("maps OpenCode pending dynamic tools to a valid builtin execution start", () => {
    const event = canonicalProviderEventsFromOpenCodePart({
      id: "prt_02c35c313001X42cqyvQrpXOFv",
      type: "tool",
      tool: "paperclip_report_progress",
      callID: "call_6cd0302e681d44c2aba3c164",
      state: { status: "pending", input: {}, raw: "" },
    })[0]!;
    expect(event).toMatchObject({
      eventType: "tool.execution.started",
      payload: {
        schema: "paperclip.tool.execution.v1",
        transport: "builtin",
        status: "running",
        name: "paperclip_report_progress",
      },
    });
    expect(validatePrpEvent(envelope(event))).toEqual({
      ok: true,
      event: expect.any(Object),
      issues: [],
    });
  });

  it("forwards ACP _meta as a bounded JSON-safe copy on every runtime event", () => {
    const normalize = createAcpxToolEventNormalizer();
    const tool = normalize({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "tool-meta",
      title: "Terminal",
      status: "pending",
      _meta: {
        claudeCode: { toolName: "Bash", parentToolUseId: "toolu_parent" },
        terminal_exit: { exit_code: 2, signal: null },
        ["__proto__"]: { polluted: true },
      },
    } as never);
    expect(tool._meta).toEqual({
      claudeCode: { toolName: "Bash", parentToolUseId: "toolu_parent" },
      terminal_exit: { exit_code: 2, signal: null },
    });
    const status = normalize({
      type: "status",
      tag: "usage_update",
      text: "usage updated",
      _meta: { "_claude/rateLimit": { status: "allowed", utilization: 0.78 } },
    } as never);
    expect(status._meta).toEqual({
      "_claude/rateLimit": { status: "allowed", utilization: 0.78 },
    });
    expect(
      normalize({ type: "status", text: "x", _meta: "not an object" } as never),
    ).not.toHaveProperty("_meta");
  });

  it("reads Claude tool facts and keeps the refined title with a measured duration", () => {
    let clock = 1_000;
    const normalize = createAcpxToolEventNormalizer({ now: () => clock });
    normalize({
      type: "tool_call", tag: "tool_call", toolCallId: "toolu_bash", title: "Terminal", kind: "execute", status: "pending",
      _meta: { claudeCode: { toolName: "Bash" } },
    } as never);
    const refined = normalize({
      type: "tool_call", tag: "tool_call_update", toolCallId: "toolu_bash", title: "node --test", kind: "execute",
      rawInput: { command: "node --test", description: "Run the unit tests" },
      _meta: { claudeCode: { toolName: "Bash", title: "Run the unit tests" } },
    } as never);
    expect(refined.title).toBe("node --test");
    clock = 2_840;
    const failed = normalize({
      type: "tool_call", tag: "tool_call_update", toolCallId: "toolu_bash", title: "tool call", status: "failed",
      content: [{ type: "content", content: { type: "text", text: "```console\nExit code 2\nnot ok 2\n```" } }],
      _meta: { claudeCode: { toolName: "Bash" } },
    } as never);
    expect(failed).toMatchObject({
      title: "node --test",
      paperclipToolDetail: { toolName: "Bash", subject: "node --test", description: "Run the unit tests", exitCode: 2, durationMs: 1_840 },
    });
    const [mapped] = canonicalProviderEventsFromAcpxRuntimeEvent(failed as never, "fallback", "turn-1");
    expect(mapped.payload).toMatchObject({ name: "Bash", operation: "execute", subject: "node --test", exitCode: 2, durationMs: 1_840 });
    expect(validatePrpEvent(envelope(mapped as never)).ok).toBe(true);
  });

  it("marks Claude permission denials as blocked instead of failed commands", () => {
    expect(acpxToolDetailFromRuntimeEvent({
      type: "tool_call", toolCallId: "toolu_rm", status: "failed",
      content: [{ type: "content", content: { type: "text", text: "Permission denied: Bash(rm:*) is denied by settings" } }],
      _meta: { claudeCode: { toolName: "Bash", toolResponse: { decisionReasonType: "rule", decisionReason: "Bash(rm:*) is denied by settings" } } },
    } as never)).toEqual({ toolName: "Bash", blockedReason: "Bash(rm:*) is denied by settings" });
    expect(acpxToolDetailFromRuntimeEvent({
      type: "tool_call", toolCallId: "toolu_ok", status: "completed", rawInput: { command: "ls" },
      _meta: { claudeCode: { toolName: "Bash" } },
    } as never)).toEqual({ toolName: "Bash", subject: "ls", exitCode: 0 });
    // Another ACP agent's completed command makes no exit-code claim.
    expect(acpxToolDetailFromRuntimeEvent({
      type: "tool_call", toolCallId: "cursor_ok", status: "completed", kind: "execute", rawInput: { command: "ls" },
    } as never)).toEqual({ subject: "ls" });
  });

  it("bounds ACP _meta depth, breadth, string size and total size", () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 10; index += 1) deep = { next: deep };
    const wide = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`k${index}`, index]),
    );
    const bounded = boundedAcpMeta({
      deep,
      wide,
      long: "x".repeat(10_000),
      big: Array.from({ length: 64 }, () => "y".repeat(3_000)),
      notFinite: Number.POSITIVE_INFINITY,
      fn: () => undefined,
    })!;
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(16_000);
    expect(Object.keys(bounded.wide as object)).toHaveLength(64);
    expect((bounded.long as string).length).toBe(4_000);
    expect(bounded).not.toHaveProperty("notFinite");
    expect(bounded).not.toHaveProperty("fn");
    expect(JSON.stringify(bounded.deep)).not.toContain("leaf");
    expect(boundedAcpMeta([1, 2])).toBeUndefined();
    expect(boundedAcpMeta({})).toBeUndefined();
  });

  it("charges every retained container, separator and escaped byte against the ACP _meta budget", () => {
    let tree: unknown = [];
    for (let level = 0; level < 3; level += 1) tree = Array.from({ length: 64 }, () => tree);
    const nested = boundedAcpMeta({ a: tree })!;
    expect(Buffer.byteLength(JSON.stringify(nested))).toBeLessThanOrEqual(16_000);
    const escaped = boundedAcpMeta({ nulls: "\u0000".repeat(4_000), ok: "kept?" })!;
    expect(Buffer.byteLength(JSON.stringify(escaped))).toBeLessThanOrEqual(16_000);
    expect(escaped).not.toHaveProperty("nulls");
    expect(escaped.ok).toBe("kept?");
  });

  it("inspects a bounded number of keys on a very wide ACP _meta object", () => {
    let reads = 0;
    const wide = new Proxy(
      Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`__proto__x${index}`.replace("__proto__x", "k"), index])),
      { get(target, key, receiver) { reads += 1; return Reflect.get(target, key, receiver); } },
    );
    const bounded = boundedAcpMeta({ wide })!;
    expect(Object.keys(bounded.wide as object)).toHaveLength(64);
    expect(reads).toBeLessThanOrEqual(64);
  });

  it.each([
    [null, ""],
    [undefined, ""],
    ["null", "null"],
    [false, "false"],
    [0, "0"],
  ] as const)("distinguishes missing ACPX output from actual output %j", (rawOutput, expected) => {
    const events = canonicalProviderEventsFromAcpxRuntimeEvent(
      { type: "tool_call", tag: "tool_call_update", status: "completed", rawOutput },
      "tool-1",
    );
    expect(events[0]?.payload).toMatchObject({ output: expected, outputBytes: Buffer.byteLength(expected) });
  });

  it("preserves ACPX identity across title-less progress and completion updates", () => {
    const normalize = createAcpxToolEventNormalizer();
    const started = normalize({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "tool-1",
      title: "mcp__paperclip__search_tasks",
      kind: "other",
      status: "pending",
      text: "mcp__paperclip__search_tasks (pending)",
      locations: [{ path: "doc/plan.md", line: 4 }],
    } as never);
    const progressed = normalize({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "tool-1",
      title: "tool call",
      status: "in_progress",
      text: "Searching the task index",
    } as never);
    const completed = normalize({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "tool-1",
      title: "tool call",
      status: "completed",
      text: "tool call (completed)",
      rawOutput: { ok: true },
    } as never);

    expect(progressed).toMatchObject({
      title: "mcp__paperclip__search_tasks",
      kind: "other",
      text: "Searching the task index",
      locations: [{ path: "doc/plan.md", line: 4 }],
    });
    expect(completed).toMatchObject({
      title: "mcp__paperclip__search_tasks",
      kind: "other",
      locations: [{ path: "doc/plan.md", line: 4 }],
    });

    const mapped = [started, progressed, completed].flatMap((event, index) =>
      canonicalProviderEventsFromAcpxRuntimeEvent(event, `fallback-${index}`),
    );
    expect(mapped.at(-1)).toMatchObject({
      eventType: "tool.execution.completed",
      payload: {
        transport: "mcp",
        namespace: "paperclip",
        name: "search_tasks",
        operation: "search",
        target: "doc/plan.md",
        status: "completed",
      },
    });
    for (const event of mapped) {
      expect(validatePrpEvent(envelope(event))).toEqual({
        ok: true,
        event: expect.any(Object),
        issues: [],
      });
    }
  });

  it("bounds ACPX lifecycle identities and metadata before retaining them", () => {
    const normalize = createAcpxToolEventNormalizer();
    const providerId = `provider-tool-${"x".repeat(1_000)}`;
    const started = normalize({
      type: "tool_call",
      toolCallId: providerId,
      title: "t".repeat(8_000),
      kind: "read",
      status: "pending",
      text: "p".repeat(8_000),
      locations: [{ path: "a".repeat(8_000), line: 7 }],
    } as never);
    const progressed = normalize({
      type: "tool_call",
      toolCallId: providerId,
      title: "tool call",
      status: "in_progress",
    } as never);

    expect(started.toolCallId).toMatch(/^acpx-tool-[a-f0-9]{64}$/);
    expect(progressed.toolCallId).toBe(started.toolCallId);
    expect(Buffer.byteLength(String(progressed.title))).toBeLessThanOrEqual(
      4_000,
    );
    expect(Buffer.byteLength(String(progressed.text))).toBeLessThanOrEqual(
      4_000,
    );
    expect(
      Buffer.byteLength(
        String(
          (progressed.locations?.[0] as { path?: unknown } | undefined)?.path,
        ),
      ),
    ).toBeLessThanOrEqual(4_000);
  });

  it("evicts terminal and excess ACPX tool lifecycle metadata", () => {
    const normalize = createAcpxToolEventNormalizer();
    normalize({
      type: "tool_call",
      toolCallId: "terminal-tool",
      title: "Completed title",
      status: "pending",
    } as never);
    normalize({
      type: "tool_call",
      toolCallId: "terminal-tool",
      title: "tool call",
      status: "completed",
    } as never);
    expect(
      normalize({
        type: "tool_call",
        toolCallId: "terminal-tool",
        title: "tool call",
        status: "pending",
      } as never).title,
    ).toBeUndefined();

    for (let index = 0; index <= 512; index += 1) {
      normalize({
        type: "tool_call",
        toolCallId: `bounded-tool-${index}`,
        title: `Title ${index}`,
        status: "pending",
      } as never);
    }
    expect(
      normalize({
        type: "tool_call",
        toolCallId: "bounded-tool-0",
        title: "tool call",
        status: "in_progress",
      } as never).title,
    ).toBeUndefined();
  });

  it("treats provider status metacharacters as literal progress text", () => {
    const normalize = createAcpxToolEventNormalizer();
    expect(() =>
      normalize({
        type: "tool_call",
        tag: "tool_call",
        toolCallId: "tool-hostile-status",
        title: "Read",
        kind: "read",
        status: "[",
        text: "Read ([)",
      } as never),
    ).not.toThrow();
    expect(
      normalize({
        type: "tool_call",
        tag: "tool_call_update",
        toolCallId: "tool-hostile-status",
        title: "Read",
        status: "(",
        text: "Meaningful progress",
      } as never),
    ).toMatchObject({ text: "Meaningful progress" });
  });

  it("normalizes dotted MCP names, ToolSearch, and truly unnamed calls", () => {
    const dotted = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "tool_call",
        tag: "tool_call",
        toolCallId: "mcp-1",
        title: "mcp.paperclip.get_task_context",
        kind: "other",
        status: "pending",
        text: "Starting",
      } as never,
      "fallback",
    )[0]!;
    const toolSearch = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "tool_call",
        tag: "tool_call",
        toolCallId: "search-1",
        title: "ToolSearch",
        kind: "other",
        status: "pending",
        text: "Starting",
      } as never,
      "fallback",
    )[0]!;
    const unnamed = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "tool_call",
        tag: "tool_call",
        toolCallId: "unknown-1",
        title: "tool call",
        kind: "other",
        status: "pending",
        text: "tool call (pending)",
      } as never,
      "fallback",
    )[0]!;

    expect(dotted.payload).toMatchObject({
      transport: "mcp",
      namespace: "paperclip",
      name: "get_task_context",
      operation: "read",
    });
    expect(toolSearch.payload).toMatchObject({
      transport: "builtin",
      namespace: null,
      name: "ToolSearch",
      operation: "search",
    });
    expect(unnamed.payload).toMatchObject({ name: null, operation: "unknown" });
  });

  it("records only ACP tool-input presence without exporting input values", () => {
    const update = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "tool_call",
        tag: "tool_call_update",
        toolCallId: "acpx-input-1",
        title: "paperclip.search_tasks",
        kind: "other",
        status: "pending",
        rawInput: { query: "private value" },
      },
      "fallback",
    )[0]!;
    const statusOnly = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "tool_call",
        tag: "tool_call_update",
        toolCallId: "acpx-input-1",
        title: "paperclip.search_tasks",
        kind: "other",
        status: "pending",
      },
      "fallback",
    )[0]!;
    expect(update.payload).toMatchObject({ inputUpdated: true });
    expect(update.payload).not.toHaveProperty("rawInput");
    expect(JSON.stringify(update.payload)).not.toContain("private value");
    expect(statusOnly.payload).not.toHaveProperty("inputUpdated");
    expect(
      canonicalProviderEventsFromAcpxRuntimeEvent(
        { ...statusOnly.payload, type: "tool_call", inputUpdated: false } as never,
        "fallback",
      )[0]!.payload,
    ).toMatchObject({ inputUpdated: false });
  });

  it("presents OpenCode's server-qualified semantic tool with its canonical name", () => {
    const event = canonicalProviderEventsFromOpenCodePart({
      id: "finish-1",
      type: "tool",
      tool: "paperclip_paperclip_finish",
      state: { status: "running", input: {} },
    })[0]!;
    expect(event.payload).toMatchObject({
      name: "paperclip_finish",
      transport: "builtin",
    });
    expect(validatePrpEvent(envelope(event))).toEqual({
      ok: true,
      event: expect.any(Object),
      issues: [],
    });
  });

  it.each([true, false])("preserves explicit OpenCode interruption metadata (%s) and the provider message", (interrupted) => {
    const event = canonicalProviderEventsFromOpenCodePart({
      id: "prt_interrupted",
      type: "tool",
      tool: "unknown",
      callID: "functions.todowrite:0",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted },
      },
    })[0]!;
    expect(event).toMatchObject({
      eventType: "tool.execution.completed",
      payload: {
        name: "todowrite",
        status: interrupted ? "interrupted" : "failed",
        output: "Tool execution aborted",
        outputBytes: 22,
      },
    });
    expect(validatePrpEvent(envelope(event))).toEqual({
      ok: true,
      event: expect.any(Object),
      issues: [],
    });
  });

  it("does not infer a tool label from an opaque provider call id", () => {
    const event = canonicalProviderEventsFromOpenCodePart({
      id: "prt_unknown",
      type: "tool",
      tool: "unknown",
      callID: "call_f3d79e",
      state: { status: "error", error: "Unavailable" },
    })[0]!;
    expect(event.payload).toMatchObject({
      name: "unknown",
      output: "Unavailable",
    });
  });

  it("maps OpenCode builtin task tool calls to paperclip.delegation.v1 with populated children", () => {
    const started = canonicalProviderEventsFromOpenCodePart({
      id: "prt_2863b253a001BUxxbyqCUnew8t",
      type: "tool",
      tool: "task",
      callID: "call_task_1",
      state: {
        status: "pending",
        input: {
          description: "Read alpha.txt secret",
          prompt: "Read alpha.txt and report its secret code word and line count.",
          subagent_type: "general",
        },
      },
    })[0]!;
    expect(started).toMatchObject({
      eventType: "delegation.started",
      itemId: "prt_2863b253a001BUxxbyqCUnew8t",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "prt_2863b253a001BUxxbyqCUnew8t",
        action: "spawn",
        status: "running",
        children: [
          {
            childId: "prt_2863b253a001BUxxbyqCUnew8t",
            role: "general",
            model: null,
            status: "running",
            summary: "Read alpha.txt secret",
            activitySummary: null,
            prompt: "Read alpha.txt and report its secret code word and line count.",
            result: null,
          },
        ],
      },
    });
    expect(validatePrpEvent(envelope(started))).toEqual({ ok: true, event: expect.any(Object), issues: [] });

    const running = canonicalProviderEventsFromOpenCodePart({
      id: "prt_2863b253a001BUxxbyqCUnew8t",
      type: "tool",
      tool: "task",
      state: {
        status: "running",
        title: "Inspecting alpha.txt",
        input: {
          description: "Read alpha.txt secret",
          prompt: "Read alpha.txt and report its secret code word and line count.",
          subagent_type: "general",
        },
      },
    })[0]!;
    expect(running).toMatchObject({
      eventType: "delegation.updated",
      payload: {
        status: "running",
        children: [
          {
            childId: "prt_2863b253a001BUxxbyqCUnew8t",
            summary: "Read alpha.txt secret",
            activitySummary: "Inspecting alpha.txt",
            result: null,
          },
        ],
      },
    });
    expect(validatePrpEvent(envelope(running))).toEqual({ ok: true, event: expect.any(Object), issues: [] });

    const completed = canonicalProviderEventsFromOpenCodePart({
      id: "prt_2863b253a001BUxxbyqCUnew8t",
      type: "tool",
      tool: "task",
      state: {
        status: "completed",
        title: "Read alpha.txt secret",
        input: {
          description: "Read alpha.txt secret",
          prompt: "Read alpha.txt and report its secret code word and line count.",
          subagent_type: "general",
        },
        output: '<task id="ses_d79c4d84dffeOX7AmMxHSRgsWx" state="completed">\n<task_result>\n1. Secret code word: `COBALT-FALCON-42` (line 3)\n2. Line count: 5 lines\n</task_result>\n</task>',
      },
    })[0]!;
    expect(completed).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "prt_2863b253a001BUxxbyqCUnew8t",
        action: "spawn",
        status: "completed",
        children: [
          {
            childId: "prt_2863b253a001BUxxbyqCUnew8t",
            role: "general",
            status: "completed",
            summary: "Read alpha.txt secret",
            activitySummary: null,
            result: "1. Secret code word: `COBALT-FALCON-42` (line 3)\n2. Line count: 5 lines",
          },
        ],
      },
    });
    expect(validatePrpEvent(envelope(completed))).toEqual({ ok: true, event: expect.any(Object), issues: [] });
  });

  it("maps OpenCode task failure, interruption, and subtask parts to delegation.completed with child details", () => {
    const failed = canonicalProviderEventsFromOpenCodePart({
      id: "prt_task_fail",
      type: "tool",
      tool: "task",
      state: {
        status: "error",
        error: "Subagent timed out",
        input: { description: "Audit logs", subagent_type: "explore" },
      },
    })[0]!;
    expect(failed).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        status: "failed",
        children: [
          {
            childId: "prt_task_fail",
            role: "explore",
            status: "failed",
            summary: "Audit logs",
            result: "Subagent timed out",
          },
        ],
      },
    });
    expect(validatePrpEvent(envelope(failed))).toEqual({ ok: true, event: expect.any(Object), issues: [] });

    const interrupted = canonicalProviderEventsFromOpenCodePart({
      id: "prt_task_abort",
      type: "tool",
      tool: "task",
      state: {
        status: "error",
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        input: { description: "Interrupted helper" },
      },
    })[0]!;
    expect(interrupted).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        status: "interrupted",
        children: [{ childId: "prt_task_abort", status: "interrupted" }],
      },
    });
    expect(validatePrpEvent(envelope(interrupted))).toEqual({ ok: true, event: expect.any(Object), issues: [] });

    const subtask = canonicalProviderEventsFromOpenCodePart({
      id: "prt_subtask_1",
      type: "subtask",
      agent: "explore",
      description: "Scan repository",
      prompt: "Find all routes",
      state: { status: "running" },
    })[0]!;
    expect(subtask).toMatchObject({
      eventType: "delegation.updated",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "prt_subtask_1",
        status: "running",
        children: [
          {
            childId: "prt_subtask_1",
            role: "explore",
            summary: "Scan repository",
            prompt: "Find all routes",
            status: "running",
          },
        ],
      },
    });
    expect(validatePrpEvent(envelope(subtask))).toEqual({ ok: true, event: expect.any(Object), issues: [] });
  });

  it("extracts OpenCode delegation child.model from metadata/input objects as well as strings", () => {
    const fromMetadataObject = canonicalProviderEventsFromOpenCodePart({
      id: "prt_task_model_obj",
      type: "tool",
      tool: "task",
      state: {
        status: "running",
        input: { description: "Inspect codebase", subagent_type: "explore" },
        metadata: {
          sessionId: "ses_child_1",
          model: { providerID: "opencode", modelID: "big-pickle" },
        },
      },
    })[0]!;
    expect(fromMetadataObject.payload).toMatchObject({
      children: [{ childId: "prt_task_model_obj", model: "opencode/big-pickle" }],
    });
    expect(validatePrpEvent(envelope(fromMetadataObject))).toEqual({ ok: true, event: expect.any(Object), issues: [] });

    const fromModelIdOnly = canonicalProviderEventsFromOpenCodePart({
      id: "prt_task_model_id_only",
      type: "tool",
      tool: "task",
      state: {
        status: "running",
        input: { description: "Inspect codebase" },
        metadata: { model: { modelID: "big-pickle" } },
      },
    })[0]!;
    expect(fromModelIdOnly.payload).toMatchObject({
      children: [{ model: "big-pickle" }],
    });

    const fromAlreadyPrefixed = canonicalProviderEventsFromOpenCodePart({
      id: "prt_task_model_prefixed",
      type: "tool",
      tool: "task",
      state: {
        status: "running",
        input: { description: "Inspect codebase" },
        metadata: { model: { providerID: "opencode", modelID: "opencode/big-pickle" } },
      },
    })[0]!;
    expect(fromAlreadyPrefixed.payload).toMatchObject({
      children: [{ model: "opencode/big-pickle" }],
    });

    const fromInputObject = canonicalProviderEventsFromOpenCodePart({
      id: "prt_task_input_model_obj",
      type: "tool",
      tool: "task",
      state: {
        status: "pending",
        input: {
          description: "Inspect codebase",
          model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
        },
      },
    })[0]!;
    expect(fromInputObject.payload).toMatchObject({
      children: [{ model: "anthropic/claude-sonnet-4" }],
    });

    const fromInputString = canonicalProviderEventsFromOpenCodePart({
      id: "prt_task_input_model_str",
      type: "tool",
      tool: "task",
      state: {
        status: "pending",
        input: {
          description: "Inspect codebase",
          model: "openrouter/deepseek/deepseek-v4",
        },
      },
    })[0]!;
    expect(fromInputString.payload).toMatchObject({
      children: [{ model: "openrouter/deepseek/deepseek-v4" }],
    });
  });

  it("rejects a canonical event whose payload belongs to another family", () => {
    const plan = canonicalProviderEventsFromCodex("item/completed", {
      item: { id: "plan-1", type: "plan", text: "Ship it" },
    })[0]!;
    expect(
      validatePrpEvent(
        envelope({
          ...plan,
          eventType: "tool.execution.completed",
        }),
      ),
    ).toMatchObject({ ok: false });
  });
});


describe("Grok output message boundaries", () => {
  it("keeps streamed chunks together and separates commentary from the post-tool answer", () => {
    const normalize = createGrokMessageNormalizer();
    expect(normalize({ type: "text_delta", text: "I will " }).messageId).toBe("grok-output-0");
    expect(normalize({ type: "text_delta", text: "check." }).messageId).toBe("grok-output-0");
    normalize({ type: "tool_call", toolCallId: "tool", status: "pending" });
    normalize({ type: "tool_call", toolCallId: "tool", status: "completed" });
    const thought = { type: "text_delta", stream: "thought", text: "private" };
    expect(normalize(thought)).toBe(thought);
    expect(normalize({ type: "text_delta", text: "Final" }).messageId).toBe("grok-output-1");
    expect(normalize({ type: "text_delta", text: " answer" }).messageId).toBe("grok-output-1");
  });
  it("preserves native IDs and does not invent boundaries for status updates", () => {
    const normalize = createGrokMessageNormalizer();
    expect(normalize({ type: "text_delta", messageId: "native-id", text: "hi" }).messageId).toBe("native-id");
    normalize({ type: "status", text: "working" });
    expect(normalize({ type: "text_delta", messageId: "native-id", text: " there" }).messageId).toBe("native-id");
    const reasoning = { type: "text_delta", tag: "agent_thought_chunk", text: "private" };
    expect(normalize(reasoning)).toBe(reasoning);
  });
  it("separates Antigravity commentary from post-tool answers with an antigravity prefix", () => {
    const normalize = createAcpxToolBoundaryMessageNormalizer("antigravity");
    expect(normalize({ type: "text_delta", text: "Checking records" }).messageId).toBe("antigravity-output-0");
    normalize({ type: "tool_call", toolCallId: "t1", status: "in_progress" });
    expect(normalize({ type: "text_delta", text: "Updated." }).messageId).toBe("antigravity-output-1");
  });
});

describe("edit file changes", () => {
  it("turns a Codex fileChange item into a schema-valid edit row with its patch", () => {
    const [started] = canonicalProviderEventsFromCodex(
      "item/started",
      {
        item: {
          id: "call-1",
          type: "fileChange",
          status: "inProgress",
          changes: [
            { path: "/work/repo/src/a.js", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
            { path: "src/new.js", kind: { type: "add" }, diff: "x\ny\n" },
          ],
        },
      },
      { workingDirectory: "/work/repo" },
    );
    expect(started).toMatchObject({
      eventType: "tool.execution.started",
      payload: {
        operation: "edit",
        name: "apply_patch",
        target: "src/a.js",
        fileChanges: [
          { path: "src/a.js", operation: "modify", additions: 1, deletions: 1 },
          { path: "src/new.js", operation: "create", additions: 2, deletions: 0, diff: "@@ -0,0 +1,2 @@\n+x\n+y\n" },
        ],
      },
    });
    expect(validatePrpEvent(envelope(started!)).ok).toBe(true);
  });

  it("maps Claude ACP diff content to fileChanges and names the edited file", () => {
    const [event] = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "tool_call",
        tag: "tool_call_update",
        toolCallId: "tool-1",
        title: "Edit price.js",
        kind: "edit",
        status: "completed",
        locations: [{ path: "/work/repo/price.js", line: 3 }],
        content: [{ type: "diff", path: "/work/repo/price.js", oldText: "a\nb", newText: "a\nc" }],
      },
      "fallback",
      "turn-1",
      { workingDirectory: ["/work/repo"] },
    );
    expect(event?.payload).toMatchObject({
      target: "price.js",
      fileChanges: [{ path: "price.js", operation: "modify", additions: 1, deletions: 1, diff: "@@ -3,2 +3,2 @@\n a\n-b\n+c\n" }],
    });
    expect(validatePrpEvent(envelope(event!)).ok).toBe(true);
  });

  it("populates Codex subAgentActivity delegation children, deduplicates start/complete pairs, and preserves model/role/result", () => {
    const childThreadId = "01a28640-cd7f-7762-82b1-0092c1a26169";
    const codexSubagents = new Map<string, CodexSubagentMetadata>();
    const startedEvents = canonicalProviderEventsFromCodex("item/started", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        id: "call_915faec45a92475796e56cae0f145d36",
        kind: "started",
        agentThreadId: childThreadId,
        agentPath: "/root/read_alpha",
      },
    }, { codexSubagents });
    const startedItemCompleted = canonicalProviderEventsFromCodex("item/completed", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        id: "call_915faec45a92475796e56cae0f145d36",
        kind: "started",
        agentThreadId: childThreadId,
        agentPath: "/root/read_alpha",
      },
    }, { codexSubagents });
    const completedItemStarted = canonicalProviderEventsFromCodex("item/started", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        model: null,
        reasoningEffort: null,
        id: "subagent-completed-01a28640-cdd4-75d1-8a3c-047dca6c696f",
        kind: "completed",
        agentThreadId: childThreadId,
        agentPath: "/root/read_alpha",
      },
    }, { codexSubagents });
    const completedEvents = canonicalProviderEventsFromCodex("item/completed", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        model: null,
        reasoningEffort: null,
        id: "subagent-completed-01a28640-cdd4-75d1-8a3c-047dca6c696f",
        kind: "completed",
        agentThreadId: childThreadId,
        agentPath: "/root/read_alpha",
      },
    }, { codexSubagents });

    expect(startedEvents).toHaveLength(1);
    const [started] = startedEvents;
    expect(startedItemCompleted).toEqual([]);
    expect(completedItemStarted).toEqual([]);
    expect(completedEvents).toHaveLength(1);
    const [completed] = completedEvents;

    expect(started).toMatchObject({
      eventType: "delegation.started",
      itemId: childThreadId,
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: childThreadId,
        action: "spawn",
        status: "running",
        children: [
          {
            childId: childThreadId,
            role: "read_alpha",
            model: "gpt-5.6-sol",
            status: "running",
            summary: "read_alpha",
            activitySummary: null,
          },
        ],
      },
    });
    expect(completed).toMatchObject({
      eventType: "delegation.completed",
      itemId: childThreadId,
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: childThreadId,
        action: "spawn",
        status: "completed",
        children: [
          {
            childId: childThreadId,
            role: "read_alpha",
            model: "gpt-5.6-sol",
            status: "completed",
            summary: "read_alpha",
            activitySummary: null,
          },
        ],
      },
    });
    expect(validatePrpEvent(envelope(started!)).ok).toBe(true);
    expect(validatePrpEvent(envelope(completed!)).ok).toBe(true);
  });

  it("maps Codex descendant thread tools, reasoning/commentary progress, and final answers into nested events", () => {
    const childThreadId = "01a28640-cd7f-7762-82b1-0092c1a26169";
    const codexSubagents = new Map<string, CodexSubagentMetadata>();
    canonicalProviderEventsFromCodex("item/started", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        model: "gpt-5.6-sol",
        id: "call_alpha",
        kind: "started",
        agentThreadId: childThreadId,
        agentPath: "/root/read_alpha",
      },
    }, { codexSubagents });

    const [cmdStarted] = canonicalProviderEventsFromCodexDescendant("item/started", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      item: {
        id: "cmd-1",
        type: "commandExecution",
        command: "cat alpha.txt",
        status: "inProgress",
      },
    }, { codexSubagents });
    const [cmdProgressed] = canonicalProviderEventsFromCodexDescendant("item/commandExecution/outputDelta", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      itemId: "cmd-1",
      delta: "COBALT-",
    }, { codexSubagents });
    const [mcpProgressed] = canonicalProviderEventsFromCodexDescendant("item/mcpToolCall/progress", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      itemId: "mcp-1",
      message: "Fetching docs",
    }, { codexSubagents });
    const [cmdCompleted] = canonicalProviderEventsFromCodexDescendant("item/completed", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      item: {
        id: "cmd-1",
        type: "commandExecution",
        command: "cat alpha.txt",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "COBALT-FALCON-42",
      },
    }, { codexSubagents });
    const [fileCompleted] = canonicalProviderEventsFromCodexDescendant("item/completed", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      item: {
        id: "patch-1",
        type: "fileChange",
        status: "completed",
        changes: [{ path: "notes.txt", kind: "update", diff: "+ok" }],
      },
    }, { codexSubagents });
    const [mcpCompleted] = canonicalProviderEventsFromCodexDescendant("item/completed", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      item: {
        id: "mcp-1",
        type: "mcpToolCall",
        server: "docs",
        tool: "lookup",
        status: "completed",
      },
    }, { codexSubagents });
    const [reasoningDelta] = canonicalProviderEventsFromCodexDescendant("item/reasoning/summaryTextDelta", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      itemId: "rs-1",
      delta: "Inspecting alpha.txt",
    }, { codexSubagents });
    const [reasoningDone] = canonicalProviderEventsFromCodexDescendant("item/completed", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      item: {
        id: "rs-1",
        type: "reasoning",
        summary: ["Inspecting alpha.txt for token"],
      },
    }, { codexSubagents });
    const [commentary] = canonicalProviderEventsFromCodexDescendant("item/completed", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      item: {
        id: "msg-1",
        type: "agentMessage",
        phase: "commentary",
        text: "Found the token in alpha.txt",
      },
    }, { codexSubagents });
    const [finalAnswer] = canonicalProviderEventsFromCodexDescendant("item/completed", {
      threadId: childThreadId,
      turnId: "child-turn-1",
      item: {
        id: "msg-2",
        type: "agentMessage",
        phase: "final_answer",
        text: "alpha.txt: COBALT-FALCON-42",
      },
    }, { codexSubagents });
    const [subagentCompleted] = canonicalProviderEventsFromCodex("item/completed", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        model: null,
        id: "subagent-completed-1",
        kind: "completed",
        agentThreadId: childThreadId,
        agentPath: "/root/read_alpha",
      },
    }, { codexSubagents });

    expect(cmdStarted).toMatchObject({
      eventType: "tool.execution.started",
      itemId: "cmd-1",
      payload: { executionId: "cmd-1", parentItemId: childThreadId },
    });
    expect(cmdProgressed).toMatchObject({
      eventType: "tool.execution.progressed",
      itemId: "cmd-1",
      payload: { executionId: "cmd-1", parentItemId: childThreadId, progress: "COBALT-" },
    });
    expect(mcpProgressed).toMatchObject({
      eventType: "tool.execution.progressed",
      itemId: "mcp-1",
      payload: { executionId: "mcp-1", parentItemId: childThreadId, progress: "Fetching docs" },
    });
    expect(cmdCompleted).toMatchObject({
      eventType: "tool.execution.completed",
      itemId: "cmd-1",
      payload: { executionId: "cmd-1", parentItemId: childThreadId, exitCode: 0 },
    });
    expect(fileCompleted).toMatchObject({
      eventType: "tool.execution.completed",
      itemId: "patch-1",
      payload: { executionId: "patch-1", name: "apply_patch", parentItemId: childThreadId },
    });
    expect(mcpCompleted).toMatchObject({
      eventType: "tool.execution.completed",
      itemId: "mcp-1",
      payload: { executionId: "mcp-1", transport: "mcp", parentItemId: childThreadId },
    });
    expect(reasoningDelta).toMatchObject({
      eventType: "delegation.updated",
      itemId: childThreadId,
      payload: {
        delegationId: childThreadId,
        status: "running",
        children: [{ childId: childThreadId, role: "read_alpha", model: "gpt-5.6-sol", activitySummary: "Inspecting alpha.txt" }],
      },
    });
    expect(reasoningDone).toMatchObject({
      eventType: "delegation.updated",
      itemId: childThreadId,
      payload: {
        delegationId: childThreadId,
        status: "running",
        children: [{ childId: childThreadId, role: "read_alpha", model: "gpt-5.6-sol", activitySummary: "Inspecting alpha.txt for token" }],
      },
    });
    expect(commentary).toMatchObject({
      eventType: "delegation.updated",
      itemId: childThreadId,
      payload: {
        delegationId: childThreadId,
        status: "running",
        children: [{ childId: childThreadId, role: "read_alpha", model: "gpt-5.6-sol", activitySummary: "Found the token in alpha.txt" }],
      },
    });
    expect(finalAnswer).toMatchObject({
      eventType: "delegation.completed",
      itemId: childThreadId,
      payload: {
        delegationId: childThreadId,
        status: "completed",
        children: [{
          childId: childThreadId,
          role: "read_alpha",
          model: "gpt-5.6-sol",
          status: "completed",
          result: "alpha.txt: COBALT-FALCON-42",
        }],
      },
    });
    expect(subagentCompleted).toMatchObject({
      eventType: "delegation.completed",
      itemId: childThreadId,
      payload: {
        delegationId: childThreadId,
        status: "completed",
        children: [{
          childId: childThreadId,
          role: "read_alpha",
          model: "gpt-5.6-sol",
          status: "completed",
          result: "alpha.txt: COBALT-FALCON-42",
        }],
      },
    });
    for (const event of [cmdStarted, cmdProgressed, mcpProgressed, cmdCompleted, fileCompleted, mcpCompleted, reasoningDelta, reasoningDone, commentary, finalAnswer, subagentCompleted]) {
      expect(validatePrpEvent(envelope(event!)).ok).toBe(true);
    }

    // Follow-up sendInput on the completed child preserves role/model but clears prior result/progress
    const [followupSent] = canonicalProviderEventsFromCodex("item/completed", {
      threadId: "root-thread",
      turnId: "turn-2",
      item: {
        type: "collabAgentToolCall",
        id: "call_send_2",
        tool: "sendInput",
        status: "completed",
        senderThreadId: "root-thread",
        receiverThreadIds: [childThreadId],
        agentsStates: {},
      },
    }, { codexSubagents });
    expect(followupSent).toMatchObject({
      eventType: "delegation.updated",
      itemId: childThreadId,
      payload: {
        delegationId: childThreadId,
        action: "message",
        status: "running",
        children: [{
          childId: childThreadId,
          role: "read_alpha",
          model: "gpt-5.6-sol",
          status: "running",
          activitySummary: null,
        }],
      },
    });
    expect(
      (followupSent!.payload.children as Array<Record<string, unknown>>)[0],
    ).not.toHaveProperty("result");
    expect(validatePrpEvent(envelope(followupSent!)).ok).toBe(true);
  });

  it("populates Codex collabAgentToolCall children keyed by childId and keeps running children running", () => {
    const spawnEvents = canonicalProviderEventsFromCodex("item/completed", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "collabAgentToolCall",
        id: "call_spawn_1",
        tool: "spawnAgent",
        status: "completed",
        senderThreadId: "root-thread",
        receiverThreadIds: ["child-1", "child-2"],
        prompt: "Inspect alpha.txt and beta.txt",
        model: "gpt-5.6-sol",
        agentsStates: {
          "child-1": { role: "read_alpha", message: "Reading alpha.txt" },
          "child-2": { nickname: "read_beta", status: "completed", message: "Found AMBER-OTTER-89" },
        },
      },
    });
    expect(spawnEvents).toHaveLength(2);
    // child-1 has no explicit state status on a completed spawnAgent call -> stays running
    expect(spawnEvents[0]).toMatchObject({
      eventType: "delegation.started",
      itemId: "child-1",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "child-1",
        action: "spawn",
        status: "running",
        children: [
          {
            childId: "child-1",
            role: "read_alpha",
            model: "gpt-5.6-sol",
            status: "running",
            summary: "Inspect alpha.txt and beta.txt",
            activitySummary: "Reading alpha.txt",
            prompt: "Inspect alpha.txt and beta.txt",
          },
        ],
      },
    });
    expect(spawnEvents[1]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "child-2",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "child-2",
        action: "spawn",
        status: "completed",
        children: [
          {
            childId: "child-2",
            role: "read_beta",
            model: "gpt-5.6-sol",
            status: "completed",
            summary: "Inspect alpha.txt and beta.txt",
            activitySummary: "Found AMBER-OTTER-89",
            prompt: "Inspect alpha.txt and beta.txt",
          },
        ],
      },
    });
    expect(validatePrpEvent(envelope(spawnEvents[0]!)).ok).toBe(true);
    expect(validatePrpEvent(envelope(spawnEvents[1]!)).ok).toBe(true);

    // Follow-up non-empty wait reuses the same child-based delegationId so it coalesces onto the same card
    const [waitWithChild] = canonicalProviderEventsFromCodex("item/completed", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "collabAgentToolCall",
        id: "call_wait_2",
        tool: "wait",
        status: "completed",
        senderThreadId: "root-thread",
        receiverThreadIds: ["child-1"],
        agentsStates: {
          "child-1": { role: "read_alpha", status: "completed", message: "Done" },
        },
      },
    });
    expect(waitWithChild).toMatchObject({
      eventType: "delegation.completed",
      itemId: "child-1",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "child-1",
        action: "wait",
        status: "completed",
        children: [{ childId: "child-1", status: "completed", activitySummary: "Done" }],
      },
    });
    expect(validatePrpEvent(envelope(waitWithChild!)).ok).toBe(true);

    const waitStarted = canonicalProviderEventsFromCodex("item/started", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "collabAgentToolCall",
        id: "call_wait_1",
        tool: "wait",
        status: "inProgress",
        senderThreadId: "root-thread",
        receiverThreadIds: [],
        prompt: null,
        model: null,
        agentsStates: {},
      },
    });
    const waitCompleted = canonicalProviderEventsFromCodex("item/completed", {
      threadId: "root-thread",
      turnId: "turn-1",
      item: {
        type: "collabAgentToolCall",
        id: "call_wait_1",
        tool: "wait",
        status: "completed",
        senderThreadId: "root-thread",
        receiverThreadIds: [],
        prompt: null,
        model: null,
        agentsStates: {},
      },
    });
    expect(waitStarted).toEqual([]);
    expect(waitCompleted).toEqual([]);
  });

  it("emits one paperclip.delegation.v1 event per entry when paperclipSubagents is populated", () => {
    const mapped = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "tool_call",
        tag: "tool_call",
        toolCallId: "call_multi",
        status: "in_progress",
        paperclipSubagents: [
          {
            delegationId: "call_multi:1",
            role: "worker-1",
            description: "Task 1",
            prompt: "Do task 1",
            model: "gemini-3-pro",
            progress: null,
            async: true,
            state: "running",
            result: null,
          },
          {
            delegationId: "call_multi:2",
            role: "worker-2",
            description: "Task 2",
            prompt: "Do task 2",
            model: "gemini-3-pro",
            progress: null,
            async: true,
            state: "running",
            result: null,
          },
        ],
      },
      "fallback",
      "turn-1",
    );
    expect(mapped).toHaveLength(2);
    expect(mapped[0]).toMatchObject({
      eventType: "delegation.started",
      itemId: "call_multi:1",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_multi:1",
        children: [{ childId: "call_multi:1", role: "worker-1", status: "running" }],
      },
    });
    expect(mapped[1]).toMatchObject({
      eventType: "delegation.started",
      itemId: "call_multi:2",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_multi:2",
        children: [{ childId: "call_multi:2", role: "worker-2", status: "running" }],
      },
    });
    expect(validatePrpEvent(envelope(mapped[0]!)).ok).toBe(true);
    expect(validatePrpEvent(envelope(mapped[1]!)).ok).toBe(true);
  });

  it("suppresses tool.execution events when paperclipSuppressToolExecution is set while preserving settled delegations", () => {
    const events = canonicalProviderEventsFromAcpxRuntimeEvent(
      {
        type: "tool_call",
        tag: "tool_call_update",
        toolCallId: "call-wait-1",
        title: "multi-wait (wait_all)",
        status: "completed",
        paperclipSuppressToolExecution: true,
        paperclipSettledSubagents: [
          {
            toolCallId: "call-spawn-1",
            subagent: {
              role: "explore",
              description: "Read alpha",
              prompt: "Read alpha.txt",
              model: "grok-4.7",
              progress: null,
              state: "completed",
              result: "ALPHA_SECRET_42",
              async: true,
            },
          },
        ],
      },
      "fallback",
      "turn-1",
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call-spawn-1",
      payload: {
        status: "completed",
        children: [{ childId: "call-spawn-1", model: "grok-4.7", result: "ALPHA_SECRET_42" }],
      },
    });
  });
});

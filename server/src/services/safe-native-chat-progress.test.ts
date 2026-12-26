import { describe, expect, it } from "vitest";

import {
  SAFE_NATIVE_CHAT_PROGRESS_EVENT_TYPES,
  safeNativeChatProgressForEvent,
  publicNativeChatProgressText,
} from "./safe-native-chat-progress.js";
import { slackNativeProgressPolicy } from "./chat-channels/slack/native-progress.js";
import { SLACK_NATIVE_STATUS_PROGRESS } from "./chat-channels/progress-reasons.js";

describe("safe native chat progress", () => {
  it.each([
    ["workspace.ready", "preparing", "Maya is preparing…"],
    ["research.progressed", "researching", "Maya is doing research…"],
    ["tool.execution.completed", "using_tools", "Maya is using tools…"],
    ["item.completed", "making_progress", "Maya is making progress…"],
    ["delegation.updated", "coordinating", "Maya is coordinating work…"],
    [
      "workspace.diff.recorded",
      "working_with_files",
      "Maya is working with files…",
    ],
    ["artifact.generated", "working_with_files", "Maya is working with files…"],
  ] as const)(
    "maps exact %s events to closed provider prose",
    (eventType, phase, text) => {
      expect(safeNativeChatProgressForEvent(eventType, "Maya")).toEqual({
        phase,
        text,
      });
    },
  );

  it.each([
    "item.started",
    "item.delta",
    "semantic_tool.input",
    "semantic_tool.result",
    "provider.notice",
    "harness.diagnostic",
    "paperclip.provider_startup.v1",
    "run.result.proposed",
    "run.terminal",
    "runtime_request.completed",
    "tool.execution.future_event",
    "reasoning.completed",
    "error",
  ])("fails closed for non-allowlisted event type %s", (eventType) => {
    expect(safeNativeChatProgressForEvent(eventType, "Maya")).toBeNull();
  });

  it("does not accept prefixes, suffixes, or event-controlled prose", () => {
    const secret = "PRIVATE-TOOL-ARGUMENT";
    expect(
      safeNativeChatProgressForEvent(
        `tool.execution.started:${secret}`,
        "Maya",
      ),
    ).toBeNull();
    expect(
      safeNativeChatProgressForEvent(`prefix.tool.execution.started`, "Maya"),
    ).toBeNull();
    expect(
      safeNativeChatProgressForEvent(`item.completed ${secret}`, "Maya"),
    ).toBeNull();
    expect(JSON.stringify(SAFE_NATIVE_CHAT_PROGRESS_EVENT_TYPES)).not.toContain(
      secret,
    );
  });

  it.each([
    [{ schema: "paperclip.tool.execution.v1", transport: "builtin", operation: "read" }, "reading_files", "Maya is reading files…"],
    [{ schema: "paperclip.tool.execution.v1", transport: "builtin", operation: "list" }, "reading_files", "Maya is reading files…"],
    [{ schema: "paperclip.tool.execution.v1", transport: "builtin", operation: "search" }, "searching_codebase", "Maya is searching the codebase…"],
    [{ schema: "paperclip.tool.execution.v1", transport: "builtin", operation: "edit" }, "editing_files", "Maya is editing files…"],
    [{ schema: "paperclip.tool.execution.v1", transport: "builtin", operation: "execute" }, "running_commands", "Maya is running commands…"],
    [{ schema: "paperclip.tool.execution.v1", transport: "mcp", operation: "unknown", namespace: "github" }, "checking_github", "Maya is checking GitHub…"],
    [{ schema: "paperclip.tool.execution.v1", transport: "mcp", operation: "execute", namespace: "paperclip" }, "updating_paperclip", "Maya is updating Paperclip…"],
    [{ prpEvent: { schema: "paperclip.prp.event.v1", eventType: "tool.execution.started", runId: "run-1", payload: { schema: "paperclip.tool.execution.v1", transport: "mcp", operation: "read", namespace: "slack" } } }, "checking_slack", "Maya is checking Slack…"],
  ])("maps closed tool.execution.v1 operation and allowlisted MCP namespace to safe phases", (payload, phase, text) => {
    expect(safeNativeChatProgressForEvent("tool.execution.started", "Maya", payload, "run-1")).toEqual({ phase, text });
  });

  it("ignores mismatched prpEvent envelopes and falls back to generic tool phase", () => {
    const wrapped = {
      prpEvent: {
        schema: "paperclip.prp.event.v1",
        eventType: "tool.execution.completed",
        runId: "run-1",
        payload: { schema: "paperclip.tool.execution.v1", transport: "builtin", operation: "edit" },
      },
    };
    expect(safeNativeChatProgressForEvent("tool.execution.started", "Maya", wrapped, "run-1")).toEqual({
      phase: "using_tools",
      text: "Maya is using tools…",
    });
    expect(safeNativeChatProgressForEvent("tool.execution.completed", "Maya", wrapped, "other-run")).toEqual({
      phase: "using_tools",
      text: "Maya is using tools…",
    });
  });

  it("never projects arbitrary tool names, paths, outputs, or unknown MCP namespaces", () => {
    const secret = "PRIVATE-CUSTOMER-PATH";
    expect(
      safeNativeChatProgressForEvent("tool.execution.started", "Maya", {
        schema: "paperclip.tool.execution.v1",
        transport: "mcp",
        operation: "unknown",
        namespace: secret,
        name: secret,
        target: `/etc/${secret}`,
        progress: secret,
        output: secret,
      }),
    ).toEqual({ phase: "using_tools", text: "Maya is using tools…" });
  });
});

describe("slack native progress cadence", () => {
  const baseCreatedAt = new Date("2026-12-11T12:00:00.000Z");
  const base = { createdAt: baseCreatedAt, state: "published", redactedError: null };

  it("accepts a Slack native-status cancelled base for both tool phases and public notes", () => {
    const statusBase = {
      createdAt: baseCreatedAt,
      state: "cancelled",
      redactedError: SLACK_NATIVE_STATUS_PROGRESS,
    };
    expect(slackNativeProgressPolicy.acceptsBase(statusBase, false)).toBe(true);
    expect(slackNativeProgressPolicy.acceptsBase(statusBase, true)).toBe(true);
  });

  it("publishes the first public progress note immediately without waiting 10 seconds", () => {
    expect(
      slackNativeProgressPolicy.nextDelivery({
        base,
        previous: [],
        eventCreatedAt: baseCreatedAt,
        now: baseCreatedAt.getTime() + 500,
        hasPublicNote: true,
      }),
    ).toEqual({ ready: true });
  });

  it("publishes the first public progress note immediately even after an earlier tool status", () => {
    const toolAt = new Date(baseCreatedAt.getTime() + 6_000);
    expect(
      slackNativeProgressPolicy.nextDelivery({
        base,
        previous: [{ createdAt: toolAt, publishedAt: toolAt, state: "published", idempotencyKey: "run:1:working:ep:native:reading_files:2" }],
        eventCreatedAt: new Date(baseCreatedAt.getTime() + 7_000),
        now: baseCreatedAt.getTime() + 7_000,
        hasPublicNote: true,
      }),
    ).toEqual({ ready: true });
  });

  it("uses a 5s initial grace period for generic tool statuses and 15s cadence for subsequent updates", () => {
    expect(
      slackNativeProgressPolicy.nextDelivery({
        base,
        previous: [],
        eventCreatedAt: baseCreatedAt,
        now: baseCreatedAt.getTime() + 4_999,
        hasPublicNote: false,
      }),
    ).toEqual({ ready: false, dueAt: baseCreatedAt.getTime() + 5_000 });

    expect(
      slackNativeProgressPolicy.nextDelivery({
        base,
        previous: [],
        eventCreatedAt: baseCreatedAt,
        now: baseCreatedAt.getTime() + 5_000,
        hasPublicNote: false,
      }),
    ).toEqual({ ready: true });

    const firstPublicAt = new Date(baseCreatedAt.getTime() + 2_000);
    expect(
      slackNativeProgressPolicy.nextDelivery({
        base,
        previous: [{ createdAt: firstPublicAt, publishedAt: firstPublicAt, state: "published", idempotencyKey: "run:1:working:ep:native:public:1" }],
        eventCreatedAt: new Date(firstPublicAt.getTime() + 10_000),
        now: firstPublicAt.getTime() + 14_999,
        hasPublicNote: true,
      }),
    ).toEqual({ ready: false, dueAt: firstPublicAt.getTime() + 15_000 });

    expect(
      slackNativeProgressPolicy.nextDelivery({
        base,
        previous: [{ createdAt: firstPublicAt, publishedAt: firstPublicAt, state: "published", idempotencyKey: "run:1:working:ep:native:public:1" }],
        eventCreatedAt: new Date(firstPublicAt.getTime() + 15_000),
        now: firstPublicAt.getTime() + 15_000,
        hasPublicNote: true,
      }),
    ).toEqual({ ready: true });
  });
});

const publicEvent = (channel = "progress", kind = "agentMessage", text = "Found the retry bug. Checking recovery next.") => ({
  prpEvent: { schema: "paperclip.prp.event.v1", eventType: "item.completed", runId: "run-1",
    payload: { kind, channel, text } },
});
describe("public native progress", () => {
  it("selects only completed public commentary from the bound run", () => {
    expect(publicNativeChatProgressText("item.completed", publicEvent(), "run-1")).toBe("Found the retry bug. Checking recovery next.");
    expect(publicNativeChatProgressText("item.delta", publicEvent(), "run-1")).toBeNull();
    expect(publicNativeChatProgressText("item.completed", publicEvent(), "other-run")).toBeNull();
  });
  it.each(["summary", "detail", "unknown", "final", "commentary"])("rejects the unmapped %s channel", channel => {
    expect(publicNativeChatProgressText("item.completed", publicEvent(channel), "run-1")).toBeNull();
  });
  it("rejects tool and reasoning items even with a public channel", () => {
    for (const kind of ["reasoning", "commandExecution", "toolCall"])
      expect(publicNativeChatProgressText("item.completed", publicEvent("progress", kind), "run-1")).toBeNull();
  });
  it("keeps two sentences and redacts credentials and broadcast mentions", () => {
    const input = publicEvent("progress", "agentMessage", 'Checking @channel with token="secret123". Testing recovery. More details follow.');
    const text = publicNativeChatProgressText("item.completed", input, "run-1");
    expect(text).toContain("Testing recovery.");
    expect(text).not.toContain("More details");
    expect(text).not.toContain("secret123");
    expect(text).not.toContain("@channel");
  });
  it("sanitizes before bounding and keeps complete sentences", () => {
    const text = "<thinking>PRIVATE</thinking>Checking  retries. " + "A".repeat(450);
    expect(publicNativeChatProgressText("item.completed", publicEvent("progress", "agentMessage", text), "run-1")).toBe("Checking retries.");
    expect(publicNativeChatProgressText("item.completed", publicEvent("progress", "agentMessage", "x".repeat(450)), "run-1")).toBeNull();
  });
  it("enforces the 16,000-char public progress input boundary fail-closed", () => {
    const lead = "Checking retries. ";
    const atLimit = lead + "a".repeat(16_000 - lead.length);
    const overLimit = `${atLimit}b`;
    expect(publicNativeChatProgressText("item.completed", publicEvent("progress", "agentMessage", atLimit), "run-1")).toBe("Checking retries.");
    expect(publicNativeChatProgressText("item.completed", publicEvent("progress", "agentMessage", overLimit), "run-1")).toBeNull();
  });
});

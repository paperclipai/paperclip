import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { parseHermesGatewayStdoutLine } from "./parse-stdout.js";

const { parseStdoutLine: parsePackagedLine } = createRequire(import.meta.url)("../../../gateway-ui-parser.cjs") as {
  parseStdoutLine: typeof parseHermesGatewayStdoutLine;
};
const TS = "2026-07-08T12:00:00.000Z";

function eventLine(eventName: string, data: unknown): string {
  return `[hermes-gateway:event] run=run-123 event=${eventName} data=${JSON.stringify(data)}`;
}

describe.each([
  ["built-in", parseHermesGatewayStdoutLine],
  ["packaged", parsePackagedLine],
] as const)("%s Hermes gateway transcript", (_name, parse) => {
  const tool = { tool: "terminal", tool_call_id: "toolu_123" };

  it("pairs a tool call with its result and preserves both previews", () => {
    const call = { ...tool, preview: "\u001b[32mls + 4 commands\u001b[0m" };
    expect(parse(eventLine("tool.started", call), TS)).toEqual([
      { kind: "tool_call", ts: TS, name: "terminal", input: { preview: "ls + 4 commands" }, toolUseId: "toolu_123" },
    ]);
    const result = { ...tool, preview: "\u001b[32mREADME.md\u001b[0m", duration: 0.125, error: false };
    expect(parse(eventLine("tool.completed", result), TS)).toEqual([
      {
        kind: "tool_result",
        ts: TS,
        toolUseId: "toolu_123",
        toolName: "terminal",
        content: "README.md\nDuration: 0.125s",
        isError: false,
      },
    ]);
  });

  it("distinguishes a zero duration from a missing one", () => {
    const result = (data: object) => parse(eventLine("tool.completed", { ...tool, ...data }), TS);
    expect(result({ duration: 0 })).toMatchObject([{ content: "Duration: 0s" }]);
    expect(result({ preview: "done" })).toMatchObject([{ content: "done" }]);
  });

  it.each([
    ["tool.completed", true],
    ["tool.completed", "exit 2"],
    ["tool.failed", false],
  ] as const)("marks %s with error=%s as failed without appending the raw error", (event, error) => {
    const result = { ...tool, preview: "make", duration: 2, error };
    expect(parse(eventLine(event, result), TS)).toMatchObject([
      { kind: "tool_result", ts: TS, toolUseId: "toolu_123", content: "make\nDuration: 2s", isError: true },
    ]);
  });

  it("shows interim commentary only when it was not already streamed", () => {
    const text = "Checking the build.";
    expect(parse(eventLine("message.interim", { text, already_streamed: false }), TS)).toEqual([
      { kind: "assistant", ts: TS, text, channel: "progress" },
    ]);
    expect(parse(eventLine("message.interim", { text, already_streamed: true }), TS)).toEqual([]);
  });

  it.each(["run.queued", "tool.completed"])("keeps the system fallback for %s without a payload", (event) => {
    expect(parse(eventLine(event, {}), TS)).toEqual([
      { kind: "system", ts: TS, text: `Hermes event: ${event}` },
    ]);
  });
});

describe("parseHermesGatewayStdoutLine — reasoning.available payload extraction", () => {
  // This is the assertion that FAILS on the old hardcoded-placeholder code
  // and PASSES once the real reasoning text is extracted from `data`.
  it("uses the real reasoning text from data.text instead of the hardcoded placeholder", () => {
    const result = parseHermesGatewayStdoutLine(
      eventLine("reasoning.available", { text: "Considering three approaches to the cache invalidation bug." }),
      TS,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      kind: "thinking",
      ts: TS,
      text: "Considering three approaches to the cache invalidation bug.",
    });
    expect(result[0]).not.toHaveProperty("text", "Hermes reasoning available");
  });

  it("uses the real reasoning text from data.summary", () => {
    const result = parseHermesGatewayStdoutLine(
      eventLine("reasoning.available", { summary: "Weighing tradeoffs between two refactor strategies." }),
      TS,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      kind: "thinking",
      ts: TS,
      text: "Weighing tradeoffs between two refactor strategies.",
    });
  });

  it("recurses one level into a nested data.data record to find the reasoning text", () => {
    const result = parseHermesGatewayStdoutLine(
      eventLine("reasoning.available", { data: { text: "Nested reasoning payload from gateway wrapper." } }),
      TS,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      kind: "thinking",
      ts: TS,
      text: "Nested reasoning payload from gateway wrapper.",
    });
  });

  it("recurses one level into a nested data.payload record to find the reasoning text", () => {
    const result = parseHermesGatewayStdoutLine(
      eventLine("reasoning.available", { payload: { reasoning: "Nested via payload wrapper instead of data." } }),
      TS,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      kind: "thinking",
      ts: TS,
      text: "Nested via payload wrapper instead of data.",
    });
  });

  it("falls back to the placeholder when data has no recognizable text field (preserves bare-signal behavior)", () => {
    const result = parseHermesGatewayStdoutLine(
      eventLine("reasoning.available", { unrelatedField: 42 }),
      TS,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ kind: "thinking", ts: TS, text: "Hermes reasoning available" });
  });

  it("falls back to the placeholder when data is entirely absent/unparseable", () => {
    const result = parseHermesGatewayStdoutLine(
      "[hermes-gateway:event] run=run-123 event=reasoning.available data=not-json",
      TS,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ kind: "thinking", ts: TS, text: "Hermes reasoning available" });
  });
});

describe("parseHermesGatewayStdoutLine — regression guards for unrelated handlers", () => {
  it("still yields an assistant delta part for message.delta", () => {
    const result = parseHermesGatewayStdoutLine(
      eventLine("message.delta", { delta: "Hello there" }),
      TS,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ kind: "assistant", ts: TS, text: "Hello there", delta: true });
  });

  it("still yields a stdout part for a plain non-event line", () => {
    const result = parseHermesGatewayStdoutLine("just a plain line of output", TS);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ kind: "stdout", ts: TS, text: "just a plain line of output" });
  });
});

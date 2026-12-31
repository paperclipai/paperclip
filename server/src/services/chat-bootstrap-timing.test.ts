import { afterEach, describe, expect, it, vi } from "vitest";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { createChatBootstrapTiming } from "./chat-bootstrap-timing.js";

describe("createChatBootstrapTiming", () => {
  const originalOtelEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalOtelEndpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = originalOtelEndpoint;
    }
  });

  it("keeps OTel a strict no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset while recording compact Server-Timing", async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const getTracerSpy = vi.spyOn(trace, "getTracer");

    const timing = createChatBootstrapTiming({ "chat_bootstrap.kind": "prefix_chat" });
    await timing.run(async () => {
      await timing.time("company", async () => "ok");
      await timing.time("comments", async () => {
        await timing.timeSpanOnly("comments.raw", async () => "raw");
        return "done";
      });
      timing.setAttributes({ "chat_bootstrap.has_conversation": true, "chat_bootstrap.comment_count": 12 });
    });

    expect(getTracerSpy).not.toHaveBeenCalled();
    const header = timing.header();
    expect(header).toMatch(/^paperclip_chat_boot;dur=\d+\.\d+, /);
    expect(header).toContain("cb_company;dur=");
    expect(header).toContain("cb_comments;dur=");
    expect(header).not.toContain("comments.raw");
    expect(header.length).toBeLessThan(256);
  });

  it("emits OTel root, phase, and detail spans without bloating Server-Timing when OTEL_EXPORTER_OTLP_ENDPOINT is set", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const spans: Array<{ name: string; attributes: Record<string, unknown>; ended: boolean; status?: unknown }> = [];
    vi.spyOn(trace, "getTracer").mockReturnValue({
      startActiveSpan: (
        name: string,
        options: { attributes?: Record<string, unknown> },
        fn: (span: {
          setAttribute: (k: string, v: unknown) => void;
          setStatus: (s: unknown) => void;
          end: () => void;
        }) => unknown,
      ) => {
        const record = { name, attributes: { ...(options?.attributes ?? {}) }, ended: false, status: undefined as unknown };
        spans.push(record);
        return fn({
          setAttribute: (k, v) => { record.attributes[k] = v; },
          setStatus: (s) => { record.status = s; },
          end: () => { record.ended = true; },
        });
      },
    } as never);

    const timing = createChatBootstrapTiming({ "chat_bootstrap.kind": "prefix_chat" });
    await timing.run(async () => {
      await timing.time("resolve", async () => "ok");
      await timing.timeSpanOnly("comments.input_facts", async () => "facts");
      timing.setAttributes({ "chat_bootstrap.run_count": 2 });
    });

    expect(spans.map((s) => s.name)).toEqual([
      "chat_bootstrap.read",
      "chat_bootstrap.resolve",
      "chat_bootstrap.comments.input_facts",
    ]);
    expect(spans[0]?.attributes).toEqual({
      "chat_bootstrap.kind": "prefix_chat",
      "chat_bootstrap.run_count": 2,
    });
    expect(spans.every((s) => s.ended)).toBe(true);
    expect(timing.header()).not.toContain("input_facts");
  });

  it("marks OTel span ERROR and rethrows on phase failure", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const statuses: unknown[] = [];
    vi.spyOn(trace, "getTracer").mockReturnValue({
      startActiveSpan: (_name: string, _opts: unknown, fn: (span: unknown) => unknown) =>
        fn({
          setAttribute: () => {},
          setStatus: (s: unknown) => statuses.push(s),
          end: () => {},
        }),
    } as never);

    const timing = createChatBootstrapTiming();
    await expect(
      timing.time("agent", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(statuses).toEqual([{ code: SpanStatusCode.ERROR }]);
  });

  it("supports batch_issues phases and requested/item count root attributes", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "otel-collector.internal:4318";
    const spans: Array<{ name: string; attributes: Record<string, unknown>; ended: boolean }> = [];
    vi.spyOn(trace, "getTracer").mockReturnValue({
      startActiveSpan: (
        name: string,
        options: { attributes?: Record<string, unknown> },
        fn: (span: {
          setAttribute: (k: string, v: unknown) => void;
          setStatus: (s: unknown) => void;
          end: () => void;
        }) => unknown,
      ) => {
        const record = { name, attributes: { ...(options?.attributes ?? {}) }, ended: false };
        spans.push(record);
        return fn({
          setAttribute: (k, v) => { record.attributes[k] = v; },
          setStatus: () => {},
          end: () => { record.ended = true; },
        });
      },
    } as never);

    const timing = createChatBootstrapTiming({ "chat_bootstrap.kind": "batch_issues" });
    await timing.run(async () => {
      await timing.time("resolve", async () => "resolved");
      await timing.time("filter", async () => "filtered");
      await timing.time("batch", async () => "batched");
      timing.setAttributes({
        "chat_bootstrap.requested_count": 4,
        "chat_bootstrap.item_count": 3,
      });
    });

    expect(spans.map((span) => span.name)).toEqual([
      "chat_bootstrap.read",
      "chat_bootstrap.resolve",
      "chat_bootstrap.filter",
      "chat_bootstrap.batch",
    ]);
    expect(spans[0]?.attributes).toEqual({
      "chat_bootstrap.kind": "batch_issues",
      "chat_bootstrap.requested_count": 4,
      "chat_bootstrap.item_count": 3,
    });
    const header = timing.header();
    expect(header).toContain("cb_resolve;dur=");
    expect(header).toContain("cb_filter;dur=");
    expect(header).toContain("cb_batch;dur=");
  });
});

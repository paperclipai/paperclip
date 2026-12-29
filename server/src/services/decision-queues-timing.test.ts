import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDecisionQueuesReadTiming,
  currentDecisionQueuesReadTiming,
} from "./decision-queues-timing.js";

type RecordedSpan = {
  id: number;
  tracer: string;
  name: string;
  parentId: number | null;
  attributes: Record<string, unknown>;
  status?: { code: number; message?: string };
  ended: boolean;
};

const activeSpanId = new AsyncLocalStorage<number | null>();
const harness = vi.hoisted(() => ({
  nextId: 0,
  spans: [] as RecordedSpan[],
  failOn: null as "getTracer" | "startActiveSpan" | "setAttribute" | "end" | null,
  getTracer: vi.fn(),
  startActiveSpan: vi.fn(),
}));

vi.mock("@opentelemetry/api", () => ({
  SpanStatusCode: { ERROR: 2 },
  trace: {
    getTracer: (tracerName: string) => {
      harness.getTracer(tracerName);
      if (harness.failOn === "getTracer") throw new Error("tracer lookup failed");
      return {
        startActiveSpan: (
          name: string,
          optionsOrCallback: Record<string, unknown> | ((span: unknown) => unknown),
          maybeCallback?: (span: unknown) => unknown,
        ) => {
          const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
          const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
          harness.startActiveSpan(tracerName, name, options);
          if (harness.failOn === "startActiveSpan") throw new Error("span start failed");
          const id = ++harness.nextId;
          const record: RecordedSpan = {
            id,
            tracer: tracerName,
            name,
            parentId: activeSpanId.getStore() ?? null,
            attributes: { ...((options.attributes as Record<string, unknown> | undefined) ?? {}) },
            ended: false,
          };
          harness.spans.push(record);
          const span = {
            setAttribute(key: string, value: unknown) {
              if (harness.failOn === "setAttribute") throw new Error("setAttribute failed");
              record.attributes[key] = value;
            },
            setStatus(status: { code: number; message?: string }) {
              record.status = status;
            },
            end() {
              if (harness.failOn === "end") throw new Error("end failed");
              record.ended = true;
            },
          };
          return activeSpanId.run(id, () => callback(span));
        },
      };
    },
  },
}));

describe("decision-queues read timing", () => {
  const originalEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  beforeEach(() => {
    harness.nextId = 0;
    harness.spans.length = 0;
    harness.failOn = null;
    harness.getTracer.mockClear();
    harness.startActiveSpan.mockClear();
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  });

  afterEach(() => {
    if (originalEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = originalEndpoint;
  });

  it("stays strictly no-op for OTel when OTEL_EXPORTER_OTLP_ENDPOINT is unset while recording Server-Timing phases", async () => {
    for (const value of [undefined, "", "   "]) {
      if (value === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = value;

      const timing = createDecisionQueuesReadTiming({ "decision_queues.mode": "list" });
      await timing.run(async () => {
        const active = currentDecisionQueuesReadTiming();
        expect(active).toBe(timing);
        await active!.time("access", async () => true);
        await active!.time("queues", async () => []);
        await active!.time("items", async () => []);
        await active!.time("visibility", async () => new Set());
        timing.setAttributes({
          "decision_queues.queue_count": 2,
          "decision_queues.item_count": 10,
          "decision_queues.visible_count": 8,
        });
      });

      expect(currentDecisionQueuesReadTiming()).toBeUndefined();
      expect(harness.getTracer).not.toHaveBeenCalled();
      expect(harness.spans).toEqual([]);
      const header = timing.header();
      expect(header).toContain("paperclip_decision_queues;dur=");
      expect(header).toContain("dq_access;dur=");
      expect(header).toContain("dq_queues;dur=");
      expect(header).toContain("dq_items;dur=");
      expect(header).toContain("dq_visibility;dur=");
    }
  });

  it("emits foldable OTel parent/child spans and fails open on OTel faults", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";
    const timing = createDecisionQueuesReadTiming({ "decision_queues.mode": "items", "decision_queues.queue_count": 1 });
    await timing.run(async () => {
      await currentDecisionQueuesReadTiming()!.time("items", async () => [1, 2]);
      await currentDecisionQueuesReadTiming()!.time("visibility", async () => new Set(["review:1"]));
      timing.setAttributes({ "decision_queues.item_count": 2, "decision_queues.visible_count": 1 });
    });

    const root = harness.spans.find((span) => span.name === "decision_queues.read")!;
    const itemsSpan = harness.spans.find((span) => span.name === "decision_queues.read.items")!;
    const visSpan = harness.spans.find((span) => span.name === "decision_queues.read.visibility")!;
    expect(root.parentId).toBeNull();
    expect(itemsSpan.parentId).toBe(root.id);
    expect(visSpan.parentId).toBe(root.id);
    expect(root.attributes).toEqual({
      "decision_queues.mode": "items",
      "decision_queues.queue_count": 1,
      "decision_queues.item_count": 2,
      "decision_queues.visible_count": 1,
    });
    expect(harness.spans.every((span) => span.ended)).toBe(true);

    for (const fault of ["getTracer", "startActiveSpan", "setAttribute", "end"] as const) {
      harness.failOn = fault;
      const work = vi.fn(async () => "ok");
      const faultTiming = createDecisionQueuesReadTiming({ "decision_queues.mode": "list" });
      const res = await faultTiming.run(() => currentDecisionQueuesReadTiming()!.time("queues", work));
      expect(res).toBe("ok");
      expect(work).toHaveBeenCalledTimes(1);
    }
  });
});

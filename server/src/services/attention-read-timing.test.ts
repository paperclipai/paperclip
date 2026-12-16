import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAttentionHistoryTiming, createAttentionReadTiming } from "./attention-read-timing.js";

type RecordedSpan = {
  tracerName: string;
  name: string;
  parentName: string | null;
  attributes: Record<string, unknown>;
  statusCalls: unknown[];
  ended: boolean;
};

const otel = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const activeSpan = new AsyncLocalStorage<string | null>();
  const recorded: RecordedSpan[] = [];
  let mode: "normal" | "throw_before" | "throw_after" | "throw_end" = "normal";
  const getTracer = vi.fn((tracerName: string) => ({
    startActiveSpan: vi.fn((name: string, options: { attributes?: Record<string, unknown> }, callback: (span: unknown) => unknown) => {
      if (mode === "throw_before") throw new Error("tracer unavailable");
      const entry: RecordedSpan = {
        tracerName,
        name,
        parentName: activeSpan.getStore() ?? null,
        attributes: { ...(options.attributes ?? {}) },
        statusCalls: [],
        ended: false,
      };
      recorded.push(entry);
      const fakeSpan = {
        setAttributes(attrs: Record<string, unknown>) {
          Object.assign(entry.attributes, attrs);
        },
        setStatus(status: unknown) {
          entry.statusCalls.push(status);
        },
        end() {
          entry.ended = true;
          if (mode === "throw_end") throw new Error("end failed");
        },
      };
      const result = activeSpan.run(name, () => callback(fakeSpan));
      if (mode === "throw_after") throw new Error("post-callback tracer failure");
      return result;
    }),
  }));
  return {
    recorded,
    getTracer,
    setMode(next: typeof mode) {
      mode = next;
    },
    reset() {
      recorded.length = 0;
      mode = "normal";
      getTracer.mockClear();
    },
  };
});

vi.mock("@opentelemetry/api", () => ({
  SpanStatusCode: { ERROR: 2 },
  trace: { getTracer: otel.getTracer },
}));

describe("attention read & history timing", () => {
  const originalEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  beforeEach(() => {
    otel.reset();
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  });

  afterEach(() => {
    if (originalEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = originalEndpoint;
  });

  it("keeps OTel a strict no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset while still recording Server-Timing", async () => {
    const readTiming = createAttentionReadTiming();
    const historyTiming = createAttentionHistoryTiming();

    const readResult = await readTiming.run({ "attention.read.mode": "summary", "attention.read.view": "all" }, async () => {
      return readTiming.time("bootstrap", async () => "secret issue title");
    });
    const historyResult = await historyTiming.run({ "attention.history.scope": "mine", "attention.history.limit": 40 }, async () => {
      return historyTiming.time("scope_inputs", async () => "secret approval note");
    });

    expect(readResult).toBe("secret issue title");
    expect(historyResult).toBe("secret approval note");
    expect(otel.getTracer).not.toHaveBeenCalled();
    expect(otel.recorded).toEqual([]);
    expect(readTiming.header()).toMatch(/^paperclip_attention;dur=\d+\.\d, attention_bootstrap;dur=\d+\.\d$/);
    expect(readTiming.header()).not.toContain("secret");
    expect(historyTiming.header()).toMatch(/^paperclip_attention_history;dur=\d+\.\d, history_scope_inputs;dur=\d+\.\d$/);
    expect(historyTiming.header()).not.toContain("secret");

    // Whitespace-only endpoint also remains a strict no-op.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "   ";
    await readTiming.time("audience", async () => 42);
    expect(otel.getTracer).not.toHaveBeenCalled();
  });

  it("emits a foldable parent-child span hierarchy with closed attributes only when endpoint is configured", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const timing = createAttentionReadTiming();

    await timing.run(
      {
        "attention.read.mode": "feed",
        "attention.read.view": "mine",
        "attention.read.all": true,
        "attention.read.include_queues": true,
        // Invalid negative/non-integer counts must be dropped.
        "attention.read.item_count": -1,
      },
      async (setRootAttrs) => {
        await timing.time("bootstrap", async () => undefined);
        await timing.time("sources", async () => {
          await timing.time("lane_reviews", async (setLaneAttrs) => {
            setLaneAttrs({ "attention.read.review_count": 12 });
          });
          await timing.time("lane_blocked_roots", async (setLaneAttrs) => {
            setLaneAttrs({ "attention.read.blocked_root_count": 5 });
          });
        });
        setRootAttrs({ "attention.read.item_count": 7, "attention.read.total_count": 19 });
      },
    );

    expect(otel.recorded.map((span) => [span.name, span.parentName, span.ended])).toEqual([
      ["attention.read", null, true],
      ["attention.read.bootstrap", "attention.read", true],
      ["attention.read.sources", "attention.read", true],
      ["attention.read.lane_reviews", "attention.read.sources", true],
      ["attention.read.lane_blocked_roots", "attention.read.sources", true],
    ]);
    expect(otel.recorded[0]?.attributes).toEqual({
      "attention.read.mode": "feed",
      "attention.read.view": "mine",
      "attention.read.all": true,
      "attention.read.include_queues": true,
      "attention.read.item_count": 7,
      "attention.read.total_count": 19,
    });
    expect(otel.recorded[3]?.attributes).toEqual({ "attention.read.review_count": 12 });
    expect(otel.recorded[4]?.attributes).toEqual({ "attention.read.blocked_root_count": 5 });
    expect(timing.header()).toContain("attention_bootstrap;dur=");
    expect(timing.header()).toContain("attention_sources;dur=");
    expect(timing.header()).toContain("attention_lane_reviews;dur=");
  });

  it("folds parallel receipts and nested timing.run calls under one attention.read root span", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const timing = createAttentionReadTiming();
    let resolveReceipts!: () => void;
    const receiptsGate = new Promise<void>((resolve) => {
      resolveReceipts = resolve;
    });
    let rootEndedBeforeReceipts = false;

    const runPromise = timing.run(
      { "attention.read.mode": "feed", "attention.read.all": true },
      async () => {
        // Mirror `GET /attention?view=mine`: `svc.list` calls `timing.run(...)`
        // while the route loads `receipts` in parallel.
        const feedPromise = timing.run(
          { "attention.read.view": "mine", "attention.read.include_queues": true },
          async (setRootAttrs) => {
            await timing.time("bootstrap", async () => undefined);
            setRootAttrs({ "attention.read.item_count": 3, "attention.read.total_count": 5 });
            return "feed";
          },
        );
        const receiptsPromise = timing.time("receipts", async () => {
          await receiptsGate;
          return ["r1"];
        });
        await feedPromise;
        rootEndedBeforeReceipts = otel.recorded[0]?.ended ?? true;
        resolveReceipts();
        return Promise.all([feedPromise, receiptsPromise]);
      },
    );

    const result = await runPromise;
    expect(result).toEqual(["feed", ["r1"]]);
    expect(rootEndedBeforeReceipts).toBe(false);
    // Only one `attention.read` root span is emitted, and both `bootstrap` and
    // `receipts` fold directly beneath it.
    expect(otel.recorded.map((span) => [span.name, span.parentName, span.ended])).toEqual([
      ["attention.read", null, true],
      ["attention.read.receipts", "attention.read", true],
      ["attention.read.bootstrap", "attention.read", true],
    ]);
    expect(otel.recorded[0]?.attributes).toEqual({
      "attention.read.mode": "feed",
      "attention.read.all": true,
      "attention.read.view": "mine",
      "attention.read.include_queues": true,
      "attention.read.item_count": 3,
      "attention.read.total_count": 5,
    });
    expect(timing.header()).toContain("attention_bootstrap;dur=");
    expect(timing.header()).toContain("attention_receipts;dur=");
  });

  it("ignores late attribute writes from an inner timing.run after the outer span rejects", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const timing = createAttentionReadTiming();
    let releaseInner!: () => void;
    const innerGate = new Promise<void>((resolve) => {
      releaseInner = resolve;
    });
    let innerFinished!: Promise<void>;

    await expect(
      timing.run({ "attention.read.mode": "feed" }, async () => {
        innerFinished = timing.run({}, async (setRootAttrs) => {
          await innerGate;
          setRootAttrs({ "attention.read.item_count": 99 });
        });
        const failingReceipts = timing.time("receipts", async () => {
          throw new Error("receipts failed");
        });
        await Promise.all([innerFinished, failingReceipts]);
      }),
    ).rejects.toThrow("receipts failed");

    releaseInner();
    await innerFinished;

    expect(otel.recorded[0]?.ended).toBe(true);
    expect(otel.recorded[0]?.attributes).toEqual({ "attention.read.mode": "feed" });
  });

  it("marks failed spans with ERROR status only (no exception message), ends them, and preserves errors", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const timing = createAttentionHistoryTiming();
    const failure = new Error("sensitive SQL parameter value");

    await expect(
      timing.run({ "attention.history.scope": "mine", "attention.history.handled_for_me": true }, async () => {
        return timing.time("approvals", async () => {
          throw failure;
        });
      }),
    ).rejects.toBe(failure);

    expect(otel.recorded).toHaveLength(2);
    for (const span of otel.recorded) {
      expect(span.ended).toBe(true);
      expect(span.statusCalls).toEqual([{ code: 2 }]);
      expect(JSON.stringify(span)).not.toContain(failure.message);
    }
    expect(timing.header()).toContain("history_approvals;dur=");
    expect(timing.header()).not.toContain(failure.message);
  });

  it.each(["throw_before", "throw_after", "throw_end"] as const)(
    "fails open without retrying work when OTel tracer fails (%s)",
    async (failureMode) => {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
      otel.setMode(failureMode);
      const timing = createAttentionReadTiming();
      let calls = 0;

      const value = await timing.time("enrichment", async () => {
        calls += 1;
        return "ok";
      });

      expect(value).toBe("ok");
      expect(calls).toBe(1);
      expect(timing.header()).toContain("attention_enrichment;dur=");
    },
  );

  it("emits foldable review-liveness OTel child spans without adding sub-phases to Server-Timing", async () => {
    const timing = createAttentionReadTiming();

    // Endpoint unset -> strict no-op, header stays compact.
    await timing.run({ "attention.read.mode": "summary" }, async () => {
      await timing.time("lane_review_liveness", async () => {
        await timing.traceReviewLiveness("active_runs", async () => "ok");
      });
    });
    expect(otel.getTracer).not.toHaveBeenCalled();
    expect(timing.header()).toContain("attention_lane_review_liveness;dur=");
    expect(timing.header()).not.toContain("active_runs");

    // Endpoint configured -> foldable child spans under lane_review_liveness and external_waits.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const tracedTiming = createAttentionReadTiming();
    await tracedTiming.run({ "attention.read.mode": "summary" }, async () => {
      await tracedTiming.time("sources", async () => {
        await tracedTiming.time("lane_review_liveness", async (setLaneAttrs) => {
          setLaneAttrs({ "attention.read.review_liveness.input_count": 4 });
          await tracedTiming.traceReviewLiveness(
            "load_issues",
            async () => undefined,
            {
              "attention.read.review_liveness.skipped_issue_refetch": true,
              "attention.read.review_liveness.active_review_count": 4,
              "attention.read.review_liveness.row_count": -5,
            },
          );
          await tracedTiming.traceReviewLiveness("external_waits", async (setWaitAttrs) => {
            await tracedTiming.traceReviewLiveness("external_waits.candidates", async (setSubAttrs) => {
              setSubAttrs({ "attention.read.review_liveness.row_count": 2 });
            });
            await tracedTiming.traceReviewLiveness("external_waits.chat_authorization", async (setSubAttrs) => {
              setSubAttrs({ "attention.read.review_liveness.row_count": 1 });
            });
            setWaitAttrs({ "attention.read.review_liveness.row_count": 1 });
          }, { "attention.read.review_liveness.external_wait_candidate_count": 3 });
        });
      });
    });

    expect(otel.recorded.map((span) => [span.name, span.parentName, span.ended])).toEqual([
      ["attention.read", null, true],
      ["attention.read.sources", "attention.read", true],
      ["attention.read.lane_review_liveness", "attention.read.sources", true],
      ["attention.read.lane_review_liveness.load_issues", "attention.read.lane_review_liveness", true],
      ["attention.read.lane_review_liveness.external_waits", "attention.read.lane_review_liveness", true],
      [
        "attention.read.lane_review_liveness.external_waits.candidates",
        "attention.read.lane_review_liveness.external_waits",
        true,
      ],
      [
        "attention.read.lane_review_liveness.external_waits.chat_authorization",
        "attention.read.lane_review_liveness.external_waits",
        true,
      ],
    ]);
    expect(otel.recorded[2]?.attributes).toEqual({
      "attention.read.review_liveness.input_count": 4,
    });
    expect(otel.recorded[3]?.attributes).toEqual({
      "attention.read.review_liveness.skipped_issue_refetch": true,
      "attention.read.review_liveness.active_review_count": 4,
    });
    expect(otel.recorded[4]?.attributes).toEqual({
      "attention.read.review_liveness.external_wait_candidate_count": 3,
      "attention.read.review_liveness.row_count": 1,
    });
    const header = tracedTiming.header();
    expect(header).toContain("attention_lane_review_liveness;dur=");
    expect(header).not.toContain("load_issues");
    expect(header).not.toContain("external_waits");
  });

  it("orders Server-Timing phase entries slowest-first after the root metric", async () => {
    let fakeNow = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
    try {
      const timing = createAttentionReadTiming();
      await timing.time("lane_joins", async () => {
        fakeNow += 12.4;
      });
      await timing.time("lane_approvals", async () => {
        fakeNow += 48.2;
      });
      await timing.time("lane_review_liveness", async () => {
        fakeNow += 1_420.5;
      });
      await timing.time("lane_blocker_graph", async () => {
        fakeNow += 385.1;
      });
      fakeNow += 4.0;

      expect(timing.header()).toBe(
        [
          "paperclip_attention;dur=1870.2",
          "attention_lane_review_liveness;dur=1420.5",
          "attention_lane_blocker_graph;dur=385.1",
          "attention_lane_approvals;dur=48.2",
          "attention_lane_joins;dur=12.4",
        ].join(", "),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });
});

import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createIssueCostSummaryReadTiming,
  currentIssueCostSummaryTiming,
} from "./issue-cost-summary-timing.js";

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

describe("issue-cost-summary read timing", () => {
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

  it("stays strictly no-op for OTel when OTEL_EXPORTER_OTLP_ENDPOINT is unset while recording request-local Server-Timing phases", async () => {
    for (const value of [undefined, "", "   "]) {
      if (value === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = value;

      expect(currentIssueCostSummaryTiming()).toBeUndefined();
      const timing = createIssueCostSummaryReadTiming({ "cost_summary.exclude_root": true });
      const result = await timing.run(async () => {
        const active = currentIssueCostSummaryTiming();
        expect(active).toBe(timing);
        await active!.time("lookup", async () => "issue-1");
        await active!.time("access", async () => true);
        await active!.time("tree", async () => ["issue-1"]);
        await Promise.all([
          active!.time("events", async () => ({ costCents: 10 })),
          active!.time("runs", async () => ({ runCount: 2 })),
        ]);
        timing.setAttributes({ "cost_summary.issue_count": 1, "cost_summary.run_count": 2 });
        return "done";
      });

      expect(result).toBe("done");
      expect(currentIssueCostSummaryTiming()).toBeUndefined();
      expect(harness.getTracer).not.toHaveBeenCalled();
      expect(harness.startActiveSpan).not.toHaveBeenCalled();
      expect(harness.spans).toEqual([]);
      const header = timing.header();
      expect(header).toContain("paperclip_cost_summary;dur=");
      expect(header).toContain("cost_summary_lookup;dur=");
      expect(header).toContain("cost_summary_access;dur=");
      expect(header).toContain("cost_summary_tree;dur=");
      expect(header).toContain("cost_summary_events;dur=");
      expect(header).toContain("cost_summary_runs;dur=");
    }
  });

  it("emits a foldable OTel parent/child waterfall with closed attributes and isolates concurrent requests", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstTiming = createIssueCostSummaryReadTiming({ "cost_summary.exclude_root": false });
    const secondTiming = createIssueCostSummaryReadTiming({ "cost_summary.exclude_root": true });

    const first = firstTiming.run(async () => {
      expect(currentIssueCostSummaryTiming()).toBe(firstTiming);
      await currentIssueCostSummaryTiming()!.time("tree", async () => {
        await firstGate;
      });
      await currentIssueCostSummaryTiming()!.time("runs", async () => 3);
      firstTiming.setAttributes({ "cost_summary.issue_count": 4, "cost_summary.run_count": 3 });
      return "first";
    });

    const second = secondTiming.run(async () => {
      expect(currentIssueCostSummaryTiming()).toBe(secondTiming);
      await currentIssueCostSummaryTiming()!.time("events", async () => 0);
      secondTiming.setAttributes({ "cost_summary.issue_count": 0, "cost_summary.run_count": 0 });
      return "second";
    });

    expect(await second).toBe("second");
    releaseFirst();
    expect(await first).toBe("first");

    const roots = harness.spans.filter((span) => span.name === "issue_cost_summary.read");
    expect(roots).toHaveLength(2);
    const [rootOne, rootTwo] = roots;
    expect(rootOne!.parentId).toBeNull();
    expect(rootTwo!.parentId).toBeNull();
    expect(rootOne!.attributes).toEqual({
      "cost_summary.exclude_root": false,
      "cost_summary.issue_count": 4,
      "cost_summary.run_count": 3,
    });
    expect(rootTwo!.attributes).toEqual({
      "cost_summary.exclude_root": true,
      "cost_summary.issue_count": 0,
      "cost_summary.run_count": 0,
    });

    const treeSpan = harness.spans.find((span) => span.name === "issue_cost_summary.read.tree")!;
    const runsSpan = harness.spans.find((span) => span.name === "issue_cost_summary.read.runs")!;
    const eventsSpan = harness.spans.find((span) => span.name === "issue_cost_summary.read.events")!;
    expect(treeSpan.parentId).toBe(rootOne!.id);
    expect(runsSpan.parentId).toBe(rootOne!.id);
    expect(eventsSpan.parentId).toBe(rootTwo!.id);
    expect(harness.spans.every((span) => span.ended)).toBe(true);
  });

  it("ends failed spans with ERROR status without exporting exception text", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";
    const timing = createIssueCostSummaryReadTiming({ "cost_summary.exclude_root": false });
    const failure = new Error("sensitive database detail");

    await expect(
      timing.run(async () => {
        await timing.time("runs", async () => {
          throw failure;
        });
      }),
    ).rejects.toBe(failure);

    expect(harness.spans).toHaveLength(2);
    for (const span of harness.spans) {
      expect(span.ended).toBe(true);
      expect(span.status).toEqual({ code: 2 });
      expect(span.status?.message).toBeUndefined();
    }
    expect(timing.header()).toContain("cost_summary_runs;dur=");
    expect(timing.header()).not.toContain(failure.message);
  });

  it.each(["getTracer", "startActiveSpan", "setAttribute", "end"] as const)(
    "fails open without duplicating work when OTel %s throws",
    async (fault) => {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";
      harness.failOn = fault;
      const timing = createIssueCostSummaryReadTiming({ "cost_summary.exclude_root": false });
      const work = vi.fn(async () => "ok");

      const result = await timing.run(async () => {
        const value = await currentIssueCostSummaryTiming()!.time("runs", work);
        timing.setAttributes({ "cost_summary.issue_count": 2, "cost_summary.run_count": 1 });
        return value;
      });

      expect(result).toBe("ok");
      expect(work).toHaveBeenCalledTimes(1);
    },
  );
});

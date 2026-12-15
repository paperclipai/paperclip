import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createIssueLiveRunsReadTiming,
  createLiveRunsReadTiming,
  createRecentTasksReadTiming,
} from "./live-runs-timing.js";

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

describe("live-runs and recent-tasks read timing", () => {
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

  it("stays strictly no-op for OTel when OTEL_EXPORTER_OTLP_ENDPOINT is unset while recording Server-Timing", async () => {
    for (const value of [undefined, "", "   "]) {
      if (value === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = value;

      const timing = createLiveRunsReadTiming({ "live_runs.mode": "live", "live_runs.limit": 50 });
      const result = await timing.run(async () => {
        const rows = await timing.time("query", async () => ["secret-run-value"]);
        timing.setAttributes({ "live_runs.row_count": rows.length });
        return rows;
      });
      expect(result).toEqual(["secret-run-value"]);
      expect(harness.getTracer).not.toHaveBeenCalled();
      expect(harness.startActiveSpan).not.toHaveBeenCalled();
      expect(harness.spans).toEqual([]);
      expect(timing.header()).toMatch(/^paperclip_live_runs;dur=\d+\.\d, live_runs_query;dur=\d+\.\d$/);
      expect(timing.header()).not.toContain("secret");
    }
  });

  it("emits a foldable OTel parent/child waterfall with closed attributes and isolates concurrent requests", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const firstTiming = createLiveRunsReadTiming({
      "live_runs.mode": "live",
      "live_runs.limit": 50,
      "live_runs.min_count": 0,
    });
    const secondTiming = createLiveRunsReadTiming({
      "live_runs.mode": "padded",
      "live_runs.limit": 20,
      "live_runs.min_count": 4,
    });

    const first = firstTiming.run(async () => {
      await firstTiming.time("access", async () => true);
      await firstTiming.time("projections", async () => {
        await firstTiming.time("projections_finalizations", async () => {
          await firstGate;
        });
      });
      firstTiming.setAttributes({ "live_runs.row_count": 3, "live_runs.readable_count": 2 });
      return "first";
    });

    const second = secondTiming.run(async () => {
      await secondTiming.time("query", async () => []);
      secondTiming.setAttributes({ "live_runs.row_count": 0, "live_runs.readable_count": 0 });
      return "second";
    });

    expect(await second).toBe("second");
    releaseFirst();
    expect(await first).toBe("first");

    const roots = harness.spans.filter((span) => span.name === "live_runs.read");
    expect(roots).toHaveLength(2);
    const [rootOne, rootTwo] = roots;
    expect(rootOne!.parentId).toBeNull();
    expect(rootTwo!.parentId).toBeNull();
    expect(rootOne!.ended).toBe(true);
    expect(rootTwo!.ended).toBe(true);
    expect(rootOne!.attributes).toEqual({
      "live_runs.mode": "live",
      "live_runs.limit": 50,
      "live_runs.min_count": 0,
      "live_runs.row_count": 3,
      "live_runs.readable_count": 2,
    });

    const accessSpan = harness.spans.find((span) => span.name === "live_runs.read.access")!;
    const projSpan = harness.spans.find((span) => span.name === "live_runs.read.projections")!;
    const finSpan = harness.spans.find((span) => span.name === "live_runs.read.projections_finalizations")!;
    const secondQuerySpan = harness.spans.find((span) => span.name === "live_runs.read.query")!;

    expect(accessSpan.parentId).toBe(rootOne!.id);
    expect(projSpan.parentId).toBe(rootOne!.id);
    expect(finSpan.parentId).toBe(projSpan.id);
    expect(secondQuerySpan.parentId).toBe(rootTwo!.id);
    expect(harness.spans.every((span) => span.ended)).toBe(true);
  });

  it("emits issue live-runs and recent-tasks hierarchies and Server-Timing headers", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";

    const issueTiming = createIssueLiveRunsReadTiming();
    await issueTiming.run(async () => {
      await issueTiming.time("issue_lookup", async () => ({ id: "private-id" }));
      await issueTiming.time("query", async () => []);
      issueTiming.setAttributes({ "live_runs.row_count": 0 });
    });
    expect(issueTiming.header()).toMatch(
      /^paperclip_issue_live_runs;dur=\d+\.\d, issue_live_runs_issue_lookup;dur=\d+\.\d, issue_live_runs_query;dur=\d+\.\d$/,
    );

    const recentTiming = createRecentTasksReadTiming();
    await recentTiming.run(async () => {
      await recentTiming.time("access", async () => true);
      await Promise.all([
        recentTiming.time("company_access", async () => true),
        recentTiming.time("query", async () => []),
      ]);
      recentTiming.setAttributes({ "recent_tasks.entry_count": 12 });
    });
    expect(recentTiming.header()).toContain("paperclip_recent_tasks;dur=");
    expect(recentTiming.header()).toContain("recent_tasks_query;dur=");

    const recentRoot = harness.spans.find((span) => span.name === "recent_tasks.read")!;
    const recentQuery = harness.spans.find((span) => span.name === "recent_tasks.read.query")!;
    expect(recentRoot.tracer).toBe("paperclip.recent-tasks");
    expect(recentRoot.attributes).toEqual({ "recent_tasks.entry_count": 12 });
    expect(recentQuery.parentId).toBe(recentRoot.id);
  });

  it("ends failed spans with ERROR status without exporting exception text", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";
    const timing = createLiveRunsReadTiming({ "live_runs.mode": "live" });
    const failure = new Error("sensitive pg connection detail");

    await expect(timing.run(async () => {
      await timing.time("query", async () => {
        throw failure;
      });
    })).rejects.toBe(failure);

    expect(harness.spans).toHaveLength(2);
    for (const span of harness.spans) {
      expect(span.ended).toBe(true);
      expect(span.status).toEqual({ code: 2 });
      expect(span.status?.message).toBeUndefined();
    }
    expect(timing.header()).toContain("live_runs_query;dur=");
    expect(timing.header()).not.toContain(failure.message);
  });

  it.each(["getTracer", "startActiveSpan", "setAttribute", "end"] as const)(
    "fails open without duplicating work when OTel %s throws",
    async (fault) => {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";
      harness.failOn = fault;
      const timing = createRecentTasksReadTiming();
      const work = vi.fn(async () => "ok");

      const result = await timing.run(async () => {
        const value = await timing.time("query", work);
        timing.setAttributes({ "recent_tasks.entry_count": 1 });
        return value;
      });

      expect(result).toBe("ok");
      expect(work).toHaveBeenCalledTimes(1);
    },
  );
});

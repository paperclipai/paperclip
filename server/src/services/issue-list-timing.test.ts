import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInboxMineTiming } from "./inbox-mine-timing.js";
import { mapWithConcurrency } from "./issue-comment-stats.js";
import {
  ISSUE_LIST_OTEL_TRACER_NAME,
  createIssueCountTiming,
  createIssueListTiming,
  createIssueSummariesTiming,
  runObservedPhase,
} from "./issue-list-timing.js";

describe("issue list, inbox mine, and issue summaries timing", () => {
  let exporter: InMemorySpanExporter;
  let provider: TracerProvider;
  let manager: AsyncLocalStorageContextManager;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    manager = new AsyncLocalStorageContextManager().enable();
    expect(context.setGlobalContextManager(manager)).toBe(true);
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    trace.disable();
    context.disable();
    manager.disable();
    await provider.shutdown();
  });

  it("remains a no-op for OTel when OTEL_EXPORTER_OTLP_ENDPOINT is unset even with a registered provider", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
    const listTiming = createIssueListTiming({ view: "rows", hasIds: true });
    const summariesTiming = createIssueSummariesTiming({ navigation: true, idCount: 15 });
    const countTiming = createIssueCountTiming({ hasSearch: false });
    const inboxTiming = createInboxMineTiming();

    expect(await listTiming.time("access", async () => "ok-list")).toBe("ok-list");
    expect(await listTiming.listPhases("query", async () => 15)).toBe(15);
    expect(await listTiming.subphase("interruptions.wave1_runs", async () => "ok-sub")).toBe("ok-sub");
    expect(await listTiming.subphase("handoff.activity", async () => "ok-handoff")).toBe("ok-handoff");
    expect(await summariesTiming.time("summaries", async () => "ok-summaries")).toBe("ok-summaries");
    expect(await countTiming.time("liveness", async () => 42)).toBe(42);
    expect(await inboxTiming.time("issues", () => inboxTiming.listPhases("candidates", async () => "ok-inbox"))).toBe("ok-inbox");

    expect(exporter.getFinishedSpans()).toHaveLength(0);
    expect(listTiming.header()).toMatch(/^paperclip_issues;dur=\d+\.\d, issues_access;dur=\d+\.\d, issues_query;dur=\d+\.\d$/);
    expect(listTiming.header()).not.toContain("wave1_runs");
    expect(listTiming.header()).not.toContain("handoff");
    expect(summariesTiming.header()).toMatch(/^paperclip_summaries;dur=\d+\.\d, summaries_summaries;dur=\d+\.\d$/);
    expect(countTiming.header()).toMatch(/^paperclip_issues_count;dur=\d+\.\d, issues_count_liveness;dur=\d+\.\d$/);
    expect(inboxTiming.header()).toMatch(/^paperclip_inbox;dur=\d+\.\d, inbox_issues_candidates;dur=\d+\.\d, inbox_issues;dur=\d+\.\d$/);
  });

  it("folds issue.list, inbox.mine, and issue.summaries child spans under the active parent span with closed attributes only", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const rootTracer = trace.getTracer("http.server.test");

    await rootTracer.startActiveSpan("GET /api/companies/:companyId/issues", async (httpSpan) => {
      const timing = createIssueListTiming({ view: "rows", hasIds: true });
      await timing.time("access", async () => undefined);
      await timing.time("list", async () => {
        await timing.listPhases("query", async () => undefined);
        await timing.listPhases("attention", async () => {
          await timing.listPhases("blocker_attention", async () => undefined);
          await timing.listPhases("review_attention", async () => undefined);
        });
      });
      await timing.time("interruptions", async () => {
        await timing.subphase("interruptions.wave1_runs", async () => undefined, {
          "paperclip.issue_list.issue_count": 25,
        });
        await timing.subphase("interruptions.wave1_waits", async () => undefined);
        await timing.subphase("interruptions.wave2", async () => undefined);
      });
      await timing.time("handoff", async () => {
        await timing.subphase("handoff.activity", async () => undefined, {
          "paperclip.issue_list.issue_count": 25,
        });
        await timing.subphase("handoff.liveness", async () => undefined, {
          "paperclip.issue_list.issue_count": 2,
        });
      });
      expect(timing.header()).not.toContain("wave1_runs");
      expect(timing.header()).not.toContain("handoff.activity");
      expect(timing.header()).toContain("issues_interruptions;dur=");
      expect(timing.header()).toContain("issues_handoff;dur=");
      httpSpan.end();
    });

    await rootTracer.startActiveSpan("GET /api/companies/:companyId/inbox/mine", async (httpSpan) => {
      const timing = createInboxMineTiming();
      await timing.time("issues", async () => {
        await timing.listPhases("candidates", async () => undefined);
        await timing.listPhases("query", async () => undefined);
      });
      httpSpan.end();
    });

    await rootTracer.startActiveSpan("GET /api/companies/:companyId/issues/summaries", async (httpSpan) => {
      const timing = createIssueSummariesTiming({ navigation: true, idCount: 28 });
      await timing.time("summaries", async () => undefined);
      await timing.time("navigation", async () => undefined);
      httpSpan.end();
    });

    await rootTracer.startActiveSpan("GET /api/companies/:companyId/issues/count", async (httpSpan) => {
      const timing = createIssueCountTiming({ hasSearch: true });
      await timing.time("access", async () => undefined);
      await timing.time("candidates", async () => undefined);
      await timing.time("liveness", async () => undefined);
      await timing.time("search", async () => undefined);
      expect(timing.header()).toContain("issues_count_liveness;dur=");
      expect(timing.header()).toContain("issues_count_search;dur=");
      httpSpan.end();
    });

    const spans = exporter.getFinishedSpans();
    const byName = new Map(spans.map((span) => [span.name, span]));

    const listHttp = byName.get("GET /api/companies/:companyId/issues")!;
    const listRoot = byName.get("issue.list.list")!;
    const listQuery = byName.get("issue.list.query")!;
    const listAttention = byName.get("issue.list.attention")!;
    const listBlocker = byName.get("issue.list.blocker_attention")!;
    expect(listRoot.instrumentationScope.name).toBe(ISSUE_LIST_OTEL_TRACER_NAME);
    expect(listRoot.parentSpanContext?.spanId).toBe(listHttp.spanContext().spanId);
    expect(listQuery.parentSpanContext?.spanId).toBe(listRoot.spanContext().spanId);
    expect(listAttention.parentSpanContext?.spanId).toBe(listRoot.spanContext().spanId);
    expect(listBlocker.parentSpanContext?.spanId).toBe(listAttention.spanContext().spanId);
    expect(listRoot.attributes).toEqual({
      "paperclip.issue_list.view": "rows",
      "paperclip.issue_list.has_ids": true,
    });

    const interruptionsSpan = byName.get("issue.list.interruptions")!;
    const wave1RunsSpan = byName.get("issue.list.interruptions.wave1_runs")!;
    const wave2Span = byName.get("issue.list.interruptions.wave2")!;
    expect(interruptionsSpan.parentSpanContext?.spanId).toBe(listHttp.spanContext().spanId);
    expect(wave1RunsSpan.parentSpanContext?.spanId).toBe(interruptionsSpan.spanContext().spanId);
    expect(wave2Span.parentSpanContext?.spanId).toBe(interruptionsSpan.spanContext().spanId);
    expect(wave1RunsSpan.attributes).toEqual({
      "paperclip.issue_list.view": "rows",
      "paperclip.issue_list.has_ids": true,
      "paperclip.issue_list.issue_count": 25,
    });

    const handoffSpan = byName.get("issue.list.handoff")!;
    const handoffActivitySpan = byName.get("issue.list.handoff.activity")!;
    const handoffLivenessSpan = byName.get("issue.list.handoff.liveness")!;
    expect(handoffSpan.parentSpanContext?.spanId).toBe(listHttp.spanContext().spanId);
    expect(handoffActivitySpan.parentSpanContext?.spanId).toBe(handoffSpan.spanContext().spanId);
    expect(handoffLivenessSpan.parentSpanContext?.spanId).toBe(handoffSpan.spanContext().spanId);
    expect(handoffLivenessSpan.attributes).toEqual({
      "paperclip.issue_list.view": "rows",
      "paperclip.issue_list.has_ids": true,
      "paperclip.issue_list.issue_count": 2,
    });

    const inboxHttp = byName.get("GET /api/companies/:companyId/inbox/mine")!;
    const inboxIssues = byName.get("inbox.mine.issues")!;
    const inboxCandidates = byName.get("inbox.mine.issues_candidates")!;
    expect(inboxIssues.instrumentationScope.name).toBe(ISSUE_LIST_OTEL_TRACER_NAME);
    expect(inboxIssues.parentSpanContext?.spanId).toBe(inboxHttp.spanContext().spanId);
    expect(inboxCandidates.parentSpanContext?.spanId).toBe(inboxIssues.spanContext().spanId);
    expect(inboxCandidates.attributes).toEqual({});

    const summariesHttp = byName.get("GET /api/companies/:companyId/issues/summaries")!;
    const summariesNav = byName.get("issue.summaries.navigation")!;
    expect(summariesNav.instrumentationScope.name).toBe(ISSUE_LIST_OTEL_TRACER_NAME);
    expect(summariesNav.parentSpanContext?.spanId).toBe(summariesHttp.spanContext().spanId);
    expect(summariesNav.attributes).toEqual({
      "paperclip.issue_summaries.navigation": true,
      "paperclip.issue_summaries.id_count": 28,
    });

    const countHttp = byName.get("GET /api/companies/:companyId/issues/count")!;
    const countLiveness = byName.get("issue.count.liveness")!;
    expect(countLiveness.instrumentationScope.name).toBe(ISSUE_LIST_OTEL_TRACER_NAME);
    expect(countLiveness.parentSpanContext?.spanId).toBe(countHttp.spanContext().spanId);
    expect(countLiveness.attributes).toEqual({
      "paperclip.issue_count.has_search": true,
    });
  });

  it("ends spans with ERROR status without exporting error text or altering thrown errors", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const timing = createIssueListTiming({ view: "index", hasIds: false });
    const secretError = new Error("private SQL detail for tenant-secret");

    await expect(
      timing.time("query", async () => {
        throw secretError;
      }),
    ).rejects.toBe(secretError);

    const [span] = exporter.getFinishedSpans();
    expect(span?.name).toBe("issue.list.query");
    expect(span?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(span?.status.message).toBeUndefined();
    expect(span?.events).toHaveLength(0);
    expect(timing.header()).toContain("issues_query;dur=");
    expect(timing.header()).not.toContain("private");
    expect(timing.header()).not.toContain("tenant-secret");
  });

  it("fails open without double-invoking the read when tracer start throws", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    vi.spyOn(trace, "getTracer").mockImplementation(() => {
      throw new Error("tracer unavailable");
    });

    const read = vi.fn(async () => "safe-result");
    expect(await runObservedPhase("issue.list.query", read)).toBe("safe-result");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("merges shared phases for coalesced requests while preferring local phases", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
    const primary = createIssueListTiming({ view: "rows", hasIds: true });
    await primary.time("access", async () => undefined);
    await primary.listPhases("query", async () => undefined);

    const coalesced = createIssueListTiming({ view: "rows", hasIds: true });
    await coalesced.time("access", async () => undefined);

    const header = coalesced.header(primary.phases());
    expect(header).toMatch(/^paperclip_issues;dur=\d+\.\d/);
    expect(header).toContain("issues_access;dur=");
    expect(header).toContain("issues_query;dur=");
  });

  it("caps parallel chunk execution at the configured concurrency limit while preserving order", async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await mapWithConcurrency(
      Array.from({ length: 12 }, (_, idx) => idx),
      4,
      async (item) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return item * 10;
      },
    );
    expect(peak).toBe(4);
    expect(results).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110]);
  });
});

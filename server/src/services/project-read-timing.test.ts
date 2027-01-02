import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROJECT_READ_OTEL_TRACER_NAME,
  createProjectChatTasksTiming,
  createProjectListTiming,
  createProjectReadTiming,
  runObservedProjectReadPhase,
} from "./project-read-timing.js";

describe("project read timing and OTel instrumentation", () => {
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

  it("stays a strict OTel no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset while emitting compact Server-Timing", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
    const timing = createProjectReadTiming({ lookupKind: "slug" });

    expect(await timing.time("resolve", async () => "row")).toBe("row");
    expect(await timing.time("access", async () => true)).toBe(true);
    expect(
      await timing.time("hydrate", async () => {
        await timing.subphase("goals", async () => []);
        await timing.subphase("workspaces", async () => []);
        await timing.subphase("providers", async () => []);
        await timing.subphase("managed", async () => []);
        return "hydrated";
      }),
    ).toBe("hydrated");

    expect(exporter.getFinishedSpans()).toHaveLength(0);
    const header = timing.header();
    expect(header).toMatch(
      /^paperclip_project;dur=\d+\.\d, project_resolve;dur=\d+\.\d, project_access;dur=\d+\.\d, project_hydrate;dur=\d+\.\d$/,
    );
    expect(header).not.toContain("goals");
    expect(header).not.toContain("workspaces");
    expect(header).not.toContain("providers");
    expect(header).not.toContain("managed");
  });

  it("folds project.read phases under the active HTTP span and hydration subphases under project.read.hydrate", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const rootTracer = trace.getTracer("http.server.test");

    await rootTracer.startActiveSpan("GET /api/projects/:id", async (httpSpan) => {
      const timing = createProjectReadTiming({ lookupKind: "slug" });
      await timing.time("resolve", async () => undefined);
      await timing.time("access", async () => undefined);
      await timing.time(
        "hydrate",
        async () => {
          await timing.subphase("goals", async () => undefined);
          await timing.subphase("workspaces", async () => undefined);
          await timing.subphase("providers", async () => undefined);
          await timing.subphase("managed", async () => undefined);
        },
        { "paperclip.project_read.preloaded_row": true, "paperclip.project_read.found": true },
      );
      httpSpan.end();
    });

    const spans = exporter.getFinishedSpans();
    const byName = new Map(spans.map((span) => [span.name, span]));

    const httpSpan = byName.get("GET /api/projects/:id")!;
    const resolveSpan = byName.get("project.read.resolve")!;
    const accessSpan = byName.get("project.read.access")!;
    const hydrateSpan = byName.get("project.read.hydrate")!;
    const goalsSpan = byName.get("project.read.goals")!;
    const workspacesSpan = byName.get("project.read.workspaces")!;
    const providersSpan = byName.get("project.read.providers")!;
    const managedSpan = byName.get("project.read.managed")!;

    expect(resolveSpan.instrumentationScope.name).toBe(PROJECT_READ_OTEL_TRACER_NAME);
    expect(resolveSpan.parentSpanContext?.spanId).toBe(httpSpan.spanContext().spanId);
    expect(accessSpan.parentSpanContext?.spanId).toBe(httpSpan.spanContext().spanId);
    expect(hydrateSpan.parentSpanContext?.spanId).toBe(httpSpan.spanContext().spanId);
    expect(goalsSpan.parentSpanContext?.spanId).toBe(hydrateSpan.spanContext().spanId);
    expect(workspacesSpan.parentSpanContext?.spanId).toBe(hydrateSpan.spanContext().spanId);
    expect(providersSpan.parentSpanContext?.spanId).toBe(hydrateSpan.spanContext().spanId);
    expect(managedSpan.parentSpanContext?.spanId).toBe(hydrateSpan.spanContext().spanId);

    expect(hydrateSpan.attributes).toEqual({
      "paperclip.project_read.lookup_kind": "slug",
      "paperclip.project_read.preloaded_row": true,
      "paperclip.project_read.found": true,
    });
  });

  it("marks failed spans with ERROR status without exporting error text or altering thrown errors", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const timing = createProjectReadTiming({ lookupKind: "uuid" });
    const secretError = new Error("sensitive SQL detail for secret-project");

    await expect(
      timing.time("resolve", async () => {
        throw secretError;
      }),
    ).rejects.toBe(secretError);

    const [span] = exporter.getFinishedSpans();
    expect(span?.name).toBe("project.read.resolve");
    expect(span?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(span?.status.message).toBeUndefined();
    expect(span?.events).toHaveLength(0);
    expect(timing.header()).toContain("project_resolve;dur=");
    expect(timing.header()).not.toContain("secret-project");
  });

  it("fails open without double-invoking the read when tracer lookup throws", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    vi.spyOn(trace, "getTracer").mockImplementation(() => {
      throw new Error("tracer unavailable");
    });

    const read = vi.fn(async () => "safe-result");
    expect(await runObservedProjectReadPhase("project.read.resolve", read)).toBe("safe-result");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps createProjectListTiming a strict OTel no-op when unset and folds project.list.<phase> spans under project.list when set", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
    const noOtelTiming = createProjectListTiming({ view: "full" });
    await noOtelTiming.run(async () => {
      await Promise.all([
        noOtelTiming.time("list", async () => ["p1"]),
        noOtelTiming.time("decide", async () => true),
      ]);
      await noOtelTiming.time("filter", async () => ["p1"]);
      noOtelTiming.setAttributes({ "paperclip.project_list.count": 1 });
    });

    expect(exporter.getFinishedSpans()).toHaveLength(0);
    const noOtelHeader = noOtelTiming.header();
    expect(noOtelHeader).toMatch(/^paperclip_projects;dur=\d+\.\d+, /);
    expect(noOtelHeader).toContain("projects_list;dur=");
    expect(noOtelHeader).toContain("projects_decide;dur=");
    expect(noOtelHeader).toContain("projects_filter;dur=");

    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "otel-collector.internal:4318");
    const rootTracer = trace.getTracer("http.server.test");
    await rootTracer.startActiveSpan("GET /api/companies/:companyId/projects", async (httpSpan) => {
      const timing = createProjectListTiming({ view: "summary" });
      await timing.run(async () => {
        await timing.time("candidates", async () => ["p1", "p2"]);
        await timing.time("list", async () => ["p1"]);
        await timing.time("filter", async () => ["p1"]);
        timing.setAttributes({ "paperclip.project_list.count": 1 });
      });
      httpSpan.end();
    });

    const spans = exporter.getFinishedSpans();
    const byName = new Map(spans.map((span) => [span.name, span]));
    const httpSpan = byName.get("GET /api/companies/:companyId/projects")!;
    const listRootSpan = byName.get("project.list")!;
    const candidatesSpan = byName.get("project.list.candidates")!;
    const listSpan = byName.get("project.list.list")!;
    const filterSpan = byName.get("project.list.filter")!;

    expect(listRootSpan.instrumentationScope.name).toBe(PROJECT_READ_OTEL_TRACER_NAME);
    expect(listRootSpan.parentSpanContext?.spanId).toBe(httpSpan.spanContext().spanId);
    expect(candidatesSpan.parentSpanContext?.spanId).toBe(listRootSpan.spanContext().spanId);
    expect(listSpan.parentSpanContext?.spanId).toBe(listRootSpan.spanContext().spanId);
    expect(filterSpan.parentSpanContext?.spanId).toBe(listRootSpan.spanContext().spanId);
    expect(listRootSpan.attributes).toEqual({
      "paperclip.project_list.view": "summary",
      "paperclip.project_list.count": 1,
    });
  });

  it("keeps createProjectChatTasksTiming a strict OTel no-op when unset and folds project.chat_tasks.<phase> spans under project.chat_tasks when set", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
    const noOtelTiming = createProjectChatTasksTiming({ hasCursor: false, hasSearch: true });
    await noOtelTiming.run(async () => {
      await noOtelTiming.time("access", async () => undefined);
      await noOtelTiming.time("linked", async () => ["t1"]);
      await noOtelTiming.time("issues", async () => ["t1", "t2"]);
      await noOtelTiming.time("groups", async () => undefined);
      noOtelTiming.setAttributes({
        "paperclip.project_chat_tasks.linked_count": 1,
        "paperclip.project_chat_tasks.count": 2,
      });
    });

    expect(exporter.getFinishedSpans()).toHaveLength(0);
    const noOtelHeader = noOtelTiming.header();
    expect(noOtelHeader).toMatch(/^paperclip_project_chat_tasks;dur=\d+\.\d+, /);
    expect(noOtelHeader).toContain("pct_access;dur=");
    expect(noOtelHeader).toContain("pct_linked;dur=");
    expect(noOtelHeader).toContain("pct_issues;dur=");
    expect(noOtelHeader).toContain("pct_groups;dur=");

    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const rootTracer = trace.getTracer("http.server.test");
    await rootTracer.startActiveSpan("GET /api/projects/:id/chat-tasks", async (httpSpan) => {
      const timing = createProjectChatTasksTiming({ hasCursor: true, hasSearch: false });
      await timing.run(async () => {
        await timing.time("access", async () => undefined);
        await timing.time("linked", async () => []);
        await timing.time("issues", async () => ["t1"]);
        await timing.time("asking", async () => []);
        await timing.time("groups", async () => undefined);
        timing.setAttributes({
          "paperclip.project_chat_tasks.linked_count": 0,
          "paperclip.project_chat_tasks.count": 1,
        });
      });
      httpSpan.end();
    });

    const spans = exporter.getFinishedSpans();
    const byName = new Map(spans.map((span) => [span.name, span]));
    const httpSpan = byName.get("GET /api/projects/:id/chat-tasks")!;
    const rootSpan = byName.get("project.chat_tasks")!;
    const accessSpan = byName.get("project.chat_tasks.access")!;
    const linkedSpan = byName.get("project.chat_tasks.linked")!;
    const issuesSpan = byName.get("project.chat_tasks.issues")!;
    const askingSpan = byName.get("project.chat_tasks.asking")!;
    const groupsSpan = byName.get("project.chat_tasks.groups")!;

    expect(rootSpan.instrumentationScope.name).toBe(PROJECT_READ_OTEL_TRACER_NAME);
    expect(rootSpan.parentSpanContext?.spanId).toBe(httpSpan.spanContext().spanId);
    expect(accessSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    expect(linkedSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    expect(issuesSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    expect(askingSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    expect(groupsSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    expect(rootSpan.attributes).toEqual({
      "paperclip.project_chat_tasks.has_cursor": true,
      "paperclip.project_chat_tasks.has_search": false,
      "paperclip.project_chat_tasks.linked_count": 0,
      "paperclip.project_chat_tasks.count": 1,
    });
  });
});

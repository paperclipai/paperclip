import { afterEach, describe, expect, it, vi } from "vitest";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { createCompanyArtifactsReadTiming } from "./company-artifacts-timing.js";

describe("createCompanyArtifactsReadTiming", () => {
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

    const timing = createCompanyArtifactsReadTiming();
    await timing.run(
      {
        "artifacts.read.view": "list",
        "artifacts.read.group_by": "task",
        "artifacts.read.kind": "all",
        "artifacts.read.limit": 30,
      },
      async (setAttrs) => {
        await timing.time("auth", async () => "ok");
        await timing.time("sources", async () => "rows");
        await timing.time("previews", async (setPhaseAttrs) => {
          setPhaseAttrs({
            "artifacts.read.preview_doc_cached_count": 4,
            "artifacts.read.preview_doc_fetched_count": 2,
          });
        });
        setAttrs({ "artifacts.read.result_count": 30 });
      },
    );

    expect(getTracerSpy).not.toHaveBeenCalled();
    const header = timing.header();
    expect(header).toMatch(/^paperclip_artifacts;dur=\d+\.\d+, /);
    expect(header).toContain("artifacts_auth;dur=");
    expect(header).toContain("artifacts_sources;dur=");
    expect(header).toContain("artifacts_previews;dur=");
  });

  it("emits foldable OTel root and phase spans with closed attributes when OTEL_EXPORTER_OTLP_ENDPOINT is set", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const spans: Array<{ name: string; attributes: Record<string, unknown>; ended: boolean; status?: unknown }> = [];
    vi.spyOn(trace, "getTracer").mockReturnValue({
      startActiveSpan: (
        name: string,
        options: { attributes?: Record<string, unknown> },
        fn: (span: {
          setAttributes: (attrs: Record<string, unknown>) => void;
          setStatus: (s: unknown) => void;
          end: () => void;
        }) => unknown,
      ) => {
        const record = { name, attributes: { ...(options?.attributes ?? {}) }, ended: false, status: undefined as unknown };
        spans.push(record);
        return fn({
          setAttributes: (attrs) => Object.assign(record.attributes, attrs),
          setStatus: (s) => { record.status = s; },
          end: () => { record.ended = true; },
        });
      },
    } as never);

    const timing = createCompanyArtifactsReadTiming();
    await timing.run(
      {
        "artifacts.read.view": "list",
        "artifacts.read.group_by": "parent_task",
        "artifacts.read.kind": "all",
        "artifacts.read.limit": 30,
      },
      async (setAttrs) => {
        await timing.time("auth", async () => "ok");
        await timing.time("sources", async () => "rows");
        await timing.time("ancestors", async () => "anc");
        await timing.time("previews", async (setPhaseAttrs) => {
          setPhaseAttrs({
            "artifacts.read.preview_doc_cached_count": 10,
            "artifacts.read.preview_doc_fetched_count": 0,
          });
        });
        setAttrs({ "artifacts.read.result_count": 25 });
      },
    );

    expect(spans.map((s) => s.name)).toEqual([
      "artifacts.read",
      "artifacts.read.auth",
      "artifacts.read.sources",
      "artifacts.read.ancestors",
      "artifacts.read.previews",
    ]);
    expect(spans[0]?.attributes).toEqual({
      "artifacts.read.view": "list",
      "artifacts.read.group_by": "parent_task",
      "artifacts.read.kind": "all",
      "artifacts.read.limit": 30,
      "artifacts.read.result_count": 25,
    });
    expect(spans[4]?.attributes).toEqual({
      "artifacts.read.preview_doc_cached_count": 10,
      "artifacts.read.preview_doc_fetched_count": 0,
    });
    expect(spans.every((s) => s.ended)).toBe(true);
  });

  it("marks OTel span ERROR without attaching exception messages and fails open when tracer throws", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
    const statuses: unknown[] = [];
    vi.spyOn(trace, "getTracer").mockReturnValue({
      startActiveSpan: (_name: string, _opts: unknown, fn: (span: unknown) => unknown) =>
        fn({
          setAttributes: () => {},
          setStatus: (s: unknown) => statuses.push(s),
          end: () => {},
        }),
    } as never);

    const timing = createCompanyArtifactsReadTiming();
    await expect(
      timing.time("sources", async () => {
        throw new Error("sensitive failure detail");
      }),
    ).rejects.toThrow("sensitive failure detail");
    expect(statuses).toEqual([{ code: SpanStatusCode.ERROR }]);

    vi.spyOn(trace, "getTracer").mockImplementation(() => {
      throw new Error("broken tracer");
    });
    await expect(timing.time("previews", async () => 42)).resolves.toBe(42);
  });
});

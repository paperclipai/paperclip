// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Metric } from "web-vitals";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-web";
import type { BrowserTracingConfig } from "@paperclipai/shared";
import { createPageLoadRecorder } from "./page-load-recorder";
import type { TracingSdkHandle } from "./controller";

const vitalCallbacks = vi.hoisted(() => [] as Array<(metric: Metric) => void>);

vi.mock("web-vitals", () => ({
  onLCP: (callback: (metric: Metric) => void) => vitalCallbacks.push(callback),
  onINP: (callback: (metric: Metric) => void) => vitalCallbacks.push(callback),
  onCLS: (callback: (metric: Metric) => void) => vitalCallbacks.push(callback),
}));

const { startTracingSdk } = await import("./sdk");

const config: BrowserTracingConfig = {
  tracesUrl: "https://api.honeycomb.io/v1/traces",
  ingestKey: "hcaik_test",
  serviceName: "paperclip-web",
  environment: "staging",
  sampleRate: 1,
};

/** An exporter whose every batch fails, like a blocked or offline ingest endpoint. */
class FailingExporter implements SpanExporter {
  exported: ReadableSpan[] = [];
  export(spans: ReadableSpan[], resultCallback: Parameters<SpanExporter["export"]>[1]): void {
    this.exported.push(...spans);
    resultCallback({ code: 1 });
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

function idleRecorder() {
  return createPageLoadRecorder({
    now: () => performance.now(),
    requestFrame: () => 0,
    cancelFrame: () => {},
    setTimer: () => 0,
    clearTimer: () => {},
    isDocumentHidden: () => false,
    hasPendingPrimaryData: () => false,
    readGates: () => ({ blockingCount: 0, contentCount: 0, pendingContentCount: 0, lastContentReadyAt: null }),
  });
}

describe("web vital flush while the tab hides", () => {
  let handle: TracingSdkHandle | null = null;
  const visibility = vi.spyOn(document, "visibilityState", "get");

  afterEach(async () => {
    visibility.mockReset();
    vitalCallbacks.length = 0;
    await handle?.shutdown();
    handle = null;
  });

  it("does not leave an unhandled rejection when the span export fails", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const exporter = new FailingExporter();
      handle = startTracingSdk(config, idleRecorder(), { exporter });
      expect(vitalCallbacks).toHaveLength(3);

      visibility.mockReturnValue("hidden");
      vitalCallbacks[0]!({
        name: "LCP",
        value: 1234,
        rating: "good",
        delta: 1234,
        id: "v1",
        entries: [],
        navigationType: "navigate",
        navigationId: 1,
      } as Metric);

      // Let the flush settle and Node report any unhandled rejection.
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(exporter.exported.map((span) => span.name)).toEqual(["web_vital.lcp"]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

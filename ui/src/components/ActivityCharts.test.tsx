import type { HeartbeatRun } from "@paperclipai/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import {
  getLast14Days,
  IssueStatusChart,
  PriorityChart,
  RunActivityChart,
  SuccessRateChart,
} from "./ActivityCharts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each([
  ["2026-03-12T23:30Z", "2026-03-08"],
  ["2026-11-05T00:30Z", "2026-11-01"],
])("shows each UTC day once across the Los Angeles clock change at %s", (now, day) => {
  vi.stubEnv("TZ", "America/Los_Angeles");
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  const createdAt = new Date(`${day}T12:00Z`);
  const issues = [{ createdAt, priority: "high", status: "todo" }];
  const runs = [{ createdAt, status: "succeeded" } as HeartbeatRun];

  for (const [chart, value] of [
    [<IssueStatusChart issues={issues} />, "1 issues"],
    [<PriorityChart issues={issues} />, "1 issues"],
    [<RunActivityChart runs={runs} />, "1 run"],
    [<SuccessRateChart runs={runs} />, "100% (1/1)"],
  ] as const) {
    const html = renderToStaticMarkup(chart);
    expect(html).toContain(`title="${day}: ${value}`);
    expect(html.match(/title="/g)).toHaveLength(14);
    expect(html.split(`title="${day}: `)).toHaveLength(2);
  }
});

it.each([
  ["UTC", "2026-01-01T00:00Z", "2025-12-19"],
  ["Asia/Kathmandu", "2024-03-13T23:59Z", "2024-02-29"],
  ["America/Los_Angeles", "2026-11-05T00:30Z", "2026-10-23"],
])("uses 14 consecutive UTC dates in %s", (zone, now, start) => {
  vi.stubEnv("TZ", zone);
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  const expected = Array.from({ length: 14 }, (_, i) =>
    new Date(Date.parse(start) + i * 86_400_000).toISOString().slice(0, 10),
  );
  expect(getLast14Days()).toEqual(expected);
});

it("keeps server-provided days and counts recovered runs as successful", () => {
  const activity = [{
    date: "2026-11-01", succeeded: 1, recovered: 1, failed: 0, other: 0, total: 2, failedByErrorCode: {},
  }];
  const html = renderToStaticMarkup(<SuccessRateChart activity={activity} />);
  expect(html.match(/title="/g)).toHaveLength(1);
  expect(html).toContain('title="2026-11-01: 100% (2/2)"');
});

import type { DashboardRunActivityDay } from "@paperclipai/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { IssueStatusChart, RunActivityChart, SuccessRateChart } from "./ActivityCharts";

const activity: DashboardRunActivityDay[] = [
  { date: "2026-02-10", succeeded: 1, failed: 1, recovered: 1, other: 0, total: 3, failedByErrorCode: { timeout: 1 } },
  { date: "2026-02-11", succeeded: 0, failed: 0, recovered: 0, other: 0, total: 0, failedByErrorCode: {} },
];

it("exposes reported run counts and failures in a disclosure table", () => {
  const html = renderToStaticMarkup(<RunActivityChart activity={activity} />);
  expect(html).toContain("<summary");
  expect(html).toContain('role="region" aria-label="Run Activity (runs) data" tabindex="0"');
  expect(html).toContain('scope="col" class="p-1">Recovered');
  expect(html).toContain(">timeout: 1</td>");
  expect(html).toContain('>2026-02-10</th>');
});

it("counts recovered runs toward success and distinguishes days without runs", () => {
  const html = renderToStaticMarkup(<SuccessRateChart activity={activity} />);
  expect(html).toContain(">67%</td>");
  expect(html).toContain(">No runs</td>");
  expect(renderToStaticMarkup(<SuccessRateChart activity={[]} />)).not.toContain("<table");
});

it("shows task counts for each displayed status", () => {
  const createdAt = new Date();
  const issues = Array.from({ length: 3 }, () => ({ createdAt, status: "blocked" }));
  const html = renderToStaticMarkup(<IssueStatusChart issues={issues} />);
  expect(html).toContain('scope="col" class="p-1">Blocked');
  expect(html).toContain(">3</td>");
});

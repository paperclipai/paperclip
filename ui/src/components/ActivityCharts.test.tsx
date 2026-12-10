// @vitest-environment jsdom
import { createRoot } from "react-dom/client";
import { act } from "react";
import type { ReactNode } from "react";
import { beforeAll, describe, expect, it } from "vitest";
import type { IssueActivityDay } from "@paperclipai/shared";
import { IssueStatusChart, PriorityChart, getLast14Days } from "./ActivityCharts";

beforeAll(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });

async function renderMarkup(node: ReactNode): Promise<string> {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  const html = container.innerHTML;
  root.unmount();
  return html;
}

// RAM-3348: before this fix, both charts took a capped, `updated`-sorted
// issue page (20 rows on the dashboard, 200 on an agent's page) and
// re-bucketed it by `createdAt`. A day with more created issues than that
// cap rendered an undercount while still labelled "Last 14 days". The
// `activity` prop is a dedicated, `createdAt`-bounded SQL aggregate, so a
// day's true count survives no matter how large it is — these tests fail if
// a chart is ever fed a page-shaped, capped read again.
describe("IssueStatusChart / PriorityChart with the activity aggregate (RAM-3348)", () => {
  it("renders a day's full count straight through, including totals far past any list page cap", async () => {
    const today = getLast14Days().at(-1)!;
    const activity: IssueActivityDay[] = [
      { date: today, status: "todo", priority: "high", count: 120 },
    ];
    const html = await renderMarkup(<IssueStatusChart activity={activity} />);
    expect(html).toContain(`${today}: 120 issues`);
  });

  it("sums multiple status/priority rows for the same day instead of overwriting", async () => {
    const today = getLast14Days().at(-1)!;
    const activity: IssueActivityDay[] = [
      { date: today, status: "todo", priority: "high", count: 50 },
      { date: today, status: "done", priority: "low", count: 70 },
    ];
    const statusHtml = await renderMarkup(<IssueStatusChart activity={activity} />);
    expect(statusHtml).toContain(`${today}: 120 issues`);
    const priorityHtml = await renderMarkup(<PriorityChart activity={activity} />);
    expect(priorityHtml).toContain(`${today}: 120 issues`);
  });

  it("ignores activity rows outside the rendered 14-day window", async () => {
    const activity: IssueActivityDay[] = [
      { date: "2000-01-01", status: "todo", priority: "high", count: 999 },
    ];
    const html = await renderMarkup(<IssueStatusChart activity={activity} />);
    expect(html).not.toContain("999");
  });

  it("still accepts a plain issues array (Storybook, pre-aggregate callers)", async () => {
    const today = getLast14Days().at(-1)!;
    const issues = [{ status: "todo", createdAt: new Date(`${today}T12:00:00.000Z`) }];
    const html = await renderMarkup(<IssueStatusChart issues={issues} />);
    expect(html).toContain(`${today}: 1 issues`);
  });
});

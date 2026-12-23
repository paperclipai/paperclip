// @vitest-environment jsdom

import type { DashboardRunActivityDay, HeartbeatRun } from "@paperclipai/shared";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { countCreatedSince, successRate } from "@/lib/activity-summary";
import { getLast14Days, RunActivityChart, SuccessRateChart } from "./ActivityCharts";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

function render(chart: ReactElement) {
  return renderToStaticMarkup(<TooltipProvider>{chart}</TooltipProvider>);
}

const today = getLast14Days()[13]!;

function day(counts: Partial<DashboardRunActivityDay>): DashboardRunActivityDay {
  return { date: today, succeeded: 0, failed: 0, recovered: 0, other: 0, total: 0, failedByErrorCode: {}, ...counts };
}

describe("SuccessRateChart", () => {
  it("leaves pending runs out of the rate", () => {
    const html = render(
      <SuccessRateChart activity={[day({ succeeded: 1, other: 1, pending: 1, total: 2 })]} />,
    );
    expect(html).toContain(`${today}: 1 of 1 finished runs succeeded`);
  });

  it("draws no bar for a day with only pending runs", () => {
    const html = render(<SuccessRateChart activity={[day({ other: 1, pending: 1, total: 1 })]} />);
    expect(html).toContain(`${today}: No finished runs`);
    expect(html).not.toContain(">0%</span>");
  });

  it("still counts cancelled runs against the rate", () => {
    const html = render(<SuccessRateChart activity={[day({ succeeded: 1, other: 1, total: 2 })]} />);
    expect(html).toContain(`${today}: 1 of 2 finished runs succeeded`);
  });

  it("derives pending runs from a flat run list", () => {
    const createdAt = new Date(`${today}T12:00:00.000Z`);
    const runs = [
      { status: "succeeded", createdAt },
      { status: "running", createdAt },
    ] as unknown as HeartbeatRun[];
    expect(render(<SuccessRateChart runs={runs} />)).toContain(`${today}: 1 of 1 finished runs succeeded`);
  });
});

describe("RunActivityChart", () => {
  it("shows the run count and links the day to its runs", () => {
    const html = render(
      <RunActivityChart
        activity={[day({ succeeded: 3, total: 3 })]}
        dayHref={(date) => `/activity/runs?runDay=${date}`}
      />,
    );
    expect(html).toContain(`href="/activity/runs?runDay=${today}"`);
    expect(html).toContain(`aria-label="${today}: 3 runs"`);
    expect(html).toContain(">3</span>");
  });
});

describe("successRate", () => {
  it("returns null when nothing has finished", () => {
    expect(successRate([day({ other: 2, pending: 2, total: 2 })])).toBeNull();
  });
});

describe("countCreatedSince", () => {
  it("counts items from the first charted day on", () => {
    const items = [{ createdAt: "2026-03-01T23:00:00.000Z" }, { createdAt: "2026-03-02T01:00:00.000Z" }];
    expect(countCreatedSince(items, "2026-03-02")).toBe(1);
  });

  it("reads each of thousands of tasks only once", () => {
    const size = 5000;
    let reads = 0;
    const items = Array.from({ length: size }, (_, index) => ({
      get createdAt() {
        reads += 1;
        if (reads > size) throw new Error("countCreatedSince read more than once per task");
        return index % 2 === 0 ? "2026-03-01T12:00:00.000Z" : "2026-03-02T12:00:00.000Z";
      },
    }));
    expect(countCreatedSince(items, "2026-03-02")).toBe(size / 2);
    expect(reads).toBe(size);
  });
});

// @vitest-environment jsdom

import type { DashboardRunActivityDay, HeartbeatRun } from "@paperclipai/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { getLast14Days, SuccessRateChart } from "./ActivityCharts";

const today = getLast14Days()[13]!;

function day(counts: Partial<DashboardRunActivityDay>): DashboardRunActivityDay {
  return { date: today, succeeded: 0, failed: 0, recovered: 0, other: 0, total: 0, failedByErrorCode: {}, ...counts };
}

describe("SuccessRateChart", () => {
  it("leaves pending runs out of the rate", () => {
    const html = renderToStaticMarkup(
      <SuccessRateChart activity={[day({ succeeded: 1, other: 1, pending: 1, total: 2 })]} />,
    );
    expect(html).toContain(`${today}: 100% (1/1)`);
  });

  it("draws no bar for a day with only pending runs", () => {
    const html = renderToStaticMarkup(<SuccessRateChart activity={[day({ other: 1, pending: 1, total: 1 })]} />);
    expect(html).toContain(`${today}: no finished runs`);
    expect(html).not.toContain("height:0%");
  });

  it("still counts cancelled runs against the rate", () => {
    const html = renderToStaticMarkup(<SuccessRateChart activity={[day({ succeeded: 1, other: 1, total: 2 })]} />);
    expect(html).toContain(`${today}: 50% (1/2)`);
  });

  it("derives pending runs from a flat run list", () => {
    const createdAt = new Date(`${today}T12:00:00.000Z`);
    const runs = [
      { status: "succeeded", createdAt },
      { status: "running", createdAt },
    ] as unknown as HeartbeatRun[];
    expect(renderToStaticMarkup(<SuccessRateChart runs={runs} />)).toContain(`${today}: 100% (1/1)`);
  });
});

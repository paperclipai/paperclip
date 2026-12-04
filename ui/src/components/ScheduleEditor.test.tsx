import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScheduleEditor } from "./ScheduleEditor";

describe("ScheduleEditor custom cron preview", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["America/New_York", "2026-12-04T14:00:00.000Z"],
    ["UTC", "2026-12-11T09:00:00.000Z"],
  ])("renders the next fire in %s", (timeZone, expected) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    const html = renderToStaticMarkup(
      <ScheduleEditor value="0 9 15 * 5" timeZone={timeZone} onChange={vi.fn()} />,
    );
    const wallTime = new Date(expected).toLocaleString(undefined, { timeZone });
    expect(html).toContain(wallTime);
    expect(html).toContain(expected);
  });
});

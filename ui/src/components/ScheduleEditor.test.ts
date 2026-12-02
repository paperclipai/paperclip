import { describe, expect, it } from "vitest";
import { describeSchedule, matchSchedulePhrase } from "./ScheduleEditor";

describe("plain-language schedules", () => {
  it("preserves the named weekdays and minute", () => {
    expect(matchSchedulePhrase("weekdays at 6pm")).toEqual(["0 18 * * 1-5"]);
    const friday = matchSchedulePhrase("Every Friday at 11:07");
    expect(friday).toEqual(["7 11 * * 5"]);
    expect(describeSchedule(friday[0])).toBe("Every Friday at 11:07 AM");
  });

  it("offers both interpretations of a bare hour and rejects invalid times", () => {
    expect(matchSchedulePhrase("daily at 6")).toEqual(["0 6 * * *", "0 18 * * *"]);
    expect(matchSchedulePhrase("weekdays at 13pm")).toEqual([]);
    expect(matchSchedulePhrase("daily at 7:60")).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import {
  formatRoutineTemplateCadence,
  routineTemplateScheduleToCron,
  validateRoutineTemplateSchedule,
} from "./schedule.js";
import type { RoutineTemplateSchedule } from "./types.js";

describe("routineTemplateScheduleToCron", () => {
  it("converts all supported schedule frequencies to standard 5-field cron expressions", () => {
    const cases: Array<[RoutineTemplateSchedule, string]> = [
      [{ frequency: "hourly" }, "0 * * * *"],
      [{ frequency: "hourly", minute: 15 }, "15 * * * *"],
      [{ frequency: "hourly", intervalHours: 6, minute: 0 }, "0 */6 * * *"],
      [{ frequency: "hourly", intervalHours: 24, minute: 5 }, "5 0 * * *"],
      [{ frequency: "daily", hour: 6, minute: 30 }, "30 6 * * *"],
      [{ frequency: "weekdays", hour: 7, minute: 30 }, "30 7 * * 1-5"],
      [{ frequency: "weekdays", hour: 9, minute: 0 }, "0 9 * * 1-5"],
      [{ frequency: "weekly", dayOfWeek: "monday", hour: 9, minute: 0 }, "0 9 * * 1"],
      [{ frequency: "weekly", dayOfWeek: "sunday", hour: 18, minute: 45 }, "45 18 * * 0"],
      [{ frequency: "weekly", dayOfWeek: "saturday", hour: 0, minute: 0 }, "0 0 * * 6"],
      [{ frequency: "monthly", dayOfMonth: 1, hour: 9, minute: 0 }, "0 9 1 * *"],
      [{ frequency: "monthly", dayOfMonth: 28, hour: 14, minute: 30 }, "30 14 28 * *"],
    ];

    for (const [schedule, expectedCron] of cases) {
      expect(routineTemplateScheduleToCron(schedule)).toBe(expectedCron);
    }
  });

  it("throws on invalid schedule definitions", () => {
    expect(() => routineTemplateScheduleToCron({ frequency: "daily" })).toThrow();
    expect(() => routineTemplateScheduleToCron({ frequency: "daily", hour: 24 })).toThrow();
    expect(() => routineTemplateScheduleToCron({ frequency: "hourly", minute: 60 })).toThrow();
    expect(() => routineTemplateScheduleToCron({ frequency: "hourly", intervalHours: 0 })).toThrow();
    expect(() => routineTemplateScheduleToCron({ frequency: "hourly", intervalHours: 5 })).toThrow();
    expect(() => routineTemplateScheduleToCron({ frequency: "hourly", intervalHours: 7 })).toThrow();
    expect(() => routineTemplateScheduleToCron({ frequency: "weekly", hour: 9 })).toThrow();
    expect(() =>
      routineTemplateScheduleToCron({ frequency: "monthly", hour: 9, dayOfMonth: 29 }),
    ).toThrow();
  });
});

describe("formatRoutineTemplateCadence", () => {
  it("formats plain-language cadence labels cleanly", () => {
    const cases: Array<[RoutineTemplateSchedule, string]> = [
      [{ frequency: "hourly", minute: 0 }, "Every hour"],
      [{ frequency: "hourly", minute: 15 }, "Every hour at :15"],
      [{ frequency: "hourly", intervalHours: 6, minute: 0 }, "Every 6 hours"],
      [{ frequency: "hourly", intervalHours: 6, minute: 30 }, "Every 6 hours at :30"],
      [{ frequency: "weekdays", hour: 7, minute: 30 }, "Weekdays at 7:30 AM"],
      [{ frequency: "weekdays", hour: 9, minute: 0 }, "Weekdays at 9:00 AM"],
      [{ frequency: "daily", hour: 6, minute: 30 }, "Daily at 6:30 AM"],
      [{ frequency: "daily", hour: 0, minute: 0 }, "Daily at 12:00 AM"],
      [{ frequency: "daily", hour: 12, minute: 0 }, "Daily at 12:00 PM"],
      [{ frequency: "daily", hour: 17, minute: 5 }, "Daily at 5:05 PM"],
      [{ frequency: "weekly", dayOfWeek: "monday", hour: 9, minute: 0 }, "Mondays at 9:00 AM"],
      [{ frequency: "weekly", dayOfWeek: "friday", hour: 16, minute: 0 }, "Fridays at 4:00 PM"],
      [{ frequency: "monthly", dayOfMonth: 1, hour: 9, minute: 0 }, "Monthly on the 1st at 9:00 AM"],
      [{ frequency: "monthly", dayOfMonth: 2, hour: 9, minute: 0 }, "Monthly on the 2nd at 9:00 AM"],
      [{ frequency: "monthly", dayOfMonth: 3, hour: 9, minute: 0 }, "Monthly on the 3rd at 9:00 AM"],
      [{ frequency: "monthly", dayOfMonth: 11, hour: 9, minute: 0 }, "Monthly on the 11th at 9:00 AM"],
      [{ frequency: "monthly", dayOfMonth: 22, hour: 9, minute: 0 }, "Monthly on the 22nd at 9:00 AM"],
    ];

    for (const [schedule, expectedLabel] of cases) {
      expect(formatRoutineTemplateCadence(schedule)).toBe(expectedLabel);
    }
  });

  it("reports validation errors without throwing via validateRoutineTemplateSchedule", () => {
    expect(validateRoutineTemplateSchedule({ frequency: "weekly", hour: 9 })).toHaveLength(1);
    expect(
      validateRoutineTemplateSchedule({ frequency: "monthly", hour: 25, dayOfMonth: 31 }),
    ).toHaveLength(2);
  });
});

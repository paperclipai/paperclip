import {
  ROUTINE_TEMPLATE_DAYS_OF_WEEK,
  ROUTINE_TEMPLATE_FREQUENCIES,
  type RoutineTemplateDayOfWeek,
  type RoutineTemplateSchedule,
} from "./types.js";

const DAY_OF_WEEK_TO_CRON: Record<RoutineTemplateDayOfWeek, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const DAY_OF_WEEK_PLURAL: Record<RoutineTemplateDayOfWeek, string> = {
  sunday: "Sundays",
  monday: "Mondays",
  tuesday: "Tuesdays",
  wednesday: "Wednesdays",
  thursday: "Thursdays",
  friday: "Fridays",
  saturday: "Saturdays",
};

const FREQUENCY_SET = new Set<string>(ROUTINE_TEMPLATE_FREQUENCIES);
const DAY_OF_WEEK_SET = new Set<string>(ROUTINE_TEMPLATE_DAYS_OF_WEEK);
export const VALID_HOURLY_INTERVALS = [1, 2, 3, 4, 6, 8, 12, 24] as const;
const VALID_HOURLY_INTERVAL_SET = new Set<number>(VALID_HOURLY_INTERVALS);

export function validateRoutineTemplateSchedule(schedule: RoutineTemplateSchedule): string[] {
  const errors: string[] = [];

  if (!FREQUENCY_SET.has(schedule.frequency)) {
    errors.push(`Invalid schedule frequency "${String(schedule.frequency)}".`);
    return errors;
  }

  const minute = schedule.minute ?? 0;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    errors.push(`Schedule minute must be an integer between 0 and 59 (got ${String(schedule.minute)}).`);
  }

  if (schedule.frequency === "hourly") {
    const interval = schedule.intervalHours ?? 1;
    if (!Number.isInteger(interval) || !VALID_HOURLY_INTERVAL_SET.has(interval)) {
      errors.push(
        `Hourly schedule intervalHours must evenly divide 24 (${VALID_HOURLY_INTERVALS.join(", ")}) so intervals do not shrink at midnight (got ${String(schedule.intervalHours)}).`,
      );
    }
    if (schedule.hour !== undefined && (!Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23)) {
      errors.push(`Schedule hour must be an integer between 0 and 23 (got ${String(schedule.hour)}).`);
    }
    return errors;
  }

  if (schedule.hour === undefined || !Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23) {
    errors.push(
      `Schedule with frequency "${schedule.frequency}" requires an integer hour between 0 and 23 (got ${String(schedule.hour)}).`,
    );
  }

  if (schedule.frequency === "weekly") {
    if (!schedule.dayOfWeek || !DAY_OF_WEEK_SET.has(schedule.dayOfWeek)) {
      errors.push(
        `Weekly schedule requires dayOfWeek in ${ROUTINE_TEMPLATE_DAYS_OF_WEEK.join(", ")} (got ${String(schedule.dayOfWeek)}).`,
      );
    }
  }

  if (schedule.frequency === "monthly") {
    if (
      schedule.dayOfMonth === undefined
      || !Number.isInteger(schedule.dayOfMonth)
      || schedule.dayOfMonth < 1
      || schedule.dayOfMonth > 28
    ) {
      errors.push(
        `Monthly schedule requires an integer dayOfMonth between 1 and 28 (got ${String(schedule.dayOfMonth)}).`,
      );
    }
  }

  return errors;
}

export function routineTemplateScheduleToCron(schedule: RoutineTemplateSchedule): string {
  const errors = validateRoutineTemplateSchedule(schedule);
  if (errors.length > 0) {
    throw new Error(errors.join(" "));
  }

  const minute = schedule.minute ?? 0;

  switch (schedule.frequency) {
    case "hourly": {
      const interval = schedule.intervalHours ?? 1;
      if (interval === 1) {
        return `${minute} * * * *`;
      }
      if (interval === 24) {
        const hour = schedule.hour ?? 0;
        return `${minute} ${hour} * * *`;
      }
      return `${minute} */${interval} * * *`;
    }
    case "daily":
      return `${minute} ${schedule.hour!} * * *`;
    case "weekdays":
      return `${minute} ${schedule.hour!} * * 1-5`;
    case "weekly":
      return `${minute} ${schedule.hour!} * * ${DAY_OF_WEEK_TO_CRON[schedule.dayOfWeek!]}`;
    case "monthly":
      return `${minute} ${schedule.hour!} ${schedule.dayOfMonth!} * *`;
  }
}

export function formatRoutineTemplateCadence(schedule: RoutineTemplateSchedule): string {
  const errors = validateRoutineTemplateSchedule(schedule);
  if (errors.length > 0) {
    throw new Error(errors.join(" "));
  }

  const minute = schedule.minute ?? 0;

  switch (schedule.frequency) {
    case "hourly": {
      const interval = schedule.intervalHours ?? 1;
      const base = interval === 1 ? "Every hour" : `Every ${interval} hours`;
      if (minute === 0) return base;
      return `${base} at :${String(minute).padStart(2, "0")}`;
    }
    case "daily":
      return `Daily at ${formatClockTime(schedule.hour!, minute)}`;
    case "weekdays":
      return `Weekdays at ${formatClockTime(schedule.hour!, minute)}`;
    case "weekly":
      return `${DAY_OF_WEEK_PLURAL[schedule.dayOfWeek!]} at ${formatClockTime(schedule.hour!, minute)}`;
    case "monthly":
      return `Monthly on the ${formatOrdinal(schedule.dayOfMonth!)} at ${formatClockTime(schedule.hour!, minute)}`;
  }
}

function formatClockTime(hour: number, minute: number): string {
  const period = hour >= 12 ? "PM" : "AM";
  const displayHour = hour % 12 === 0 ? 12 : hour % 12;
  const displayMinute = String(minute).padStart(2, "0");
  return `${displayHour}:${displayMinute} ${period}`;
}

function formatOrdinal(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  switch (day % 10) {
    case 1:
      return `${day}st`;
    case 2:
      return `${day}nd`;
    case 3:
      return `${day}rd`;
    default:
      return `${day}th`;
  }
}

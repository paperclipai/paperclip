import { nextCronTick, parseCron, validateCron, type ParsedCron } from "./cron.js";

export const MIN_PLUGIN_JOB_OVERRIDE_INTERVAL_MS = 5 * 60_000;

const MINUTES_PER_DAY = 24 * 60;

function canRunOnConsecutiveDays(cron: ParsedCron): boolean {
  const weekdays = new Set(cron.daysOfWeek);
  const days = new Set(cron.daysOfMonth);
  const consecutiveWeekdays = [...weekdays].some((day) => weekdays.has((day + 1) % 7));
  const consecutiveDays = [...days].some((day) => days.has(day + 1))
    || (days.has(1) && [28, 29, 30, 31].some((day) => days.has(day)));
  return consecutiveWeekdays && consecutiveDays;
}

function shortestDailyGapMinutes(cron: ParsedCron): number {
  const times = cron.hours.flatMap((hour) => cron.minutes.map((minute) => hour * 60 + minute)).sort((a, b) => a - b);
  if (times.length === 0) return Number.POSITIVE_INFINITY;
  let shortest = canRunOnConsecutiveDays(cron)
    ? times[0]! + MINUTES_PER_DAY - times[times.length - 1]!
    : Number.POSITIVE_INFINITY;
  for (let index = 1; index < times.length; index += 1) {
    shortest = Math.min(shortest, times[index]! - times[index - 1]!);
  }
  return shortest;
}

export function validatePluginJobScheduleOverride(
  expression: string,
  now: Date = new Date(),
): string | null {
  const trimmed = expression.trim();
  if (!trimmed) return "Schedule must be a non-empty cron expression";
  const invalid = validateCron(trimmed);
  if (invalid) return `Invalid cron expression: ${invalid}`;
  const cron = parseCron(trimmed);
  if (!nextCronTick(cron, now)) return "Schedule never fires";
  if (shortestDailyGapMinutes(cron) * 60_000 < MIN_PLUGIN_JOB_OVERRIDE_INTERVAL_MS) {
    return `Schedule must not fire more often than every ${MIN_PLUGIN_JOB_OVERRIDE_INTERVAL_MS / 60_000} minutes`;
  }
  return null;
}

export function nextPluginJobRunAt(schedule: string, now: Date): Date | null {
  return schedule && !validateCron(schedule) ? nextCronTick(parseCron(schedule), now) : null;
}

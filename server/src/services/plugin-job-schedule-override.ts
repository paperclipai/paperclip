import { nextCronTick, parseCron, validateCron } from "./cron.js";

export const MIN_PLUGIN_JOB_OVERRIDE_INTERVAL_MS = 5 * 60_000;

const SAMPLED_TICKS = 64;

export function validatePluginJobScheduleOverride(
  expression: string,
  now: Date = new Date(),
): string | null {
  const trimmed = expression.trim();
  if (!trimmed) return "Schedule must be a non-empty cron expression";
  const invalid = validateCron(trimmed);
  if (invalid) return `Invalid cron expression: ${invalid}`;
  const cron = parseCron(trimmed);
  let previous = nextCronTick(cron, now);
  if (!previous) return "Schedule never fires";
  for (let index = 1; index < SAMPLED_TICKS; index += 1) {
    const next = nextCronTick(cron, previous);
    if (!next) break;
    if (next.getTime() - previous.getTime() < MIN_PLUGIN_JOB_OVERRIDE_INTERVAL_MS) {
      return `Schedule must not fire more often than every ${MIN_PLUGIN_JOB_OVERRIDE_INTERVAL_MS / 60_000} minutes`;
    }
    previous = next;
  }
  return null;
}

export function nextPluginJobRunAt(schedule: string, now: Date): Date | null {
  return schedule && !validateCron(schedule) ? nextCronTick(parseCron(schedule), now) : null;
}

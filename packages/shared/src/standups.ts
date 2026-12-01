import { z } from "zod";

/** Origin kind of the daily routine that asks an agent for its standup. Its origin id is the agent id. */
export const STANDUP_ROUTINE_ORIGIN_KIND = "standup";
export const STANDUP_HEALTH_VALUES = ["on_track", "at_risk", "blocked"] as const;
export type StandupHealth = (typeof STANDUP_HEALTH_VALUES)[number];
/** Agents in these states are not asked for a standup. */
export const STANDUP_SKIPPED_AGENT_STATUSES = ["terminated", "pending_approval"] as const;
export const STANDUP_DEFAULT_CRON = "0 9 * * *";

const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export const postStandupSchema = z.object({
  /** Only people may post for an agent; an agent always posts its own update. */
  agentId: z.string().uuid().optional(),
  /** Defaults to today (UTC), the same day a routine's {{date}} gives. */
  date: dateString.optional(),
  done: z.string().trim().min(1).max(4000),
  next: z.string().trim().max(4000).nullish(),
  blockers: z.string().trim().max(4000).nullish(),
  health: z.enum(STANDUP_HEALTH_VALUES).optional(),
  issueId: z.string().uuid().nullish(),
});
export type PostStandup = z.infer<typeof postStandupSchema>;

export const listStandupsQuerySchema = z.object({
  from: dateString.optional(),
  to: dateString.optional(),
  agentId: z.string().uuid().optional(),
});
export type ListStandupsQuery = z.infer<typeof listStandupsQuerySchema>;

export const scheduleStandupsSchema = z.object({
  cronExpression: z.string().trim().min(1).max(100).default(STANDUP_DEFAULT_CRON),
  timezone: z.string().trim().min(1).max(100).default("UTC"),
});
export type ScheduleStandups = z.infer<typeof scheduleStandupsSchema>;

export interface StandupUpdate {
  id: string;
  companyId: string;
  agentId: string;
  standupDate: string;
  done: string;
  next: string | null;
  blockers: string | null;
  health: StandupHealth;
  runId: string | null;
  issueId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StandupScheduleStatus {
  /** Agents that have a live daily standup routine. */
  scheduledAgentIds: string[];
  cronExpression: string | null;
  timezone: string | null;
}

export interface StandupScheduleResult extends StandupScheduleStatus {
  created: string[];
  skipped: Array<{ agentId: string; reason: string }>;
}

/** The task an agent gets each day. Kept short: the agent reads it on every run. */
export function buildStandupRoutineDescription(agentName: string): string {
  return [
    `Daily standup for ${agentName}. Post one short update on the Standup page, then mark this task done.`,
    "",
    "1. Look back over the last day: your finished and in-progress tasks, comments and runs.",
    "2. Post it with one API call:",
    "",
    "```",
    "curl -sS -X POST \"$PAPERCLIP_API_URL/api/companies/$PAPERCLIP_COMPANY_ID/standups\" \\",
    "  -H \"Authorization: Bearer $PAPERCLIP_API_KEY\" -H \"X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID\" \\",
    "  -H 'Content-Type: application/json' \\",
    "  -d '{\"date\":\"{{date}}\",\"done\":\"...\",\"next\":\"...\",\"blockers\":null,\"health\":\"on_track\"}'",
    "```",
    "",
    "- done: what you got done since your last standup, as 1 to 4 short bullet lines.",
    "- next: what you'll work on next.",
    "- blockers: what's stopping you and who or what you need, or null if nothing is.",
    "- health: on_track, at_risk (slipping or unsure) or blocked (can't move without help).",
    "- Name tasks by their identifier, like VET-123, so readers can find them.",
    "",
    "3. Mark this task done. Don't start other work from it.",
  ].join("\n");
}

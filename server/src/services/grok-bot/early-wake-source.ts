import type { grokBotDispatches } from "@paperclipai/db";

/** Source event of a wake reserved when its chat run starts. The run ID follows. */
export const GROK_EARLY_WAKE_PREFIX = "early-chat-run:";

/**
 * The run behind an early wake that no offer has filled. Such a wake names no
 * work and carries no authority. Once an offer fills it, it is a normal wake.
 */
export function unfilledEarlyWakeRunId(row: Pick<typeof grokBotDispatches.$inferSelect, "kind" | "assignmentId" | "sourceEventId">) {
  if (row.kind !== "mailbox_updated" || row.assignmentId || !row.sourceEventId.startsWith(GROK_EARLY_WAKE_PREFIX)) return null;
  return row.sourceEventId.slice(GROK_EARLY_WAKE_PREFIX.length);
}

/** The same rule for raw idle-proof SQL over a `grok_bot_dispatches` alias. */
export function unfilledEarlyWakeSql(alias: string) {
  const matches = `(${alias}.kind = 'mailbox_updated' AND ${alias}.assignment_id IS NULL AND ${alias}.source_event_id LIKE '${GROK_EARLY_WAKE_PREFIX}%')`;
  return { matches, runId: `CASE WHEN ${matches} THEN substr(${alias}.source_event_id, ${GROK_EARLY_WAKE_PREFIX.length + 1})::uuid END` };
}

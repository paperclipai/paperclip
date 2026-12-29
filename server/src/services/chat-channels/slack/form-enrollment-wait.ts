import { and, eq, isNotNull, sql } from "drizzle-orm";
import { type AnyPgColumn } from "drizzle-orm/pg-core";

export const SLACK_FORM_ENROLLMENT_PENDING_REASON =
  "form_publication_enrollment_pending";

export function isDeferredSlackFormEnrollmentPublication(table: {
  state: AnyPgColumn;
  redactedError: AnyPgColumn;
  nextAttemptAt: AnyPgColumn;
  payload: AnyPgColumn;
}) {
  return sql<boolean>`coalesce(${and(
    eq(table.state, "retry"),
    eq(table.redactedError, SLACK_FORM_ENROLLMENT_PENDING_REASON),
    isNotNull(table.nextAttemptAt),
    sql`${table.payload}->>'interactionId' is not null`,
  )}, false)`;
}

import { and, eq, inArray, isNull } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { authorizationService, issueReadSqlCondition, type AuthorizationActor } from "../authorization.js";
import { resolveAccessibleTaskChannelPaths } from "./native-task-channels.js";
import { runExecutionContinuation } from "./native-task-context.js";

export interface NativeTaskContextAccess {
  companyId: string;
  actor: AuthorizationActor;
  channelActor: Parameters<typeof resolveAccessibleTaskChannelPaths>[2];
  requireReadDecision?: boolean;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function reviewOutcomeIssueIds(outcomes: unknown): string[] {
  return (Array.isArray(outcomes) ? outcomes : []).flatMap(outcome => {
    const id = record(record(outcome).result).childTaskId;
    return typeof id === "string" ? [id] : [];
  });
}

export function continuationReviewIssueIds(continuation: unknown): string[] {
  const outcomes = record(continuation).interactionOutcomes;
  return reviewOutcomeIssueIds((Array.isArray(outcomes) ? outcomes : [])
    .filter(outcome => record(outcome).kind === "native_completion_review"));
}

/** Use the same current task boundaries for saved outcomes and cached pages. */
export async function readableNativeTaskContextIssueIds(db: Db, access: NativeTaskContextAccess, issueIds: string[]) {
  const scope = access.actor.keyScope;
  const ids = [...new Set(issueIds)].filter(id => isUuidLike(id) &&
    (scope?.kind !== "skill_test" || id === scope.issueId));
  if (!ids.length) return new Set<string>();
  const rows = await db.select({ id: issues.id, channelId: issues.channelId }).from(issues).where(and(
    eq(issues.companyId, access.companyId), inArray(issues.id, ids), isNull(issues.hiddenAt),
    await issueReadSqlCondition(db, access.actor)));
  const decisions = access.requireReadDecision ? await authorizationService(db).decideReads(access.actor,
    rows.map(row => ({ type: "issue", companyId: access.companyId, issueId: row.id }))) : null;
  const { inaccessibleIds } = await resolveAccessibleTaskChannelPaths(db, access.companyId,
    access.channelActor, rows.map(row => row.channelId));
  return new Set(rows.filter((row, index) => (!decisions || decisions[index]?.allowed) &&
    (!row.channelId || !inaccessibleIds.has(row.channelId))).map(row => row.id));
}

/** Saved evidence never bypasses a child's current privacy or channel access. */
export async function authorizedRunExecutionContinuation(db: Db, access: NativeTaskContextAccess,
  contextSnapshot: unknown, issueId: string) {
  const saved = runExecutionContinuation(contextSnapshot, issueId);
  const continuation = saved.executionContinuation;
  if (!continuation || !Array.isArray(continuation.interactionOutcomes)) return saved;
  const permitted = await readableNativeTaskContextIssueIds(db, access, continuationReviewIssueIds(continuation));
  return { executionContinuation: { ...continuation,
    interactionOutcomes: continuation.interactionOutcomes.filter(outcome => {
      if (record(outcome).kind !== "native_completion_review") return true;
      const id = record(record(outcome).result).childTaskId;
      return typeof id === "string" && permitted.has(id);
    }),
  } };
}

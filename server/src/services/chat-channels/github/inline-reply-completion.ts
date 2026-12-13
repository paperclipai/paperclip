import { and, eq, sql } from "drizzle-orm";
import { chatActions, type Db, type heartbeatRuns } from "@paperclipai/db";
import { HttpError } from "../../../errors.js";
import { githubResponseActionKey } from "./response-target.js";
import { githubPublicationMayHaveWritten } from "./retry.js";
import { resolveGitHubToolScope } from "./tool-scope.js";

async function githubThreadReplyState(db: Db, source: Awaited<ReturnType<typeof resolveGitHubToolScope>>) {
  const binding = and(
    eq(chatActions.companyId, source.endpoint.companyId),
    eq(chatActions.endpointId, source.endpoint.id),
    eq(chatActions.conversationId, source.conversation.id),
    eq(chatActions.deliveryId, source.delivery.id),
  );
  // The request ledger has a unique provider action key per endpoint. It
  // records a verified reply even if a later step of the assessment failed.
  const [reply] = await db.select({ result: chatActions.result }).from(chatActions).where(and(
    binding,
    eq(chatActions.providerActionId, githubResponseActionKey(source.delivery.id)),
    eq(chatActions.kind, "github_response_comment"),
    eq(chatActions.status, "processed"),
  ));
  if (reply?.result?.replyRunId === source.run.id && reply.result.final === true && reply.result.id && reply.result.url) {
    return "confirmed";
  }

  const actions = await db.select({
    status: chatActions.status,
    operation: sql<string>`${chatActions.payload}->>'operation'`,
    result: chatActions.result,
  }).from(chatActions).where(and(
    binding,
    eq(chatActions.kind, "github_review_publication"),
    sql`${chatActions.payload}->'session'->>'companyId' = ${source.endpoint.companyId}`,
    sql`${chatActions.payload}->'session'->>'agentId' = ${source.agent.id}`,
    sql`${chatActions.payload}->'session'->>'issueId' = ${source.issue.id}`,
    sql`${chatActions.payload}->'session'->>'runId' = ${source.run.id}`,
    sql`${chatActions.payload}->>'operation' in ('comment', 'assessment')`,
  ));
  let unsettled = false;
  for (const action of actions) {
    if (action.status === "processed") {
      // Older actions can attest to the exact comment or summary directly.
      if (action.operation === "assessment" && action.result?.summaryUrl) return "confirmed";
      if (action.operation === "comment") {
        if (action.result?.id && action.result.url) return "confirmed";
        unsettled = true;
      }
    } else if (githubPublicationMayHaveWritten(action)) {
      unsettled = true;
    }
  }
  return unsettled ? "unsettled" : "none";
}

export async function assertGitHubInlineReplyComplete(db: Db, run: typeof heartbeatRuns.$inferSelect, issueId: string) {
  if (run.status !== "running") return;
  const source = await resolveGitHubToolScope(db, { companyId: run.companyId, agentId: run.agentId, runId: run.id, issueId })
    .catch((error: unknown) => {
      // A run without current GitHub authority has no GitHub reply obligation.
      if (error instanceof HttpError && (error.status === 403 || error.status === 409)) return null;
      throw error;
    });
  if (!source?.replyId || source.isIssue || source.delivery.normalizedEvent.githubAutomatic ||
      source.delivery.normalizedEvent.githubIssue) return;

  const reply = await githubThreadReplyState(db, source);
  if (reply === "unsettled") {
    throw new Error("The reply to this inline GitHub thread has no confirmed publication receipt yet. Reconcile the existing publication with its original idempotency key before reporting done.");
  }
  if (reply === "none") {
    throw new Error("Publish a reply in the original inline GitHub thread with the assigned GitHub comment tool before reporting done. You can reply after the pull request closes or merges. For ordinary discussion, skip a fresh assessment. If publication is blocked, report the actual blocker.");
  }
}

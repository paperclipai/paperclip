import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  agents,
  budgetPolicies,
  heartbeatRunEvents,
  heartbeatRuns,
  issueThreadInteractions,
  issueWorkProducts,
  type Db,
} from "@paperclipai/db";
import type { ReviewAttentionFixture } from "./review-attention-fixture.js";

const EXHAUSTED = "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued";
const QUESTIONS = {
  version: 1,
  questions: [{ id: "q1", prompt: "Which option?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }],
};

/**
 * Sources that a real company has and the review fixture leaves out: budget
 * policies, pull requests, plans and questions that seed the decision queues,
 * open decisions and failed runs. They make one summary request read what the
 * request of a real company reads.
 */
export async function seedAttentionSummaryVolume(db: Db, fixture: ReviewAttentionFixture, options: {
  budgetPolicies?: number; pullRequests?: number; questions?: number; plans?: number; failedRuns?: number;
} = {}) {
  const { companyId, agentIds } = fixture;
  const count = (value: number | undefined, fallback: number) => value ?? fallback;
  const working = await db.select({ id: agents.id }).from(agents)
    .where(and(eq(agents.companyId, companyId), inArray(agents.status, ["idle", "running"])))
    .then((rows) => new Set(rows.map((row) => row.id)));
  const workingAgentIds = agentIds.filter((id) => working.has(id));
  const pick = <Value>(values: Value[], index: number) => values[index % values.length]!;
  const taskIds = fixture.taskIds;
  const chunked = async <Row>(rows: Row[], write: (chunk: Row[]) => Promise<unknown>) => {
    for (let start = 0; start < rows.length; start += 500) await write(rows.slice(start, start + 500));
  };

  const policyCount = count(options.budgetPolicies, Math.min(agentIds.length, 20));
  await chunked(Array.from({ length: policyCount }, (_unused, index) => index === 0
    ? { companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 100_000 }
    : { companyId, scopeType: "agent", scopeId: agentIds[index % agentIds.length]!, metric: "billed_cents",
      windowKind: index < agentIds.length ? "calendar_month_utc" : "lifetime", amount: 10_000 }),
  (chunk) => db.insert(budgetPolicies).values(chunk).onConflictDoNothing());

  await chunked(Array.from({ length: count(options.pullRequests, Math.floor(fixture.reviewIds.length / 4)) }, (_unused, index) => ({
    companyId, issueId: fixture.reviewIds[index * 4]!, type: "pull_request", provider: "github", title: "Pull request", status: "open",
  })), (chunk) => db.insert(issueWorkProducts).values(chunk));

  const questions = count(options.questions, 20), plans = count(options.plans, 20);
  await chunked(Array.from({ length: questions + plans }, (_unused, index) => ({
    companyId, issueId: pick(taskIds, index * 17 + 3), status: "pending", continuationPolicy: "wake_assignee",
    kind: index < questions ? "ask_user_questions" : "request_confirmation",
    payload: (index < questions
      ? QUESTIONS
      : { version: 1, prompt: "Accept the plan?", target: { type: "issue_document", key: "plan", revisionId: randomUUID() } }) as never,
  })), (chunk) => db.insert(issueThreadInteractions).values(chunk));

  const failed = Array.from({ length: count(options.failedRuns, 20) }, (_unused, index) => ({
    id: randomUUID(), companyId, agentId: pick(workingAgentIds, index), status: "failed",
    contextSnapshot: { issueId: pick(taskIds, index * 29 + 11) },
  }));
  await chunked(failed, (chunk) => db.insert(heartbeatRuns).values(chunk));
  await chunked(failed, (chunk) => db.insert(heartbeatRunEvents).values(chunk.map((failedRun) => ({
    companyId, runId: failedRun.id, agentId: failedRun.agentId, seq: 1, eventType: "lifecycle", message: EXHAUSTED,
  }))));
  return { budgetPolicies: policyCount, questions, plans, failedRuns: failed.length };
}

import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { agents, heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations } from "@paperclipai/db";
import { executionProjectionsForRuns, projectExecution } from "../services/execution-projection.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("execution projection finalization reads", () => {
  const ctx = useEmbeddedPostgres("execution-projection-finalizations-");

  it("reads only projected coordinator columns and run-matched recovery actions with identical projections", async () => {
    const { companyId } = await seedCompanyWithBoardAccess(ctx.db, "Finalization reads");
    const [agent] = await ctx.db.insert(agents).values({ companyId, name: "Projection agent", adapterType: "process", status: "active" }).returning();
    const issueRows = await ctx.db.insert(issues).values(Array.from({ length: 3 }, (_, index) => ({
      companyId, title: `Projected task ${index}`, status: "blocked",
    }))).returning({ id: issues.id });
    const now = new Date("2026-12-01T12:00:00.000Z");
    const runIds = issueRows.map(() => randomUUID());
    await ctx.db.insert(heartbeatRuns).values(issueRows.map((issue, index) => ({
      id: runIds[index]!, companyId, agentId: agent!.id, issueId: issue.id, nativeIssueId: issue.id, runtimeMode: "native",
      status: index === 2 ? "running" : "failed", contextSnapshot: { issueId: issue.id },
      startedAt: new Date(now.getTime() - 60_000), createdAt: new Date(now.getTime() - 120_000 + index),
    })));
    const history = Array.from({ length: 80 }, (_, index) => ({ disposition: "resume_dead_runner", note: "h".repeat(400), index }));
    await ctx.db.insert(nativeRunFinalizations).values(issueRows.map((issue, index) => ({
      runId: runIds[index]!, companyId, issueId: issue.id,
      phase: index === 0 ? "terminal_failure" : index === 1 ? "retryable_failure" : "observed",
      attempt: index + 1, recoveryHistory: history, failureCode: index === 0 ? "native_provider_terminal_failed" : null,
      failureDetail: { nextAction: `Next ${index}` }, nextAttemptAt: index === 1 ? new Date(now.getTime() + 60_000) : null,
      leaseOwner: index === 2 ? "native-executor:fixture" : null,
      leaseExpiresAt: index === 2 ? new Date(now.getTime() + 60_000) : null,
    })));
    const recoveryBase = { companyId, kind: "stranded_issue", ownerType: "system", cause: "provider_failed", nextAction: "Retry the run" };
    await ctx.db.insert(issueRecoveryActions).values([
      { ...recoveryBase, sourceIssueId: issueRows[0]!.id, status: "active", fingerprint: "active-match", evidence: { runId: runIds[0] } },
      { ...recoveryBase, sourceIssueId: issueRows[1]!.id, status: "resolved", fingerprint: "resolved-source-match",
        evidence: { sourceRunId: runIds[1], executionReconciliation: true } },
      { ...recoveryBase, sourceIssueId: issueRows[1]!.id, status: "resolved", fingerprint: "resolved-plain-match", evidence: { runId: runIds[1] } },
      { ...recoveryBase, sourceIssueId: issueRows[2]!.id, status: "escalated", fingerprint: "numeric-run", evidence: { runId: 7 } },
      ...Array.from({ length: 120 }, (_, index) => ({
        ...recoveryBase, sourceIssueId: issueRows[index % 3]!.id, status: "resolved", fingerprint: `history-${index}`,
        evidence: { runId: randomUUID(), automaticRecovery: true, blob: "e".repeat(300) },
      })),
    ]);

    const { result: projections, queries } = await captureClientQueries(ctx.db, () =>
      executionProjectionsForRuns(ctx.db, companyId, runIds, now));

    const coordinatorQuery = queries.find((entry) => entry.query.includes("from \"native_run_finalizations\""))!;
    expect(coordinatorQuery.query).not.toContain("recovery_history");
    expect(coordinatorQuery.query).not.toContain("lease_holder");
    const recoveryQuery = queries.find((entry) => entry.query.includes("from \"issue_recovery_actions\""))!;
    expect(recoveryQuery.query).toContain("->>'runId'");
    expect(recoveryQuery.query).toContain("->>'sourceRunId'");

    const runs = await ctx.db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.id, runIds));
    const coordinators = await ctx.db.select().from(nativeRunFinalizations).where(inArray(nativeRunFinalizations.runId, runIds));
    const recovery = await ctx.db.select({
      issueId: issueRecoveryActions.sourceIssueId, cause: issueRecoveryActions.cause, nextAction: issueRecoveryActions.nextAction,
      evidence: issueRecoveryActions.evidence, status: issueRecoveryActions.status,
    }).from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, companyId),
      inArray(issueRecoveryActions.sourceIssueId, issueRows.map((issue) => issue.id)),
      inArray(issueRecoveryActions.status, ["active", "escalated", "resolved"]),
    )).orderBy(desc(issueRecoveryActions.updatedAt));
    expect(recovery.length).toBeGreaterThan(120);
    for (const run of runs) {
      const matching = recovery.filter((row) => row.issueId === run.nativeIssueId
        && (row.status !== "resolved" || row.evidence.executionReconciliation || row.evidence.automaticRecovery)
        && (row.evidence.runId === run.id || row.evidence.sourceRunId === run.id));
      const action = matching.find((row) => row.status !== "resolved") ?? matching[0];
      const expected = projectExecution(run as never, coordinators.find((row) => row.runId === run.id), [], action, now);
      expect(projections.get(run.id), run.id).toEqual(expected);
    }
    expect(projections.get(runIds[0]!)?.phase).toBeDefined();
    expect(projections.size).toBe(3);

    const [transfer] = await ctx.db.execute<{ legacy: number; narrowed: number }>(sql`
      select
        (select coalesce(sum(octet_length(row_to_json(f)::text)), 0) from native_run_finalizations f where f.run_id = any(${sql.param(runIds)}::uuid[]))
        + (select coalesce(sum(octet_length(json_build_array(r.source_issue_id, r.cause, r.next_action, r.evidence, r.status)::text)), 0)
           from issue_recovery_actions r where r.company_id = ${companyId} and r.source_issue_id = any(${sql.param(issueRows.map((issue) => issue.id))}::uuid[])
             and r.status in ('active', 'escalated', 'resolved'))::int as legacy,
        (select coalesce(sum(octet_length(json_build_array(f.run_id, f.issue_id, f.phase, f.attempt, f.lease_expires_at, f.result_id, f.decision_id,
           f.failure_code, f.failure_detail, f.control_deadline_at, f.next_attempt_at)::text)), 0) from native_run_finalizations f where f.run_id = any(${sql.param(runIds)}::uuid[]))
        + (select coalesce(sum(octet_length(json_build_array(r.source_issue_id, r.cause, r.next_action, r.evidence, r.status)::text)), 0)
           from issue_recovery_actions r where r.company_id = ${companyId} and r.source_issue_id = any(${sql.param(issueRows.map((issue) => issue.id))}::uuid[])
             and r.status in ('active', 'escalated', 'resolved')
             and (r.evidence->>'runId' = any(${sql.param(runIds)}::text[]) or r.evidence->>'sourceRunId' = any(${sql.param(runIds)}::text[])))::int as narrowed
    `);
    expect(Number(transfer!.narrowed) * 20).toBeLessThan(Number(transfer!.legacy));
  });
});

import { randomBytes, randomUUID } from "node:crypto";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { captureClientQueries } from "../../__tests__/helpers/query-plan.js";
import { createRunSecretRedactionRegistry } from "../run-secret-redaction.js";
import { createHeartbeatRunState } from "./run-state.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("heartbeat run list lateral detoast", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("run-list-lateral-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function fixture() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Lateral Co ${companyId.slice(0, 6)}`,
      issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    });
    const [agent] = await db.insert(agents).values({
      companyId,
      name: "Builder",
      adapterType: "codex_local",
      adapterConfig: {},
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Lateral list projection test",
    }).returning();
    return {
      companyId,
      agent: agent!,
      issue: issue!,
      state: createHeartbeatRunState(db),
    };
  }

  it("detoasts result_json and context_snapshot via single-pass lateral extraction in summary and default listRuns", async () => {
    const { companyId, agent, issue, state } = await fixture();
    const secretValue = "sk-lateral-detoast-secret-9999999999";
    const [richRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agent.id,
      scopeKind: "issue",
      issueId: issue.id,
      status: "failed",
      usageJson: {
        inputTokens: 400,
        cachedInputTokens: 100,
        outputTokens: 50,
        totalTokens: 450,
        provider: "openai",
        model: "gpt-5",
        billingType: "metered_api",
        costUsdExact: "0.0425",
      },
      contextSnapshot: {
        issueId: issue.id,
        taskId: "task-1",
        taskKey: "key-1",
        commentId: "comment-1",
        wakeCommentId: "wake-comment-1",
        wakeReason: "issue_assigned",
        wakeSource: "assignment",
        wakeTriggerDetail: "manual",
        source: "routine.dispatch",
      },
      resultJson: {
        summary: `${"a".repeat(110)} ${secretValue} tail`,
        result: "fallback result ignored when summary present",
        billingType: "metered_api",
        cacheAdjustedCostUsd: 0.03,
        costUsdExact: "0.0425",
        costUsd: 0.0425,
        cost_usd: 0.0425,
        total_cost_usd: 0.0425,
        providerAccounting: { externallyBilled: true, usage: null, cost: null },
        sourceResolvedWatchdogFold: {
          sourceIssueId: issue.id,
          sourceIssueIdentifier: "TSK-1",
          sourceIssueStatus: "done",
          sameRunEvidenceKind: "comment",
          sameRunEvidenceId: "ev-1",
          sameRunEvidenceAt: "2026-07-01T00:00:00.000Z",
          silenceStartedAt: "2026-07-01T00:00:00.000Z",
          silenceAgeMs: 12000,
          evaluationIssueId: issue.id,
          evaluationIssueIdentifier: "TSK-1",
          cleanup: {
            attempted: true,
            outcome: "terminated",
            adapterType: "codex_local",
            pid: 1234,
            processGroupId: 1234,
            error: "none",
          },
        },
        stdout: randomBytes(16 * 1024).toString("hex"),
      },
    }).returning();

    const [fallbackResultRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agent.id,
      status: "succeeded",
      contextSnapshot: { wakeReason: "timer" },
      resultJson: {
        summary: "   ",
        result: `${"r".repeat(140)}`,
        cost_usd: 0.15,
      },
    }).returning();

    const [nonObjectRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agent.id,
      status: "succeeded",
      contextSnapshot: "legacy-string" as unknown as Record<string, unknown>,
      resultJson: 123 as unknown as Record<string, unknown>,
    }).returning();

    await createRunSecretRedactionRegistry(db).register(companyId, richRun!.id, secretValue);

    const summaryCapture = await captureClientQueries(db, () =>
      state.listRuns(companyId, agent.id, 50, { summary: true }),
    );
    const summarySql = summaryCapture.queries.find((q) => q.query.toLowerCase().includes("paged_runs"))!.query;
    const resultJsonRefs = (summarySql.match(/"heartbeat_runs"\."result_json"/g) ?? []).length;
    const contextSnapshotRefs = (summarySql.match(/"heartbeat_runs"\."context_snapshot"/g) ?? []).length;
    expect(summarySql.toLowerCase()).toContain("left join lateral");
    expect(summarySql.toLowerCase()).not.toContain("jsonb_to_record");
    expect(summarySql.toLowerCase()).not.toContain("jsonb_path_query_first");
    expect(resultJsonRefs).toBeLessThanOrEqual(2);
    expect(contextSnapshotRefs).toBeLessThanOrEqual(2);

    const richSummary = summaryCapture.result.find((row) => row.id === richRun!.id)!;
    expect(richSummary.triggeredByRoutine).toBe(true);
    expect(Number(richSummary.costUsd)).toBeCloseTo(0.0425);
    expect(richSummary.contextSnapshot).toEqual({
      issueId: issue.id,
      taskId: "task-1",
      taskKey: "key-1",
      commentId: "comment-1",
      wakeCommentId: "wake-comment-1",
      wakeReason: "issue_assigned",
      wakeSource: "assignment",
      wakeTriggerDetail: "manual",
    });
    const richResult = richSummary.resultJson as Record<string, unknown>;
    expect(String(richResult.summary)).not.toContain(secretValue);
    expect(String(richResult.summary).length).toBeLessThanOrEqual(120);
    expect(richResult.billingType).toBe("metered_api");
    expect(richResult.cacheAdjustedCostUsd).toBe(0.03);
    expect(richResult.costUsdExact).toBe("0.0425");
    expect(richResult.providerAccounting).toEqual({ externallyBilled: true, usage: null, cost: null });
    expect(richResult.sourceResolvedWatchdogFold).toEqual({
      sourceIssueId: issue.id,
      sourceIssueIdentifier: "TSK-1",
      sourceIssueStatus: "done",
      sameRunEvidenceKind: "comment",
      sameRunEvidenceId: "ev-1",
      sameRunEvidenceAt: "2026-07-01T00:00:00.000Z",
      silenceStartedAt: "2026-07-01T00:00:00.000Z",
      silenceAgeMs: 12000,
      evaluationIssueId: issue.id,
      evaluationIssueIdentifier: "TSK-1",
      cleanup: {
        attempted: true,
        outcome: "terminated",
        adapterType: "codex_local",
        pid: 1234,
        processGroupId: 1234,
        error: "none",
      },
    });

    const fallbackSummary = summaryCapture.result.find((row) => row.id === fallbackResultRun!.id)!;
    expect(fallbackSummary.resultJson).toEqual({
      result: "r".repeat(120),
      cost_usd: 0.15,
    });
    expect(Number(fallbackSummary.costUsd)).toBeCloseTo(0.15);

    const nonObjectSummary = summaryCapture.result.find((row) => row.id === nonObjectRun!.id)!;
    expect(nonObjectSummary.contextSnapshot).toBeNull();
    expect(nonObjectSummary.resultJson).toBeNull();
    expect(nonObjectSummary.costUsd).toBeNull();

    const latestFailuresCapture = await captureClientQueries(db, () =>
      state.listRuns(companyId, undefined, 50, { summary: true, latestFailuresOnly: true }),
    );
    const latestFailuresSql = latestFailuresCapture.queries.find((q) => q.query.toLowerCase().includes("latest_failures"))!.query;
    expect(latestFailuresSql.toLowerCase()).toContain("left join lateral");
    expect((latestFailuresSql.match(/"heartbeat_runs"\."result_json"/g) ?? []).length).toBeLessThanOrEqual(2);
    expect((latestFailuresSql.match(/"heartbeat_runs"\."context_snapshot"/g) ?? []).length).toBeLessThanOrEqual(2);
  });
});

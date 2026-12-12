import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { listAttentionRetentionCandidates } from "../services/attention-retention.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres attention retention tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type PlanNode = {
  "Node Type": string;
  Alias?: string;
  Filter?: string;
  "Relation Name"?: string;
  "Index Cond"?: string;
  Plans?: PlanNode[];
};

function collectPlanNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) {
    collectPlanNodes(child, out);
  }
  return out;
}

describeEmbeddedPostgres("attention retention failed_run against PostgreSQL", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-attention-retention-failed-run-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
  });

  it("defers context_snapshot extraction past Limit and matches scoped issueId and taskId runs under custom and generic plans", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueById = randomUUID();
    const issueByTask = randomUUID();
    const otherIssue = randomUUID();
    const runIssueId = randomUUID();
    const runTaskId = randomUUID();
    const runOtherId = randomUUID();
    const runNoIssueId = randomUUID();
    const runNotExhaustedId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Retention Bench",
      issuePrefix: `RB${companyId.slice(0, 6)}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
    });
    await db.insert(issues).values([
      { id: issueById, companyId, title: "Issue by issueId", status: "blocked" },
      { id: issueByTask, companyId, title: "Issue by taskId", status: "blocked" },
      { id: otherIssue, companyId, title: "Unrelated issue", status: "todo" },
    ]);

    const t0 = new Date("2026-10-01T00:00:00.000Z");
    await db.insert(heartbeatRuns).values([
      {
        id: runIssueId,
        companyId,
        agentId,
        status: "failed",
        createdAt: t0,
        updatedAt: t0,
        finishedAt: t0,
        contextSnapshot: { issueId: issueById, prompt: "x".repeat(4096) },
      },
      {
        id: runTaskId,
        companyId,
        agentId,
        status: "timed_out",
        createdAt: t0,
        updatedAt: t0,
        finishedAt: t0,
        contextSnapshot: { taskId: issueByTask },
      },
      {
        id: runOtherId,
        companyId,
        agentId,
        status: "failed",
        createdAt: t0,
        updatedAt: t0,
        finishedAt: t0,
        contextSnapshot: { issueId: otherIssue },
      },
      {
        id: runNoIssueId,
        companyId,
        agentId,
        status: "failed",
        createdAt: t0,
        updatedAt: t0,
        finishedAt: t0,
        contextSnapshot: {},
      },
      {
        id: runNotExhaustedId,
        companyId,
        agentId,
        status: "failed",
        createdAt: t0,
        updatedAt: t0,
        finishedAt: t0,
        contextSnapshot: { issueId: issueById },
      },
    ]);

    await db.insert(heartbeatRunEvents).values([
      {
        companyId,
        runId: runIssueId,
        agentId,
        seq: 1,
        eventType: "lifecycle",
        stream: "system",
        message: "Bounded retry exhausted after 3 scheduled attempts",
      },
      {
        companyId,
        runId: runTaskId,
        agentId,
        seq: 1,
        eventType: "lifecycle",
        stream: "system",
        message: "Bounded retry exhausted after 3 scheduled attempts",
      },
      {
        companyId,
        runId: runOtherId,
        agentId,
        seq: 1,
        eventType: "lifecycle",
        stream: "system",
        message: "Bounded retry exhausted after 3 scheduled attempts",
      },
      {
        companyId,
        runId: runNoIssueId,
        agentId,
        seq: 1,
        eventType: "lifecycle",
        stream: "system",
        message: "Bounded retry exhausted after 3 scheduled attempts",
      },
      {
        companyId,
        runId: runNotExhaustedId,
        agentId,
        seq: 1,
        eventType: "stdout",
        stream: "stdout",
        message: "Bounded retry exhausted quoted in output",
      },
    ]);

    const capture = createDb(tempDb!.connectionString, { maxConnections: 1, prepare: true });
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    capture.$client.options.onnotice = () => {};
    capture.$client.options.debug = (_conn: number, query: string, parameters: unknown[]) => {
      if (query.includes("with source_candidates")) {
        captured.push({ sql: query, params: [...parameters] });
      }
    };

    try {
      const unscoped = await listAttentionRetentionCandidates(capture, { sourceKind: "failed_run" });
      expect(
        unscoped.map((row) => ({ sourceId: row.sourceId, issueId: row.issueId })).sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
      ).toEqual(
        [
          { sourceId: runIssueId, issueId: issueById },
          { sourceId: runTaskId, issueId: issueByTask },
          { sourceId: runOtherId, issueId: otherIssue },
          { sourceId: runNoIssueId, issueId: null },
        ].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
      );

      const scoped = await listAttentionRetentionCandidates(capture, {
        sourceKind: "failed_run",
        companyId,
        issueIds: [issueById, issueByTask],
      });
      expect(
        scoped.map((row) => ({ sourceId: row.sourceId, issueId: row.issueId })).sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
      ).toEqual(
        [
          { sourceId: runIssueId, issueId: issueById },
          { sourceId: runTaskId, issueId: issueByTask },
        ].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
      );

      expect(captured).toHaveLength(2);
      const [unscopedQuery, scopedQuery] = captured;

      for (const mode of ["force_custom_plan", "force_generic_plan"] as const) {
        await capture.$client.unsafe(`SET plan_cache_mode = ${mode}`);
        for (const [label, q] of [
          ["unscoped", unscopedQuery],
          ["scoped", scopedQuery],
        ] as const) {
          const [explainRow] = await capture.$client.unsafe(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q.sql}`,
            q.params as never[],
          );
          const rootPlan = (explainRow["QUERY PLAN"] as Array<{ Plan: PlanNode }>)[0].Plan;
          const allNodes = collectPlanNodes(rootPlan);
          const limitNodes = allNodes.filter((node) => node["Node Type"] === "Limit");
          expect(limitNodes.length, `${label} ${mode} should include a Limit node`).toBeGreaterThanOrEqual(1);
          const rCtxJoinNode = allNodes.find(
            (node) => node["Relation Name"] === "heartbeat_runs" && node.Alias === "r_ctx",
          );
          expect(rCtxJoinNode, `${label} ${mode} should join r_ctx outside Limit`).toBeDefined();
          if (label === "unscoped") {
            const innerPageLimit = limitNodes.findLast((limitNode) =>
              collectPlanNodes(limitNode).some(
                (child) => child["Relation Name"] === "heartbeat_runs" && child.Alias === "r",
              ),
            );
            expect(innerPageLimit).toBeDefined();
            for (const child of collectPlanNodes(innerPageLimit!)) {
              expect(child.Filter ?? "").not.toContain("context_snapshot");
              expect(child.Alias).not.toBe("r_ctx");
            }
          }
        }
      }
    } finally {
      await capture.$client.end({ timeout: 0 });
    }
  }, 30_000);
});

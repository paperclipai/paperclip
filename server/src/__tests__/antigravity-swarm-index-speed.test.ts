import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  projects,
} from "@paperclipai/db";
import {
  buildRecordedSwarmRequestQuery,
  recordAntigravitySwarmRequest,
  resolveAntigravitySwarmRun,
} from "../services/antigravity-swarm.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { recordedSwarmRequestSql } from "../services/queued-comment-delivery.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

function collectPlanNodes(
  node: Record<string, unknown>,
  out: Array<{ nodeType: string; indexName?: string; relationName?: string; actualRows?: number }> = [],
) {
  out.push({
    nodeType: String(node["Node Type"] ?? ""),
    indexName: typeof node["Index Name"] === "string" ? node["Index Name"] : undefined,
    relationName: typeof node["Relation Name"] === "string" ? node["Relation Name"] : undefined,
    actualRows: typeof node["Actual Rows"] === "number" ? node["Actual Rows"] : undefined,
  });
  const plans = node.Plans;
  if (Array.isArray(plans)) {
    for (const child of plans) {
      if (child && typeof child === "object") {
        collectPlanNodes(child as Record<string, unknown>, out);
      }
    }
  }
  return out;
}

describeEmbedded("antigravity swarm activity_log index scoping and retryOfRunId fast-path", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("antigravity-swarm-index-speed-");
    db = createDb(database.connectionString);
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seedCompanyWithActivityLog(noiseRowCount: number) {
    const companyId = randomUUID();
    const antigravityAgentId = randomUUID();
    const codexAgentId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const userId = `swarm-speed-user-${companyId}`;

    await db.insert(authUsers).values({
      id: userId,
      name: "Swarm Speed User",
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Swarm Speed Company",
      issuePrefix: `S${companyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalId: userId,
      principalType: "user",
      status: "active",
      membershipRole: "member",
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Swarm Speed Project" });
    await db.insert(agents).values([
      {
        id: antigravityAgentId,
        companyId,
        name: "Mayer",
        adapterType: "paperclip_runner",
        status: "idle",
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity" },
        runtimeConfig: {},
      },
      {
        id: codexAgentId,
        companyId,
        name: "Codie",
        adapterType: "paperclip_runner",
        status: "idle",
        adapterConfig: { provider: "codex" },
        runtimeConfig: {},
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Swarm speed issue",
      status: "todo",
      assigneeAgentId: antigravityAgentId,
      responsibleUserId: userId,
      workMode: "standard",
      issueNumber: 1,
    });
    const [comment] = await db.insert(issueComments).values({
      companyId,
      issueId,
      authorUserId: userId,
      body: "Ordinary Turn 2 follow-up comment",
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: antigravityAgentId,
      issueId,
      scopeKind: "issue",
      status: "running",
      contextSnapshot: { issueId },
    }).returning();

    if (noiseRowCount > 0) {
      await db.execute(sql`
        INSERT INTO activity_log (id, company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
        SELECT
          gen_random_uuid(),
          ${companyId}::uuid,
          CASE WHEN g % 3 = 0 THEN 'user' ELSE 'system' END,
          CASE WHEN g % 3 = 0 THEN ${userId} ELSE 'paperclip' END,
          'issue.updated',
          (ARRAY['issue', 'agent', 'heartbeat_run', 'project', 'workspace', 'secret', 'tool_connection', 'company', 'approval', 'document'])[1 + (g % 10)],
          gen_random_uuid()::text,
          '{}'::jsonb,
          now() - (g || ' seconds')::interval
        FROM generate_series(1, ${noiseRowCount}) AS g
      `);
      await db.execute(sql`ANALYZE activity_log`);
    }

    return { companyId, antigravityAgentId, codexAgentId, projectId, issueId, userId, comment: comment!, run: run! };
  }

  it("explains the production recordedRequest and recordedSwarmRequestSql queries and verifies entity_type-indexed plans", async () => {
    const f = await seedCompanyWithActivityLog(10_000);

    const recordedQuery = buildRecordedSwarmRequestQuery(db, {
      companyId: f.companyId,
      issueId: f.issueId,
      commentId: f.comment.id,
    }).toSQL();
    expect(recordedQuery.sql).toContain('"entity_type"');

    const explainRecorded = await db.$client.unsafe(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${recordedQuery.sql}`,
      recordedQuery.params as never[],
    );
    const recordedPlan = (explainRecorded[0] as unknown as { "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> })["QUERY PLAN"][0]!;
    const recordedNodes = collectPlanNodes(recordedPlan.Plan);
    const activityNode = recordedNodes.find((n) => n.relationName === "activity_log");

    expect(activityNode?.indexName).toMatch(
      /activity_log_(company_entity_created|company_user_issue_actor|company_user_participation|company_user_mine_participation|entity_type_id)_idx/,
    );
    expect(activityNode?.nodeType).not.toBe("Seq Scan");
    expect(activityNode?.actualRows ?? 0).toBeLessThanOrEqual(1);

    const queuedSqlQuery = db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(and(eq(issueComments.companyId, f.companyId), eq(issueComments.issueId, f.issueId), recordedSwarmRequestSql(f.companyId, sql`${issueComments}`)))
      .toSQL();
    expect(queuedSqlQuery.sql).toContain("entity_type = 'issue'");

    const result = await resolveAntigravitySwarmRun(db, {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: f.run.id,
      retryOfRunId: null,
      agent: { id: f.antigravityAgentId, adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity" } },
      context: { issueId: f.issueId },
      remote: true,
      planning: false,
      workMode: "standard",
    });
    expect(result).toBeNull();
  });

  it("skips the heartbeat_runs retryOfRunId query when retryOfRunId is null and inherits swarm requests when explicit non-null retryOfRunId is passed", async () => {
    const f = await seedCompanyWithActivityLog(0);
    await instanceSettingsService(db).updateExperimental({ enableAntigravitySwarm: true });

    let selectCount = 0;
    const countingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          selectCount += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const codexResult = await resolveAntigravitySwarmRun(countingDb, {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: f.run.id,
      retryOfRunId: null,
      agent: { id: f.codexAgentId, adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } },
      context: { issueId: f.issueId },
      remote: true,
      planning: false,
      workMode: "standard",
    });
    expect(codexResult).toBeNull();
    expect(selectCount).toBe(0);

    await recordAntigravitySwarmRequest(db, {
      companyId: f.companyId,
      issueId: f.issueId,
      commentId: f.comment.id,
      userId: f.userId,
    });
    const matched = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(and(eq(issueComments.companyId, f.companyId), eq(issueComments.issueId, f.issueId), recordedSwarmRequestSql(f.companyId, sql`${issueComments}`)));
    expect(matched.map((r) => r.id)).toEqual([f.comment.id]);

    await db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      body: "Newer ordinary comment after swarm request",
      createdAt: new Date(Date.now() + 5_000),
    });

    const [sourceRun] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.antigravityAgentId,
      issueId: f.issueId,
      nativeIssueId: f.issueId,
      scopeKind: "issue",
      status: "failed",
      contextSnapshot: { issueId: f.issueId, antigravitySwarmCommentId: f.comment.id },
    }).returning();
    const [retryRun] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.antigravityAgentId,
      issueId: f.issueId,
      nativeIssueId: f.issueId,
      scopeKind: "issue",
      status: "running",
      contextSnapshot: { issueId: f.issueId },
    }).returning();

    const inherited = await resolveAntigravitySwarmRun(db, {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: retryRun!.id,
      retryOfRunId: sourceRun!.id,
      agent: { id: f.antigravityAgentId, adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity" } },
      context: { issueId: f.issueId },
      remote: true,
      planning: false,
      workMode: "standard",
    });
    expect(inherited).toEqual({
      commentId: f.comment.id,
      request: "Ordinary Turn 2 follow-up comment",
    });
  });
});

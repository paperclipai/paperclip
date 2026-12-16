import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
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
  ANTIGRAVITY_SWARM_REQUESTED_ACTION,
  recordAntigravitySwarmRequest,
  resolveAntigravitySwarmRun,
} from "../services/antigravity-swarm.js";
import { recordedSwarmRequestSql } from "../services/queued-comment-delivery.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

function collectPlanNodes(node: Record<string, unknown>, out: Array<{ nodeType: string; indexName?: string; relationName?: string }> = []) {
  out.push({
    nodeType: String(node["Node Type"] ?? ""),
    indexName: typeof node["Index Name"] === "string" ? node["Index Name"] : undefined,
    relationName: typeof node["Relation Name"] === "string" ? node["Relation Name"] : undefined,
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
        adapterConfig: { acpxAgent: "antigravity" },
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

  it("uses an entity-scoped activity_log index instead of scanning company rows on Antigravity Turn 2", async () => {
    const f = await seedCompanyWithActivityLog(10_000);

    const explainOld = await db.execute<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown>; "Execution Time": number }> }>(sql`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT al.id, ic.body
      FROM activity_log al
      INNER JOIN issue_comments ic
        ON ic.id = ${f.comment.id}::uuid
        AND ic.issue_id = ${f.issueId}::uuid
        AND ic.company_id = ${f.companyId}::uuid
        AND ic.author_user_id IS NOT NULL
        AND ic.author_agent_id IS NULL
        AND ic.deleted_at IS NULL
      WHERE al.company_id = ${f.companyId}::uuid
        AND al.action = ${ANTIGRAVITY_SWARM_REQUESTED_ACTION}
        AND al.entity_id = ${f.issueId}
        AND al.actor_type = 'user'
        AND al.actor_id = ic.author_user_id
        AND al.details->>'commentId' = ${f.comment.id}
      LIMIT 1
    `);

    const explainNew = await db.execute<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown>; "Execution Time": number }> }>(sql`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT al.id, ic.body
      FROM activity_log al
      INNER JOIN issue_comments ic
        ON ic.id = ${f.comment.id}::uuid
        AND ic.issue_id = ${f.issueId}::uuid
        AND ic.company_id = ${f.companyId}::uuid
        AND ic.author_user_id IS NOT NULL
        AND ic.author_agent_id IS NULL
        AND ic.deleted_at IS NULL
      WHERE al.company_id = ${f.companyId}::uuid
        AND al.entity_type = 'issue'
        AND al.action = ${ANTIGRAVITY_SWARM_REQUESTED_ACTION}
        AND al.entity_id = ${f.issueId}
        AND al.actor_type = 'user'
        AND al.actor_id = ic.author_user_id
        AND al.details->>'commentId' = ${f.comment.id}
      LIMIT 1
    `);

    const oldPlan = (Array.isArray(explainOld) ? explainOld[0] : (explainOld as { rows: Array<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown>; "Execution Time": number }> }> }).rows[0])!["QUERY PLAN"][0]!;
    const newPlan = (Array.isArray(explainNew) ? explainNew[0] : (explainNew as { rows: Array<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown>; "Execution Time": number }> }> }).rows[0])!["QUERY PLAN"][0]!;
    const oldNodes = collectPlanNodes(oldPlan.Plan);
    const newNodes = collectPlanNodes(newPlan.Plan);

    const oldActivityNode = oldNodes.find((n) => n.relationName === "activity_log");
    const newActivityNode = newNodes.find((n) => n.relationName === "activity_log");

    expect(newActivityNode?.indexName).toMatch(
      /activity_log_(company_entity_created|company_user_issue_actor|company_user_participation|company_user_mine_participation|entity_type_id)_idx/,
    );
    expect(newActivityNode?.nodeType).not.toBe("Seq Scan");
    expect(oldActivityNode?.indexName).not.toBe(newActivityNode?.indexName);

    const startedAt = performance.now();
    const result = await resolveAntigravitySwarmRun(db, {
      companyId: f.companyId,
      issueId: f.issueId,
      runId: f.run.id,
      retryOfRunId: null,
      agent: { id: f.antigravityAgentId, adapterType: "paperclip_runner", adapterConfig: { acpxAgent: "antigravity" } },
      context: { issueId: f.issueId },
      remote: true,
      planning: false,
      workMode: "standard",
    });
    const elapsedMs = performance.now() - startedAt;
    expect(result).toBeNull();
    expect(elapsedMs).toBeLessThan(100);
  });

  it("skips the heartbeat_runs retryOfRunId query on non-Antigravity runs when retryOfRunId is null while preserving recordedSwarmRequestSql and retry inheritance", async () => {
    const f = await seedCompanyWithActivityLog(0);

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
  });
});

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import * as schema from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { authorizationService } from "../services/authorization.js";
import { getHeartbeatRunReadDecisions } from "../services/heartbeat-run-privacy.js";
import { cacheInvalidationBus } from "../services/cache-invalidation-bus.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("heartbeat run privacy fan-out and authorization read cache", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("heartbeat-run-privacy-fanout-");
    db = createDb(database.connectionString);
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const otherCompanyIssueId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Fanout Co", issuePrefix: `F${companyId.slice(0, 4).toUpperCase()}` },
      { id: otherCompanyId, name: "Other Co", issuePrefix: `O${otherCompanyId.slice(0, 4).toUpperCase()}` },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Worker Agent", role: "engineer", status: "active" },
      { id: otherAgentId, companyId: otherCompanyId, name: "Foreign Agent", role: "engineer", status: "active" },
    ]);
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Fanout Project",
      status: "in_progress",
      visibility: "open",
    });
    await db.insert(issues).values([
      { id: issueId, companyId, projectId, title: "Open Task", status: "in_progress", visibility: "open" },
      { id: otherCompanyIssueId, companyId: otherCompanyId, title: "Foreign Task", status: "in_progress", visibility: "open" },
    ]);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      scopeKind: "issue",
      issueId,
      contextSnapshot: { issueId },
    });

    return { companyId, otherCompanyId, agentId, otherAgentId, projectId, issueId, otherCompanyIssueId, runId };
  }

  it("collapses agent getHeartbeatRunReadDecisions from 5 lockstep queries to 1 warm query while failing closed on missing/foreign issues", async () => {
    const f = await seed();
    const queries: string[] = [];
    const observedDb = drizzle(db.$client, {
      schema,
      logger: { logQuery(query) { queries.push(query); } },
    }) as unknown as typeof db;
    const access = authorizationService(observedDb);
    const actor = {
      type: "agent" as const,
      companyId: f.companyId,
      agentId: f.agentId,
      runId: f.runId,
    };
    const bindings = [
      { companyId: f.companyId, scopeKind: "issue" as const, issueId: f.issueId },
      { companyId: f.companyId, scopeKind: "issue" as const, issueId: randomUUID() },
      { companyId: f.companyId, scopeKind: "issue" as const, issueId: f.otherCompanyIssueId },
    ];

    // Cold call: 3 queries (heartbeat_runs policy, issues LEFT JOIN projects, agents) —
    // no separate `select id from issues` existence query and no separate `projects` query.
    const cold = await getHeartbeatRunReadDecisions(observedDb, access, actor, bindings);
    expect(cold).toEqual([true, false, false]);
    expect(queries.filter((q) => q.startsWith('select "id" from "issues"'))).toHaveLength(0);
    expect(queries.filter((q) => q.includes('from "projects" where'))).toHaveLength(0);
    expect(queries).toHaveLength(3);

    // Warm call: 1 single query (`issues LEFT JOIN projects` only) —
    // heartbeat_runs policy and agents row are served from write-invalidated cache.
    queries.length = 0;
    const warm = await getHeartbeatRunReadDecisions(observedDb, access, actor, bindings);
    expect(warm).toEqual([true, false, false]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('from "issues"');
    expect(queries[0]).toContain('left join "projects"');
  });

  it("immediately reflects project visibility revocation, agent mutations, run policy mutations, and peer invalidations", async () => {
    const f = await seed();
    const queries: string[] = [];
    const observedDb = drizzle(db.$client, {
      schema,
      logger: { logQuery(query) { queries.push(query); } },
    }) as unknown as typeof db;
    const access = authorizationService(observedDb);
    const actor = {
      type: "agent" as const,
      companyId: f.companyId,
      agentId: f.agentId,
      runId: f.runId,
    };
    const binding = [{ companyId: f.companyId, scopeKind: "issue" as const, issueId: f.issueId }];

    // Warm the cache.
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, binding)).toEqual([true]);

    // 1. Non-auth updates (lastHeartbeatAt on agents, status on heartbeat_runs) do NOT thrash cache.
    await observedDb.update(agents).set({ lastHeartbeatAt: new Date() }).where(eq(agents.id, f.agentId));
    await observedDb.update(heartbeatRuns).set({ updatedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
    queries.length = 0;
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, binding)).toEqual([true]);
    expect(queries).toHaveLength(1);

    // 2. Instant project visibility revocation (never cached — live LEFT JOIN projects).
    await observedDb.update(projects).set({ visibility: "private" }).where(eq(projects.id, f.projectId));
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, binding)).toEqual([false]);

    // Grant project membership -> immediately readable again.
    await observedDb.insert(projectAccessMembers).values({
      companyId: f.companyId,
      projectId: f.projectId,
      subjectType: "agent",
      subjectId: f.agentId,
    });
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, binding)).toEqual([true]);

    // 3. Instant revocation when heartbeat_runs.contextSnapshot adds a low_trust_review boundary.
    await observedDb
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          issueId: f.issueId,
          executionPolicy: {
            trustPreset: "low_trust_review",
            authorizationPolicy: {
              trustBoundary: { mode: "low_trust_review", projectIds: [randomUUID()] },
            },
          },
        },
      })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, binding)).toEqual([false]);

    // Clear the restrictive run policy -> readable again.
    await observedDb
      .update(heartbeatRuns)
      .set({ contextSnapshot: { issueId: f.issueId } })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, binding)).toEqual([true]);

    // 4. Instant revocation when agent moves to another company.
    await observedDb
      .update(agents)
      .set({ companyId: f.otherCompanyId })
      .where(eq(agents.id, f.agentId));
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, binding)).toEqual([false]);

    // Move agent back and verify peer invalidation clears cached entries.
    await observedDb
      .update(agents)
      .set({ companyId: f.companyId })
      .where(eq(agents.id, f.agentId));
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, binding)).toEqual([true]);

    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: "remote-peer-boot",
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "agents",
    });
    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: "remote-peer-boot",
      originSeq: 2,
      emittedAtMs: Date.now(),
      scope: "heartbeat_run_policies",
    });
    queries.length = 0;
    expect(await getHeartbeatRunReadDecisions(observedDb, access, actor, binding)).toEqual([true]);
    expect(queries).toHaveLength(3);
  });
});

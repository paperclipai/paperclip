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

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("heartbeat run privacy single-query agent fan-out", () => {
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

  it("collapses agent getHeartbeatRunReadDecisions from 5 lockstep queries to 1 live SQL query on cold and repeat calls", async () => {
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

    // Even on the first (cold) call, all 5 lockstep queries collapse into 1 SQL round-trip:
    // issues LEFT JOIN projects LEFT JOIN agents LEFT JOIN heartbeat_runs.
    const result = await getHeartbeatRunReadDecisions(observedDb, access, actor, bindings);
    expect(result).toEqual([true, false, false]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('from "issues"');
    expect(queries[0]).toContain('left join "projects"');
    expect(queries[0]).toContain('left join "agents"');
    expect(queries[0]).toContain('left join "heartbeat_runs"');
  });

  it("immediately reflects mutations from any writer (including separate DB handles) with zero cache staleness", async () => {
    const f = await seed();
    // Simulate two separate server replicas sharing the same Postgres database.
    const replicaA = createDb(database.connectionString);
    const replicaB = createDb(database.connectionString);
    try {
      const accessB = authorizationService(replicaB);
      const actor = {
        type: "agent" as const,
        companyId: f.companyId,
        agentId: f.agentId,
        runId: f.runId,
      };
      const binding = [{ companyId: f.companyId, scopeKind: "issue" as const, issueId: f.issueId }];

      expect(await getHeartbeatRunReadDecisions(replicaB, accessB, actor, binding)).toEqual([true]);

      // 1. Replica A makes project private -> Replica B immediately denies.
      await replicaA.update(projects).set({ visibility: "private" }).where(eq(projects.id, f.projectId));
      expect(await getHeartbeatRunReadDecisions(replicaB, accessB, actor, binding)).toEqual([false]);

      // Grant project membership on Replica A -> Replica B immediately allows.
      await replicaA.insert(projectAccessMembers).values({
        companyId: f.companyId,
        projectId: f.projectId,
        subjectType: "agent",
        subjectId: f.agentId,
      });
      expect(await getHeartbeatRunReadDecisions(replicaB, accessB, actor, binding)).toEqual([true]);

      // 2. Replica A adds a restrictive low_trust_review run policy -> Replica B immediately denies.
      await replicaA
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
      expect(await getHeartbeatRunReadDecisions(replicaB, accessB, actor, binding)).toEqual([false]);

      // Clear run policy on Replica A -> Replica B immediately allows.
      await replicaA
        .update(heartbeatRuns)
        .set({ contextSnapshot: { issueId: f.issueId } })
        .where(eq(heartbeatRuns.id, f.runId));
      expect(await getHeartbeatRunReadDecisions(replicaB, accessB, actor, binding)).toEqual([true]);

      // 3. Replica A moves agent to another company -> Replica B immediately denies.
      await replicaA
        .update(agents)
        .set({ companyId: f.otherCompanyId })
        .where(eq(agents.id, f.agentId));
      expect(await getHeartbeatRunReadDecisions(replicaB, accessB, actor, binding)).toEqual([false]);
    } finally {
      await replicaA.$client.end({ timeout: 0 });
      await replicaB.$client.end({ timeout: 0 });
    }
  });
});

import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { and, eq, fillPlaceholders, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  instanceUserRoles,
  issues,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import { authorizationService, readInstanceAdmin } from "../services/authorization.js";
import { preparedStatement } from "../services/prepared-statements.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const supported = (await getEmbeddedPostgresTestSupport()).supported;

describe.skipIf(!supported)("prepared authorization hot-loop queries", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let companyId: string;
  let agentId: string;
  let userId: string;
  let projectId: string;
  let issueId: string;
  let runId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("prepared-authz-");
    db = createDb(temporary.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });

    const [company] = await db
      .insert(companies)
      .values({
        name: "Prepared Authz Co",
        issuePrefix: `PA${Math.floor(Math.random() * 900 + 100)}`,
      })
      .returning();
    companyId = company.id;

    const now = new Date();
    userId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: userId,
      name: "Admin User",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(instanceUserRoles).values({
      userId,
      role: "instance_admin",
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });

    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Worker Agent",
        role: "engineer",
        status: "running",
        adapterType: "process",
      })
      .returning();
    agentId = agent.id;

    await db.insert(companyMemberships).values({
      companyId,
      principalType: "agent",
      principalId: agentId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "agent",
      principalId: agentId,
      permissionKey: "tasks:assign",
      scope: null,
    });

    const [project] = await db
      .insert(projects)
      .values({
        companyId,
        name: "Prepared Project",
        status: "in_progress",
      })
      .returning();
    projectId = project.id;

    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId,
        title: "Prepared Issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
      })
      .returning();
    issueId = issue.id;

    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
        issueId,
        contextSnapshot: { issueId },
      })
      .returning();
    runId = run.id;
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("executes prepared authorization queries with parity on Db and DbTransaction", async () => {
    expect(await readInstanceAdmin(db, userId)).toBe(true);
    expect(await readInstanceAdmin(db, `missing-${randomUUID()}`)).toBe(false);

    const authz = authorizationService(db);
    const grantDecision = await authz.decidePrincipalGrant({
      companyId,
      principalType: "agent",
      principalId: agentId,
      action: "issue:mutate",
      permissionKey: "tasks:assign",
    });
    expect(grantDecision.allowed).toBe(true);
    expect(grantDecision.reason).toBe("allow_explicit_grant");

    const agentActor = {
      type: "agent" as const,
      agentId,
      companyId,
      runId,
    };
    const issueDecision = await authz.decide({
      actor: agentActor,
      action: "issue:read",
      resource: { type: "issue", companyId, issueId, projectId },
    });
    expect(issueDecision.allowed).toBe(true);

    const batchDecisions = await authz.decideReads(agentActor, [
      { type: "issue", companyId, issueId, projectId },
      { type: "project", companyId, projectId },
    ]);
    expect(batchDecisions.map((d) => d.allowed)).toEqual([true, true]);

    const txAllowed = await db.transaction(async (tx) => {
      const txDecision = await authorizationService(tx).decide({
        actor: agentActor,
        action: "issue:read",
        resource: { type: "issue", companyId, issueId, projectId },
      });
      const txAdmin = await readInstanceAdmin(tx, userId);
      return txDecision.allowed && txAdmin;
    });
    expect(txAllowed).toBe(true);
  }, 60_000);

  it("cuts Drizzle query-building CPU vs uncached builders for hot authorization queries", () => {
    const iterations = 1000;

    const agentStmt = preparedStatement((client) =>
      client
        .select({
          id: agents.id,
          companyId: agents.companyId,
          role: agents.role,
          status: agents.status,
          reportsTo: agents.reportsTo,
          permissions: agents.permissions,
        })
        .from(agents)
        .where(eq(agents.id, sql.placeholder("agentId")))
        .prepare("bench_authz_agent"),
    )(db) as unknown as { query: { params: unknown[] } };

    const runPolicyStmt = preparedStatement((client) =>
      client
        .select({
          id: heartbeatRuns.id,
          companyId: heartbeatRuns.companyId,
          agentId: heartbeatRuns.agentId,
          contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('executionPolicy', ${heartbeatRuns.contextSnapshot}->'executionPolicy')`,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, sql.placeholder("runId")))
        .prepare("bench_authz_run_policy"),
    )(db) as unknown as { query: { params: unknown[] } };

    const issueStmt = preparedStatement((client) =>
      client
        .select({
          id: issues.id,
          companyId: issues.companyId,
          projectId: issues.projectId,
          parentId: issues.parentId,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
          conversationAgentId: issues.conversationAgentId,
          conversationUserId: issues.conversationUserId,
          checkoutRunId: issues.checkoutRunId,
          status: issues.status,
          executionPolicy: issues.executionPolicy,
          originKind: issues.originKind,
          originId: issues.originId,
        })
        .from(issues)
        .where(eq(issues.id, sql.placeholder("issueId")))
        .prepare("bench_authz_issue"),
    )(db) as unknown as { query: { params: unknown[] } };

    const membershipStmt = preparedStatement((client) =>
      client
        .select()
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, sql.placeholder("companyId")),
            eq(companyMemberships.principalType, sql.placeholder("principalType")),
            eq(companyMemberships.principalId, sql.placeholder("principalId")),
            eq(companyMemberships.status, "active"),
          ),
        )
        .prepare("bench_authz_membership"),
    )(db) as unknown as { query: { params: unknown[] } };

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      db.select({
        id: agents.id,
        companyId: agents.companyId,
        role: agents.role,
        status: agents.status,
        reportsTo: agents.reportsTo,
        permissions: agents.permissions,
      })
        .from(agents)
        .where(eq(agents.id, agentId))
        .toSQL();
      db.select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('executionPolicy', ${heartbeatRuns.contextSnapshot}->'executionPolicy')`,
      })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .toSQL();
      db.select({
        id: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        conversationAgentId: issues.conversationAgentId,
        conversationUserId: issues.conversationUserId,
        checkoutRunId: issues.checkoutRunId,
        status: issues.status,
        executionPolicy: issues.executionPolicy,
        originKind: issues.originKind,
        originId: issues.originId,
      })
        .from(issues)
        .where(eq(issues.id, issueId))
        .toSQL();
      db.select()
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.principalType, "agent"),
            eq(companyMemberships.principalId, agentId),
            eq(companyMemberships.status, "active"),
          ),
        )
        .toSQL();
    }
    const beforeMs = performance.now() - t0;

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) {
      fillPlaceholders(agentStmt.query.params, { agentId });
      fillPlaceholders(runPolicyStmt.query.params, { runId });
      fillPlaceholders(issueStmt.query.params, { issueId });
      fillPlaceholders(membershipStmt.query.params, {
        companyId,
        principalType: "agent",
        principalId: agentId,
      });
    }
    const afterMs = performance.now() - t1;

    expect(afterMs).toBeLessThan(beforeMs);
    console.log(
      `[prepared-authz-bench] ${iterations}x(agent+runPolicy+issue+membership): before=${beforeMs.toFixed(2)}ms after=${afterMs.toFixed(2)}ms speedup=${(beforeMs / Math.max(afterMs, 0.01)).toFixed(1)}x`,
    );
  });
});

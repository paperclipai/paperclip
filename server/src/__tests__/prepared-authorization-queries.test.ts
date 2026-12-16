import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { and, eq, fillPlaceholders, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
import {
  authorizationPreparedStatements,
  authorizationService,
  readInstanceAdmin,
} from "../services/authorization.js";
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

    // After warm-up on `db`, repeated single-row authorization lookups must
    // reuse cached prepared statements instead of calling `db.select(...)` again.
    const selectSpy = vi.spyOn(db, "select");
    try {
      expect(await readInstanceAdmin(db, userId)).toBe(true);
      const repeatedGrant = await authz.decidePrincipalGrant({
        companyId,
        principalType: "agent",
        principalId: agentId,
        action: "issue:mutate",
        permissionKey: "tasks:assign",
      });
      expect(repeatedGrant.allowed).toBe(true);
      const repeatedIssue = await authz.decide({
        actor: agentActor,
        action: "issue:read",
        resource: { type: "issue", companyId, issueId, projectId },
      });
      expect(repeatedIssue.allowed).toBe(true);
      // Only the dynamic privacy subquery (`readable` SQL expression) may call
      // `db.select(...)` after warm-up; all fixed-shape loaders reuse cached statements.
      const nonPrivacySelects = selectSpy.mock.calls.filter(
        ([fields]) => !(fields && typeof fields === "object" && "readable" in fields),
      );
      expect(nonPrivacySelects).toHaveLength(0);
    } finally {
      selectSpy.mockRestore();
    }
  }, 60_000);

  it("cuts Drizzle query-building CPU vs uncached builders for hot authorization queries", () => {
    const iterations = 1000;

    const agentStmt = authorizationPreparedStatements.loadAgent(db) as unknown as { query: { params: unknown[] } };
    const runPolicyStmt = authorizationPreparedStatements.loadRunPolicy(db) as unknown as { query: { params: unknown[] } };
    const issueStmt = authorizationPreparedStatements.loadIssue(db) as unknown as { query: { params: unknown[] } };
    const membershipStmt = authorizationPreparedStatements.activeMembership(db) as unknown as { query: { params: unknown[] } };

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

  it("reuses cached prepared statements in single-actor decideReadsForActors across privacy and bypass shapes", async () => {
    const memberUserId = `member-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: memberUserId,
      name: "Member User",
      email: `${memberUserId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: memberUserId,
      status: "active",
      membershipRole: "member",
    });
    const [privateProject] = await db
      .insert(projects)
      .values({
        companyId,
        name: "Private Prepared Project",
        status: "in_progress",
        visibility: "private",
      })
      .returning();
    const [privateIssue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId: privateProject.id,
        title: "Private Prepared Issue",
        status: "todo",
        priority: "medium",
        visibility: "private",
      })
      .returning();

    const resources = [
      { type: "issue" as const, companyId, issueId, projectId },
      { type: "issue" as const, companyId, issueId: privateIssue.id, projectId: privateProject.id },
      { type: "project" as const, companyId, projectId: privateProject.id },
    ];
    const actors = [
      { type: "board" as const, userId: memberUserId, source: "session" as const, isInstanceAdmin: false },
      { type: "agent" as const, agentId, companyId },
      { type: "agent" as const, agentId, companyId, onBehalfOfUserId: memberUserId },
      { type: "board" as const, userId, source: "local_implicit" as const, isInstanceAdmin: true },
    ];

    const authz = authorizationService(db);
    for (const actor of actors) {
      await authz.decideReadsForActors([actor], resources);
    }

    const selectSpy = vi.spyOn(db, "select");
    try {
      for (const actor of actors) {
        const [batched] = await authz.decideReadsForActors([actor], resources);
        expect(batched).toHaveLength(resources.length);
        if (actor.isInstanceAdmin) {
          expect(batched![1]!.allowed).toBe(true);
          expect(batched![2]!.allowed).toBe(true);
        } else {
          expect(batched![0]!.allowed).toBe(true);
          expect(batched![1]!.allowed).toBe(false);
          expect(batched![1]!.reason).toBe("deny_issue_private");
          expect(batched![2]!.allowed).toBe(false);
          expect(batched![2]!.reason).toBe("deny_project_private");
        }
      }
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });
});

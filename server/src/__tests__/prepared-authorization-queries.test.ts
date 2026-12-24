import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import express from "express";
import request from "supertest";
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
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentInteractionDenial } from "../services/agent-interaction-policy.js";
import { authorizationReadScope, withFreshAuthorizationReads } from "../services/authorization-read-scope.js";
import {
  authorizationPreparedStatements,
  authorizationService,
  readInstanceAdmin,
} from "../services/authorization.js";
import { resolveActorSourceTrustStateForIssue } from "../services/source-trust.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";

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
    vi.unstubAllEnvs();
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

  it("deduplicates loader queries within one decide() call and avoids uncached select ASTs across privacy, interaction, and source-trust", async () => {
    const [otherAgent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Peer Agent",
        role: "engineer",
        status: "running",
        adapterType: "process",
      })
      .returning();
    const [otherIssue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId,
        title: "Peer Issue",
        status: "todo",
        priority: "medium",
        assigneeAgentId: otherAgent!.id,
      })
      .returning();
    const [privateProject] = await db
      .insert(projects)
      .values({
        companyId,
        name: "Single Decide Private Project",
        status: "in_progress",
        visibility: "private",
      })
      .returning();
    const [privateIssue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId: privateProject!.id,
        title: "Single Decide Private Issue",
        status: "todo",
        priority: "medium",
        visibility: "private",
      })
      .returning();

    const authz = authorizationService(db);
    const agentActor = {
      type: "agent" as const,
      agentId,
      companyId,
      runId,
    };

    const countByTable = (queries: Array<{ query: string }>, table: string) =>
      queries.filter((entry) => new RegExp(`from "${table}" where\\b`, "i").test(entry.query)).length;

    const mutateCapture = await captureClientQueries(db, () =>
      authz.decide({
        actor: agentActor,
        action: "issue:mutate",
        resource: {
          type: "issue",
          companyId,
          issueId: otherIssue!.id,
          projectId,
          assigneeAgentId: otherAgent!.id,
          status: "todo",
        },
      }),
    );
    expect(mutateCapture.result.allowed).toBe(true);
    expect(countByTable(mutateCapture.queries, "heartbeat_runs")).toBe(1);
    expect(countByTable(mutateCapture.queries, "projects")).toBe(1);
    expect(countByTable(mutateCapture.queries, "issues")).toBe(2);
    expect(countByTable(mutateCapture.queries, "agents")).toBe(2);

    const assignCapture = await captureClientQueries(db, () =>
      authz.decide({
        actor: agentActor,
        action: "tasks:assign",
        resource: {
          type: "issue",
          companyId,
          issueId: otherIssue!.id,
          projectId,
          assigneeAgentId: otherAgent!.id,
          status: "todo",
        },
        scope: { projectId, assigneeAgentId: otherAgent!.id },
      }),
    );
    expect(assignCapture.result.allowed).toBe(true);
    expect(countByTable(assignCapture.queries, "heartbeat_runs")).toBe(1);
    expect(countByTable(assignCapture.queries, "projects")).toBe(1);
    expect(countByTable(assignCapture.queries, "issues")).toBe(2);
    expect(countByTable(assignCapture.queries, "agents")).toBe(3);

    const selectSpy = vi.spyOn(db, "select");
    try {
      await authz.decide({
        actor: agentActor,
        action: "issue:read",
        resource: { type: "issue", companyId, issueId: privateIssue!.id, projectId: privateProject!.id },
      });
      await authz.decide({
        actor: agentActor,
        action: "project:read",
        resource: { type: "project", companyId, projectId: privateProject!.id },
      });
      await agentInteractionDenial(db, {
        companyId,
        actorAgentId: agentId,
        operation: "edit",
        issueId: otherIssue!.id,
      });
      await resolveActorSourceTrustStateForIssue({
        db,
        issue: { id: otherIssue!.id, companyId, projectId, executionPolicy: null },
        actor: { actorType: "agent", actorId: agentId, agentId, runId },
      });

      expect(selectSpy).toHaveBeenCalled();
      selectSpy.mockClear();

      const readIssueDecision = await authz.decide({
        actor: agentActor,
        action: "issue:read",
        resource: { type: "issue", companyId, issueId: privateIssue!.id, projectId: privateProject!.id },
      });
      expect(readIssueDecision.allowed).toBe(false);
      expect(readIssueDecision.reason).toBe("deny_issue_private");

      const readProjectDecision = await authz.decide({
        actor: agentActor,
        action: "project:read",
        resource: { type: "project", companyId, projectId: privateProject!.id },
      });
      expect(readProjectDecision.allowed).toBe(false);
      expect(readProjectDecision.reason).toBe("deny_project_private");

      const interaction = await agentInteractionDenial(db, {
        companyId,
        actorAgentId: agentId,
        operation: "edit",
        issueId: otherIssue!.id,
      });
      expect(interaction).toBeNull();

      const sourceTrust = await resolveActorSourceTrustStateForIssue({
        db,
        issue: { id: otherIssue!.id, companyId, projectId, executionPolicy: null },
        actor: { actorType: "agent", actorId: agentId, agentId, runId },
      });
      expect(sourceTrust).toEqual({ kind: "standard", sourceTrust: null });

      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  }, 60_000);

  it("forwards request-verified agent and runPolicy into pre-mutation authorization while bypassing strictly inside withFreshAuthorizationReads and enforcing revocation", async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "prepared-authz-forwarding-secret");
    const scopedCompanyId = randomUUID();
    const scopedAgentId = randomUUID();
    const scopedProjectId = randomUUID();
    const outsideProjectId = randomUUID();
    const scopedIssueId = randomUUID();
    const outsideIssueId = randomUUID();
    const scopedRunId = randomUUID();

    await db.insert(companies).values({
      id: scopedCompanyId,
      name: "Forwarded Authz Co",
      issuePrefix: `FA${Math.floor(Math.random() * 900 + 100)}`,
    });
    await db.insert(agents).values({
      id: scopedAgentId,
      companyId: scopedCompanyId,
      name: "Forwarded Agent",
      role: "engineer",
      status: "running",
      adapterType: "process",
      permissions: {},
      lifecycleHolds: [],
    });
    await db.insert(companyMemberships).values({
      companyId: scopedCompanyId,
      principalType: "agent",
      principalId: scopedAgentId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(projects).values([
      { id: scopedProjectId, companyId: scopedCompanyId, name: "Scoped Project", status: "in_progress" },
      { id: outsideProjectId, companyId: scopedCompanyId, name: "Outside Project", status: "in_progress" },
    ]);
    await db.insert(issues).values([
      {
        id: scopedIssueId,
        companyId: scopedCompanyId,
        projectId: scopedProjectId,
        title: "Scoped Issue",
        status: "in_progress",
        assigneeAgentId: scopedAgentId,
      },
      {
        id: outsideIssueId,
        companyId: scopedCompanyId,
        projectId: outsideProjectId,
        title: "Outside Issue",
        status: "in_progress",
        assigneeAgentId: scopedAgentId,
      },
    ]);
    await db.insert(heartbeatRuns).values({
      id: scopedRunId,
      companyId: scopedCompanyId,
      agentId: scopedAgentId,
      invocationSource: "assignment",
      status: "running",
      issueId: scopedIssueId,
      contextSnapshot: { issueId: scopedIssueId, executionPolicy: null },
    });

    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
    app.use(authorizationReadScope);
    app.get("/check", async (req, res, next) => {
      try {
        const authz = authorizationService(db);
        const first = await authz.decide({
          actor: req.actor,
          action: "issue:read",
          resource: { type: "issue", companyId: scopedCompanyId, issueId: scopedIssueId, projectId: scopedProjectId },
        });
        const second = await authz.decide({
          actor: req.actor,
          action: "issue:read",
          resource: { type: "issue", companyId: scopedCompanyId, issueId: scopedIssueId, projectId: scopedProjectId },
        });
        res.json({ first: first.allowed, second: second.allowed });
      } catch (err) {
        next(err);
      }
    });
    app.post("/mutate", async (req, res, next) => {
      try {
        const targetIssueId = typeof req.body?.issueId === "string" ? req.body.issueId : scopedIssueId;
        const targetProjectId = typeof req.body?.projectId === "string" ? req.body.projectId : scopedProjectId;
        const decision = await authorizationService(db).decide({
          actor: req.actor,
          action: "issue:mutate",
          resource: { type: "issue", companyId: scopedCompanyId, issueId: targetIssueId, projectId: targetProjectId },
        });
        res.json({ allowed: decision.allowed, reason: decision.reason });
      } catch (err) {
        next(err);
      }
    });
    app.post("/reauthorize", async (req, res, next) => {
      try {
        const authz = authorizationService(db);
        const before = await authz.decide({
          actor: req.actor,
          action: "issue:mutate",
          resource: { type: "issue", companyId: scopedCompanyId, issueId: outsideIssueId, projectId: outsideProjectId },
        });
        await db
          .update(agents)
          .set({
            permissions: {
              trustPreset: LOW_TRUST_REVIEW_PRESET,
              authorizationPolicy: {
                trustBoundary: {
                  mode: LOW_TRUST_REVIEW_PRESET,
                  companyId: scopedCompanyId,
                  projectIds: [scopedProjectId],
                },
              },
            },
          })
          .where(eq(agents.id, scopedAgentId));
        const after = await withFreshAuthorizationReads(() =>
          authz.decide({
            actor: req.actor,
            action: "issue:mutate",
            resource: { type: "issue", companyId: scopedCompanyId, issueId: outsideIssueId, projectId: outsideProjectId },
          }),
        );
        res.json({ before: before.allowed, after: after.allowed, afterReason: after.reason });
      } catch (err) {
        next(err);
      }
    });
    app.use(errorHandler);

    const token = createLocalAgentJwt(scopedAgentId, scopedCompanyId, "process", scopedRunId)!;
    const countByTable = (queries: Array<{ query: string }>, table: string) =>
      queries.filter((entry) => new RegExp(`from "${table}" where\\b`, "i").test(entry.query)).length;

    const getCapture = await captureClientQueries(db, () =>
      request(app).get("/check").set("authorization", `Bearer ${token}`).expect(200),
    );
    expect(getCapture.result.body).toEqual({ first: true, second: true });
    expect(countByTable(getCapture.queries, "heartbeat_runs")).toBe(1);
    expect(countByTable(getCapture.queries, "agents")).toBe(1);
    expect(countByTable(getCapture.queries, "issues")).toBe(2);
    expect(countByTable(getCapture.queries, "projects")).toBe(1);

    const postCapture = await captureClientQueries(db, () =>
      request(app)
        .post("/mutate")
        .set("authorization", `Bearer ${token}`)
        .send({ issueId: scopedIssueId, projectId: scopedProjectId })
        .expect(200),
    );
    expect(postCapture.result.body).toMatchObject({ allowed: true });
    expect(countByTable(postCapture.queries, "heartbeat_runs")).toBe(1);
    expect(countByTable(postCapture.queries, "agents")).toBe(2);
    expect(countByTable(postCapture.queries, "issues")).toBe(2);
    expect(countByTable(postCapture.queries, "projects")).toBe(1);

    const reauthRes = await request(app)
      .post("/reauthorize")
      .set("authorization", `Bearer ${token}`)
      .expect(200);
    expect(reauthRes.body).toEqual({
      before: true,
      after: false,
      afterReason: "deny_low_trust_boundary",
    });

    const nextReqOutside = await request(app)
      .post("/mutate")
      .set("authorization", `Bearer ${token}`)
      .send({ issueId: outsideIssueId, projectId: outsideProjectId })
      .expect(200);
    expect(nextReqOutside.body).toEqual({
      allowed: false,
      reason: "deny_low_trust_boundary",
    });

    const nextReqInside = await request(app)
      .post("/mutate")
      .set("authorization", `Bearer ${token}`)
      .send({ issueId: scopedIssueId, projectId: scopedProjectId })
      .expect(200);
    expect(nextReqInside.body).toMatchObject({ allowed: true });

    await db.update(agents).set({ lifecycleHolds: ["setup"] }).where(eq(agents.id, scopedAgentId));
    await request(app).post("/mutate").set("authorization", `Bearer ${token}`).send({}).expect(401);

    await db.update(agents).set({ lifecycleHolds: [], status: "terminated" }).where(eq(agents.id, scopedAgentId));
    await request(app).post("/mutate").set("authorization", `Bearer ${token}`).send({}).expect(401);
  }, 60_000);

  it("enforces forwarded run executionPolicy in decide() with one heartbeat_runs query and refreshes inside withFreshAuthorizationReads", async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "prepared-authz-forwarding-secret");
    const policyCompanyId = randomUUID();
    const policyAgentId = randomUUID();
    const scopedProjectId = randomUUID();
    const outsideProjectId = randomUUID();
    const scopedIssueId = randomUUID();
    const outsideIssueId = randomUUID();
    const policyRunId = randomUUID();
    const restrictedExecutionPolicy = {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
      authorizationPolicy: {
        trustBoundary: {
          mode: LOW_TRUST_REVIEW_PRESET,
          companyId: policyCompanyId,
          projectIds: [scopedProjectId],
        },
      },
    };

    await db.insert(companies).values({
      id: policyCompanyId,
      name: "Run Policy Authz Co",
      issuePrefix: `RP${Math.floor(Math.random() * 900 + 100)}`,
    });
    await db.insert(agents).values({
      id: policyAgentId,
      companyId: policyCompanyId,
      name: "Policy Agent",
      role: "engineer",
      status: "running",
      adapterType: "process",
      permissions: {},
      lifecycleHolds: [],
    });
    await db.insert(companyMemberships).values({
      companyId: policyCompanyId,
      principalType: "agent",
      principalId: policyAgentId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(projects).values([
      { id: scopedProjectId, companyId: policyCompanyId, name: "Policy Scoped Project", status: "in_progress" },
      { id: outsideProjectId, companyId: policyCompanyId, name: "Policy Outside Project", status: "in_progress" },
    ]);
    await db.insert(issues).values([
      {
        id: scopedIssueId,
        companyId: policyCompanyId,
        projectId: scopedProjectId,
        title: "Policy Scoped Issue",
        status: "in_progress",
        assigneeAgentId: policyAgentId,
      },
      {
        id: outsideIssueId,
        companyId: policyCompanyId,
        projectId: outsideProjectId,
        title: "Policy Outside Issue",
        status: "in_progress",
        assigneeAgentId: policyAgentId,
      },
    ]);
    await db.insert(heartbeatRuns).values({
      id: policyRunId,
      companyId: policyCompanyId,
      agentId: policyAgentId,
      invocationSource: "assignment",
      status: "running",
      issueId: scopedIssueId,
      contextSnapshot: { issueId: scopedIssueId, executionPolicy: restrictedExecutionPolicy },
    });

    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
    app.use(authorizationReadScope);
    app.post("/policy-check", async (req, res, next) => {
      try {
        const authz = authorizationService(db);
        const outside = await authz.decide({
          actor: req.actor,
          action: "issue:mutate",
          resource: { type: "issue", companyId: policyCompanyId, issueId: outsideIssueId, projectId: outsideProjectId },
        });
        const scoped = await authz.decide({
          actor: req.actor,
          action: "issue:mutate",
          resource: { type: "issue", companyId: policyCompanyId, issueId: scopedIssueId, projectId: scopedProjectId },
        });
        const [batchOutside] = await authz.decideReads(req.actor, [
          { type: "issue", companyId: policyCompanyId, issueId: outsideIssueId, projectId: outsideProjectId },
        ]);
        res.json({
          outsideAllowed: outside.allowed,
          outsideReason: outside.reason,
          scopedAllowed: scoped.allowed,
          batchOutsideAllowed: batchOutside?.allowed,
          batchOutsideReason: batchOutside?.reason,
        });
      } catch (err) {
        next(err);
      }
    });
    app.post("/policy-refresh", async (req, res, next) => {
      try {
        const authz = authorizationService(db);
        const nextExecutionPolicy = req.body?.executionPolicy ?? null;
        const before = await authz.decide({
          actor: req.actor,
          action: "issue:mutate",
          resource: { type: "issue", companyId: policyCompanyId, issueId: outsideIssueId, projectId: outsideProjectId },
        });
        await db
          .update(heartbeatRuns)
          .set({ contextSnapshot: { issueId: scopedIssueId, executionPolicy: nextExecutionPolicy } })
          .where(eq(heartbeatRuns.id, policyRunId));
        const after = await withFreshAuthorizationReads(() =>
          authz.decide({
            actor: req.actor,
            action: "issue:mutate",
            resource: { type: "issue", companyId: policyCompanyId, issueId: outsideIssueId, projectId: outsideProjectId },
          }),
        );
        res.json({
          beforeAllowed: before.allowed,
          beforeReason: before.reason,
          afterAllowed: after.allowed,
          afterReason: after.reason,
        });
      } catch (err) {
        next(err);
      }
    });
    app.use(errorHandler);

    const token = createLocalAgentJwt(policyAgentId, policyCompanyId, "process", policyRunId)!;
    const meter = meterDatabaseStatements(db, temporary!.connectionString);
    try {
      const before = meter.read();
      meter.startLog();
      const checkRes = await request(app)
        .post("/policy-check")
        .set("authorization", `Bearer ${token}`)
        .expect(200);
      const after = meter.read();
      const statements = meter.stopLog();

      expect(checkRes.body).toEqual({
        outsideAllowed: false,
        outsideReason: "deny_low_trust_boundary",
        scopedAllowed: true,
        batchOutsideAllowed: false,
        batchOutsideReason: "deny_low_trust_boundary",
      });
      expect(after.statements - before.statements).toBeGreaterThan(0);
      expect(after.waits - before.waits).toBeGreaterThan(0);
      expect(statements.filter((entry) => /from "heartbeat_runs" where\b/i.test(entry.sql))).toHaveLength(1);
    } finally {
      meter.uninstall();
    }

    const relaxRes = await request(app)
      .post("/policy-refresh")
      .set("authorization", `Bearer ${token}`)
      .send({ executionPolicy: null })
      .expect(200);
    expect(relaxRes.body).toMatchObject({
      beforeAllowed: false,
      beforeReason: "deny_low_trust_boundary",
      afterAllowed: true,
    });

    const tightenRes = await request(app)
      .post("/policy-refresh")
      .set("authorization", `Bearer ${token}`)
      .send({ executionPolicy: restrictedExecutionPolicy })
      .expect(200);
    expect(tightenRes.body).toMatchObject({
      beforeAllowed: true,
      afterAllowed: false,
      afterReason: "deny_low_trust_boundary",
    });
  }, 60_000);
});

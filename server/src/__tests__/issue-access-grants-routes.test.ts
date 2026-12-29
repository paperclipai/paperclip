import { createHash, randomUUID } from "node:crypto";
import express from "express";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentApiKeys,
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAccessGrants,
  issueComments,
  issueReferenceMentions,
  issueRelations,
  issueWorkProducts,
  issues,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import { actorMiddleware } from "../middleware/auth.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({
  queueIssueAssignmentWakeup: vi.fn(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

function boardActor(companyId: string, userId: string): Express.Request["actor"] {
  return {
    type: "board",
    userId,
    companyIds: [companyId],
    source: "session",
    isInstanceAdmin: false,
  };
}

function agentActor(companyId: string, agentId: string): Express.Request["actor"] {
  return { type: "agent", agentId, companyId, source: "agent_jwt" };
}

async function createApp(db: Db, actor?: Express.Request["actor"]) {
  const { issueRoutes } = await import("../routes/issues.js");
  const { projectRoutes } = await import("../routes/projects.js");
  const app = express();
  app.use(express.json());
  app.use(actor ? (req, _res, next) => {
    req.actor = actor;
    next();
  } : actorMiddleware(db, { deploymentMode: "authenticated" }));
  app.use("/api", issueRoutes(db, {} as any));
  app.use("/api", projectRoutes(db));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error" });
  });
  return app;
}

describeEmbeddedPostgres("issue access grant and locked edge routes", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-access-grants-");
    db = createDb(tempDb.connectionString);
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    // Load the current route dependency graph during setup, outside assertion timeouts.
    await Promise.all([import("../routes/issues.js"), import("../routes/projects.js")]);
  }, 120_000);

  afterEach(async () => {
    await db.delete(issueReferenceMentions);
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(issueAccessGrants);
    await db.delete(issueWorkProducts);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projectAccessMembers);
    await db.delete(projects);
    await db.delete(agentWakeupRequests);
    await db.delete(agentApiKeys);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
    await tempDb?.cleanup();
  });

  async function seedFixture() {
    const companyId = randomUUID();
    const ownerId = `owner-${randomUUID()}`;
    const adminId = `admin-${randomUUID()}`;
    const memberId = `member-${randomUUID()}`;
    const sharedUserId = `shared-${randomUUID()}`;
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: "Private issue grants",
      issuePrefix: `P${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values([
      { id: ownerId, name: "Olivia Owner", email: `${ownerId}@example.test`, createdAt: now, updatedAt: now },
      { id: adminId, name: "Ada Admin", email: `${adminId}@example.test`, createdAt: now, updatedAt: now },
      { id: memberId, name: "Nora Nonreader", email: `${memberId}@example.test`, createdAt: now, updatedAt: now },
      {
        id: sharedUserId,
        name: "Uma User",
        email: `${sharedUserId}@example.test`,
        image: "https://example.test/uma.png",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(companyMemberships).values([ownerId, adminId, memberId, sharedUserId].map((principalId) => ({
      companyId,
      principalType: "user",
      principalId,
      status: "active",
      membershipRole: principalId === ownerId ? "owner" : principalId === adminId ? "admin" : "operator",
    })));
    const [assignedAgent, sharedAgent] = await db.insert(agents).values([
      {
        companyId,
        name: "Assigned Agent",
        role: "engineer",
        status: "active",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        companyId,
        name: "Private Helper",
        role: "engineer",
        status: "active",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {
          authorizationPolicy: {
            agentVisibility: { mode: "private", hiddenFromDefaultDirectory: true },
          },
        },
      },
    ]).returning();
    const privateProject = await db.insert(projects).values({
      companyId,
      name: "Secret launch project",
      visibility: "private",
      status: "planned",
    }).returning().then((rows) => rows[0]!);
    const privateIssueId = randomUUID();
    await db.insert(issues).values({
      id: privateIssueId,
      companyId,
      identifier: "PRV-1",
      title: "Confidential root",
      status: "backlog",
      priority: "medium",
      projectId: privateProject.id,
      visibility: "private",
      privacyRootIssueId: privateIssueId,
      responsibleUserId: ownerId,
      createdByUserId: ownerId,
    });
    const privateChild = await db.insert(issues).values({
      companyId,
      parentId: privateIssueId,
      identifier: "PRV-1A",
      title: "Confidential child",
      status: "backlog",
      priority: "medium",
      projectId: privateProject.id,
      visibility: "private",
      privacyRootIssueId: privateIssueId,
      responsibleUserId: ownerId,
      createdByUserId: ownerId,
    }).returning().then((rows) => rows[0]!);
    const openIssue = await db.insert(issues).values({
      companyId,
      identifier: "PRV-2",
      title: "Open issue",
      status: "todo",
      priority: "medium",
      createdByUserId: ownerId,
    }).returning().then((rows) => rows[0]!);
    return {
      companyId,
      ownerId,
      adminId,
      memberId,
      sharedUserId,
      assignedAgent: assignedAgent!,
      sharedAgent: sharedAgent!,
      privateProject,
      privateIssueId,
      privateChild,
      openIssue,
    };
  }

  it("batches current PR work products with the same issue access as individual reads", async () => {
    const fixture = await seedFixture();
    const [otherCompany] = await db.insert(companies).values({
      name: "Other company",
      issuePrefix: "OTH",
    }).returning();
    const [otherIssue] = await db.insert(issues).values({
      companyId: otherCompany!.id,
      title: "Another company's task",
      identifier: "OTH-1",
      status: "todo",
      priority: "medium",
    }).returning();
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({
      companyId: fixture.companyId,
      agentId: fixture.sharedAgent.id,
      responsibleUserId: fixture.ownerId,
      name: "PR discovery test",
      keyHash: createHash("sha256").update(token).digest("hex"),
    });
    const app = request(await createApp(db));
    const get = (path: string) => app.get(path).set("Authorization", `Bearer ${token}`);
    const extraIssue = await db.insert(issues).values({
      companyId: fixture.companyId,
      title: "Another open task",
      identifier: "PRV-3",
      status: "todo",
      priority: "medium",
    }).returning().then(([row]) => row!);
    const product = {
      type: "pull_request",
      provider: "github",
      title: "Follow-up PR",
      status: "active",
      url: "https://github.com/example/repo/pull/1",
    };
    await db.insert(issueWorkProducts).values([
      { ...product, companyId: fixture.companyId, issueId: fixture.openIssue.id },
      { ...product, companyId: fixture.companyId, issueId: fixture.privateIssueId },
      { ...product, companyId: otherCompany!.id, issueId: otherIssue!.id },
      { ...product, companyId: fixture.companyId, issueId: extraIssue.id, type: "branch" },
    ]);
    const issueIds = [
      fixture.openIssue.id,
      extraIssue.id,
      fixture.privateIssueId,
      otherIssue!.id,
      randomUUID(),
      fixture.openIssue.id,
    ].join(",");
    const batchPath = `/api/companies/${fixture.companyId}/issues/pull-request-work-products`;
    const readBatch = () => get(batchPath).query({ issueIds }).expect(200);
    const readProducts = (id: string) => get(`/api/issues/${id}/work-products`);
    const countProductQueries = (queries: { query: string }[]) =>
      queries.filter(({ query }) => /from "issue_work_products"/i.test(query)).length;

    const baseline = await captureClientQueries(db, async () => {
      const populated = await readProducts(fixture.openIssue.id).expect(200);
      const empty = await readProducts(extraIssue.id).expect(200);
      return {
        [fixture.openIssue.id]: populated.body,
        [extraIssue.id]: empty.body.filter((row: { type: string }) => row.type === "pull_request"),
      };
    });
    expect(countProductQueries(baseline.queries)).toBe(2);
    await readProducts(fixture.privateIssueId).expect(404);
    const batch = await captureClientQueries(db, readBatch);
    expect(countProductQueries(batch.queries)).toBe(1);
    expect(batch.result.body).toEqual({ workProductsByIssueId: baseline.result });
    expect(batch.result.headers["cache-control"]).toBe("private, no-store");

    const [grant] = await db.insert(issueAccessGrants).values({
      issueId: fixture.privateIssueId,
      subjectType: "agent",
      subjectId: fixture.sharedAgent.id,
      source: "explicit",
      grantedByUserId: fixture.ownerId,
    }).returning();
    const [newProduct] = await db.insert(issueWorkProducts).values({
      ...product,
      companyId: fixture.companyId,
      issueId: extraIssue.id,
      url: "https://github.com/example/repo/pull/2",
    }).returning();
    const privateProducts = await readProducts(fixture.privateIssueId).expect(200);
    const newProducts = await readProducts(extraIssue.id).expect(200);
    const updated = {
      ...baseline.result,
      [extraIssue.id]: newProducts.body.filter((row: { type: string }) => row.type === "pull_request"),
    };
    expect((await readBatch()).body).toEqual({
      workProductsByIssueId: { ...updated, [fixture.privateIssueId]: privateProducts.body },
    });

    await db.update(issueAccessGrants).set({ revokedAt: new Date() }).where(eq(issueAccessGrants.id, grant!.id));
    const newUrl = "https://github.com/example/repo/pull/3";
    await db.update(issueWorkProducts).set({ url: newUrl }).where(eq(issueWorkProducts.id, newProduct!.id));
    await readProducts(fixture.privateIssueId).expect(404);
    expect((await readBatch()).body).toEqual({
      workProductsByIssueId: {
        ...updated,
        [extraIssue.id]: [{ ...updated[extraIssue.id][0], url: newUrl }],
      },
    });
    await app.get(batchPath).query({ issueIds }).expect(401);
    await get(batchPath).query({ issueIds: "not-a-uuid" }).expect(400);
    await get(batchPath).query({ issueIds: Array.from({ length: 101 }, () => randomUUID()).join(",") }).expect(400);
    await get(`/api/companies/${otherCompany!.id}/issues/pull-request-work-products`)
      .query({ issueIds: otherIssue!.id }).expect(403);
  }, 20_000);

  it("protects personal dashboard conversations from break-glass and title writes by teammates", async () => {
    const fixture = await seedFixture();
    const issueId = fixture.privateIssueId;
    await db.update(issues).set({
      originKind: "responsibility_dashboard",
      originId: fixture.ownerId,
      projectId: null,
    }).where(eq(issues.id, issueId));
    const owner = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));
    const admin = await createApp(db, boardActor(fixture.companyId, fixture.adminId));
    const member = await createApp(db, boardActor(fixture.companyId, fixture.memberId));

    await request(admin).get(`/api/issues/${issueId}?breakGlass=true&view=core`).expect(404);
    await request(member).put(`/api/issues/${issueId}/title`).send({ title: "Another title" }).expect(404);
    await request(member).put(`/api/issues/${issueId}/title`).send({
      title: "Another title", onlyIfProvisional: true,
    }).expect(404);
    await request(admin).post(`/api/issues/${issueId}/admin/force-release`).expect(404);
    const original = await request(owner).get(`/api/issues/${issueId}?view=core`).expect(200);
    expect(original.body.title).toBe("Confidential root");
    const renamed = await request(owner).put(`/api/issues/${issueId}/title`).send({ title: "My dashboard" }).expect(200);
    expect(renamed.body.title).toBe("My dashboard");
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "issue.break_glass_read"))).toEqual([]);
  });

  it("requires explicit owner/admin break-glass and records both audit evidence and an owner-visible notice", async () => {
    const fixture = await seedFixture();
    const adminApp = await createApp(db, boardActor(fixture.companyId, fixture.adminId));
    const memberApp = await createApp(db, boardActor(fixture.companyId, fixture.memberId));

    await request(adminApp).get(`/api/issues/${fixture.privateIssueId}`).expect(404);
    await request(memberApp).get(`/api/issues/${fixture.privateIssueId}?breakGlass=true`).expect(404);

    const accessed = await request(adminApp)
      .get(`/api/issues/${fixture.privateIssueId}?breakGlass=true`);
    expect(accessed.status, JSON.stringify(accessed.body)).toBe(200);
    expect(accessed.body.id).toBe(fixture.privateIssueId);

    const auditRows = await db.select().from(activityLog);
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "issue.break_glass_read",
        actorType: "user",
        actorId: fixture.adminId,
        entityType: "issue",
        entityId: fixture.privateIssueId,
      }),
    ]));
    const notices = await db.select().from(issueComments);
    expect(notices).toEqual([
      expect.objectContaining({
        issueId: fixture.privateIssueId,
        authorType: "system",
        presentation: expect.objectContaining({
          kind: "system_notice",
          title: "Break-glass access used",
          tone: "warning",
        }),
      }),
    ]);
  }, 20_000);

  it("blocks silent bypass for cloud_tenant owners with isInstanceAdmin while preserving audited break-glass", async () => {
    const fixture = await seedFixture();
    const cloudOwnerAdminApp = await createApp(db, {
      type: "board",
      userId: fixture.adminId,
      companyIds: [fixture.companyId],
      source: "cloud_tenant",
      isInstanceAdmin: true,
    });

    // Private issue and private project are hidden without explicit break-glass.
    await request(cloudOwnerAdminApp).get(`/api/issues/${fixture.privateIssueId}`).expect(404);
    await request(cloudOwnerAdminApp).get(`/api/projects/${fixture.privateProject.id}`).expect(404);
    const listedIssues = await request(cloudOwnerAdminApp)
      .get(`/api/companies/${fixture.companyId}/issues`)
      .expect(200);
    expect(listedIssues.body.map((issue: { id: string }) => issue.id)).not.toContain(fixture.privateIssueId);
    const listedProjects = await request(cloudOwnerAdminApp)
      .get(`/api/companies/${fixture.companyId}/projects`)
      .expect(200);
    expect(listedProjects.body.map((project: { id: string }) => project.id)).not.toContain(fixture.privateProject.id);

    // Explicit break-glass still works for company owners/admins and writes audit + notice.
    const accessed = await request(cloudOwnerAdminApp)
      .get(`/api/issues/${fixture.privateIssueId}?breakGlass=true`);
    expect(accessed.status, JSON.stringify(accessed.body)).toBe(200);
    expect(accessed.body.id).toBe(fixture.privateIssueId);

    const auditRows = await db.select().from(activityLog);
    expect(auditRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "issue.break_glass_read",
        actorType: "user",
        actorId: fixture.adminId,
        entityType: "issue",
        entityId: fixture.privateIssueId,
      }),
    ]));
  }, 20_000);

  it("auto-grants child-subtree access on assignment and keeps it sticky until revoke", async () => {
    const fixture = await seedFixture();
    const ownerApp = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));

    const assigned = await request(ownerApp)
      .patch(`/api/issues/${fixture.privateChild.id}`)
      .send({ assigneeAgentId: fixture.assignedAgent.id });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);

    await request(ownerApp)
      .patch(`/api/issues/${fixture.privateChild.id}`)
      .send({ assigneeAgentId: fixture.assignedAgent.id })
      .expect(200);
    await request(ownerApp)
      .patch(`/api/issues/${fixture.privateChild.id}`)
      .send({ assigneeAgentId: null })
      .expect(200);
    const unassignedIssue = await db.select().from(issues).then((rows) => rows.find((row) => row.id === fixture.privateChild.id));
    expect(unassignedIssue?.assigneeAgentId).toBeNull();

    const grants = await db.select().from(issueAccessGrants);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      issueId: fixture.privateChild.id,
      subjectType: "agent",
      subjectId: fixture.assignedAgent.id,
      source: "assignment",
      grantedByUserId: fixture.ownerId,
      revokedAt: null,
    });

    const readableBeforeRevoke = await request(await createApp(
      db,
      agentActor(fixture.companyId, fixture.assignedAgent.id),
    )).get(`/api/issues/${fixture.privateChild.id}`);
    expect(readableBeforeRevoke.status).toBe(200);

    await request(ownerApp)
      .post(`/api/issues/${fixture.privateChild.id}/access-grants/${grants[0]!.id}/revoke`)
      .send({})
      .expect(200);
    const deniedAfterRevoke = await request(await createApp(
      db,
      agentActor(fixture.companyId, fixture.assignedAgent.id),
    )).get(`/api/issues/${fixture.privateChild.id}`);
    expect(deniedAfterRevoke.status).toBe(404);
    expect(deniedAfterRevoke.body.error).toBe("Issue not found");
    // A private task and a missing one must give an agent the same final answer.
    const missing = await request(await createApp(
      db,
      agentActor(fixture.companyId, fixture.assignedAgent.id),
    )).get(`/api/issues/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(deniedAfterRevoke.body).toEqual(missing.body);
    expect(deniedAfterRevoke.body.code).toBe("issue_not_visible");
  }, 20_000);

  it("creates and enriches explicit grants idempotently while rejecting unauthorized and open shares", async () => {
    const fixture = await seedFixture();
    const ownerApp = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));
    const nonreaderApp = await createApp(db, boardActor(fixture.companyId, fixture.memberId));

    await request(nonreaderApp)
      .post(`/api/issues/${fixture.privateIssueId}/access-grants`)
      .send({ subjectType: "agent", subjectId: fixture.sharedAgent.id })
      .expect(404);
    await request(nonreaderApp)
      .patch(`/api/issues/${fixture.privateIssueId}`)
      .send({ assigneeAgentId: fixture.assignedAgent.id })
      .expect(404);
    const openShare = await request(ownerApp)
      .post(`/api/issues/${fixture.openIssue.id}/access-grants`)
      .send({ subjectType: "agent", subjectId: fixture.sharedAgent.id });
    expect(openShare.status).toBe(409);
    expect(openShare.body.error).toContain("Open issues");

    const first = await request(ownerApp)
      .post(`/api/issues/${fixture.privateIssueId}/access-grants`)
      .send({ subjectType: "agent", subjectId: fixture.sharedAgent.id });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({
      issueId: fixture.privateIssueId,
      source: "explicit",
      subjectDisplayName: "Private Helper",
      subjectInitials: "PH",
      subjectAvatarUrl: null,
      agentVisibility: "private",
    });
    const duplicate = await request(ownerApp)
      .post(`/api/issues/${fixture.privateIssueId}/access-grants`)
      .send({ subjectType: "agent", subjectId: fixture.sharedAgent.id });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.id).toBe(first.body.id);

    await request(ownerApp)
      .post(`/api/issues/${fixture.privateIssueId}/access-grants`)
      .send({ subjectType: "user", subjectId: fixture.sharedUserId })
      .expect(201);
    const listed = await request(ownerApp).get(`/api/issues/${fixture.privateIssueId}/access-grants`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body).toEqual(expect.arrayContaining([
      expect.objectContaining({
        subjectId: fixture.sharedUserId,
        subjectDisplayName: "Uma User",
        subjectAvatarUrl: "https://example.test/uma.png",
        subjectInitials: "UU",
        agentVisibility: null,
      }),
    ]));
    expect(await db.select().from(issueAccessGrants)).toHaveLength(2);
    const createdActivities = await db.select().from(activityLog);
    expect(createdActivities.filter((row) => row.action === "issue_access_grant.created")).toHaveLength(2);
  }, 20_000);

  it("keeps private project metadata hidden from user and agent issue grantees", async () => {
    const fixture = await seedFixture();
    await db.insert(issueAccessGrants).values([
      {
        issueId: fixture.privateIssueId,
        subjectType: "user",
        subjectId: fixture.sharedUserId,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
      {
        issueId: fixture.privateIssueId,
        subjectType: "agent",
        subjectId: fixture.sharedAgent.id,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
    ]);

    const granteeApps = [
      await createApp(db, boardActor(fixture.companyId, fixture.sharedUserId)),
      await createApp(db, agentActor(fixture.companyId, fixture.sharedAgent.id)),
    ];

    for (const app of granteeApps) {
      const detail = await request(app).get(`/api/issues/${fixture.privateIssueId}`);
      expect(detail.status, JSON.stringify(detail.body)).toBe(200);
      expect(detail.body.projectId).toBe(fixture.privateProject.id);
      expect(detail.body.project).toBeNull();

      const heartbeatContext = await request(app)
        .get(`/api/issues/${fixture.privateIssueId}/heartbeat-context`);
      expect(heartbeatContext.status, JSON.stringify(heartbeatContext.body)).toBe(200);
      expect(heartbeatContext.body.issue.projectId).toBe(fixture.privateProject.id);
      expect(heartbeatContext.body.project).toBeNull();

      await request(app).get(`/api/projects/${fixture.privateProject.id}`).expect(404);

      const projectList = await request(app)
        .get(`/api/companies/${fixture.companyId}/projects`);
      expect(projectList.status, JSON.stringify(projectList.body)).toBe(200);
      expect(projectList.body.map((project: { id: string }) => project.id))
        .not.toContain(fixture.privateProject.id);

      const projectSearch = await request(app)
        .get(`/api/companies/${fixture.companyId}/search?q=Secret%20launch&scope=projects`);
      expect(projectSearch.status, JSON.stringify(projectSearch.body)).toBe(200);
      expect(projectSearch.body.results.map((project: { id: string }) => project.id))
        .not.toContain(fixture.privateProject.id);
    }
  }, 20_000);

  it("returns exact locked stubs only through visible blocker and mention edges", async () => {
    const fixture = await seedFixture();
    const visibleIssue = await db.insert(issues).values({
      companyId: fixture.companyId,
      identifier: "PRV-3",
      title: "Visible coordination issue",
      description: "Depends on PRV-1",
      status: "blocked",
      priority: "medium",
      createdByUserId: fixture.memberId,
    }).returning().then((rows) => rows[0]!);
    await db.insert(issueRelations).values({
      companyId: fixture.companyId,
      issueId: fixture.privateIssueId,
      relatedIssueId: visibleIssue.id,
      type: "blocks",
    });
    await db.insert(issueReferenceMentions).values({
      companyId: fixture.companyId,
      sourceIssueId: visibleIssue.id,
      targetIssueId: fixture.privateIssueId,
      sourceKind: "description",
      sourceRecordId: null,
      documentKey: null,
      matchedText: "PRV-1",
    });

    const app = await createApp(db, boardActor(fixture.companyId, fixture.memberId));
    const detail = await request(app).get(`/api/issues/${visibleIssue.id}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    const expectedStub = { id: fixture.privateIssueId, identifier: "PRV-1", locked: true };
    expect(detail.body.blockedBy).toEqual([expectedStub]);
    expect(detail.body.relatedWork.outbound[0].issue).toEqual(expectedStub);
    expect(JSON.stringify(detail.body)).not.toContain("Confidential root");

    const direct = await request(app).get(`/api/issues/${fixture.privateIssueId}`);
    expect(direct.status).toBe(404);

    const list = await request(app)
      .get(`/api/companies/${fixture.companyId}/issues?includeBlockedBy=true`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.map((row: { id: string }) => row.id)).not.toContain(fixture.privateIssueId);
    const visibleRow = list.body.find((row: { id: string }) => row.id === visibleIssue.id);
    expect(visibleRow.blockedBy).toEqual([expectedStub]);

    const search = await request(app)
      .get(`/api/companies/${fixture.companyId}/search?q=Confidential%20root&scope=issues`);
    expect(search.status).toBe(200);
    expect(search.body.results.map((row: { id: string }) => row.id)).not.toContain(fixture.privateIssueId);
  }, 20_000);
});

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { eq, sql } from "drizzle-orm";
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
  documentAnnotationComments,
  documentAnnotationThreads,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueAccessGrants,
  issueComments,
  issueDocuments,
  issueReferenceMentions,
  issueRelations,
  issues,
  issueWorkProducts,
  projectAccessMembers,
  projects,
  recordDatabasePermissions,
  recordDatabases,
  recordIssueLinks,
  records,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE } from "../services/low-trust-privacy.js";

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
    memberships: [
      {
        companyId,
        membershipRole: "owner",
        status: "active",
      },
    ],
    source: "session",
    isInstanceAdmin: false,
  };
}

function agentActor(
  companyId: string,
  agentId: string,
  runId?: string,
): Express.Request["actor"] {
  return {
    type: "agent",
    agentId,
    companyId,
    ...(runId ? { runId } : {}),
    source: "agent_jwt",
  };
}

function extractErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record.code === "string") return record.code;
  if (record.details && typeof record.details === "object") {
    const details = record.details as Record<string, unknown>;
    if (typeof details.code === "string") return details.code;
  }
  return undefined;
}

function expectLowTrustWriteBlocked(res: request.Response) {
  expect(res.status, JSON.stringify(res.body)).toBe(403);
  expect(extractErrorCode(res.body), JSON.stringify(res.body)).toBe(
    LOW_TRUST_MIXED_TRUST_WRITE_BLOCKED_CODE,
  );
}

async function createApp(db: Db, actor: Express.Request["actor"]) {
  const [{ issueRoutes }, { projectRoutes }, { headlessChannelsSchemasRoutes }] = await Promise.all([
    import("../routes/issues.js"),
    import("../routes/projects.js"),
    import("../routes/headless-channels-schemas.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", issueRoutes(db, {} as any));
  app.use("/api", projectRoutes(db));
  app.use("/api", headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("low-trust task privacy enforcement (PAP-14483)", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-low-trust-task-privacy-");
    db = createDb(tempDb.connectionString);
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    await Promise.all([
      import("../routes/issues.js"),
      import("../routes/projects.js"),
      import("../routes/headless-channels-schemas.js"),
    ]);
  }, 120_000);

  afterEach(async () => {
    await db.delete(recordIssueLinks);
    await db.delete(recordDatabasePermissions);
    await db.delete(records);
    await db.delete(recordDatabases);
    await db.delete(issueReferenceMentions);
    await db.delete(documentAnnotationComments);
    await db.delete(documentAnnotationThreads);
    await db.delete(issueWorkProducts);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(issueAccessGrants);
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
    const now = new Date();
    const prefix = `LT${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Low-Trust Privacy Co",
      issuePrefix: prefix,
      defaultResponsibleUserId: ownerId,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: ownerId,
      name: "CEO Owner",
      email: `${ownerId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: ownerId,
      status: "active",
      membershipRole: "owner",
    });

    const [openProject] = await db
      .insert(projects)
      .values({
        companyId,
        name: "Open Product",
        visibility: "open",
        status: "in_progress",
      })
      .returning();

    const [privateProject] = await db
      .insert(projects)
      .values({
        companyId,
        name: "CEO Private EA Project",
        visibility: "private",
        status: "in_progress",
      })
      .returning();

    const lowTrustAId = randomUUID();
    const lowTrustBId = randomUUID();
    const makeLowTrustPermissions = () => ({
      trustPreset: LOW_TRUST_REVIEW_PRESET,
      authorizationPolicy: {
        trustBoundary: {
          mode: LOW_TRUST_REVIEW_PRESET,
          companyId,
          projectIds: [openProject!.id, privateProject!.id],
          allowedAgentIds: [lowTrustAId, lowTrustBId],
        },
      },
    });

    const [lowTrustA, lowTrustB, standardAgent] = await db
      .insert(agents)
      .values([
        {
          id: lowTrustAId,
          companyId,
          name: "PR Review Bot A",
          role: "engineer",
          status: "active",
          adapterType: "process",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: makeLowTrustPermissions(),
        },
        {
          id: lowTrustBId,
          companyId,
          name: "PR Review Bot B",
          role: "engineer",
          status: "active",
          adapterType: "process",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: makeLowTrustPermissions(),
        },
        {
          companyId,
          name: "Standard Engineer",
          role: "engineer",
          status: "active",
          adapterType: "process",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
      ])
      .returning();

    const [openIssue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId: openProject!.id,
        identifier: `${prefix}-1`,
        issueNumber: 1,
        title: "Open feature task",
        description: "Company-open task",
        status: "todo",
        priority: "medium",
        visibility: "open",
        responsibleUserId: ownerId,
        createdByUserId: ownerId,
      })
      .returning();

    return {
      companyId,
      ownerId,
      prefix,
      openProject: openProject!,
      privateProject: privateProject!,
      lowTrustA: lowTrustA!,
      lowTrustB: lowTrustB!,
      standardAgent: standardAgent!,
      openIssue: openIssue!,
    };
  }

  async function seedRun(
    fixture: Awaited<ReturnType<typeof seedFixture>>,
    agentId: string,
    issueId?: string,
  ) {
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId,
        responsibleUserId: fixture.ownerId,
        status: "running",
        ...(issueId ? { scopeKind: "issue" as const, issueId, contextSnapshot: { issueId } } : {}),
      })
      .returning();
    return run!;
  }

  async function seedPrivateTask(
    fixture: Awaited<ReturnType<typeof seedFixture>>,
    overrides: Partial<typeof issues.$inferInsert> = {},
  ) {
    const id = overrides.id ?? randomUUID();
    const [row] = await db
      .insert(issues)
      .values({
        id,
        companyId: fixture.companyId,
        projectId: overrides.projectId ?? fixture.openProject.id,
        title: "Private untrusted task",
        description: "Sensitive untrusted payload",
        status: "in_progress",
        priority: "medium",
        visibility: "private",
        privacyRootIssueId: overrides.privacyRootIssueId ?? id,
        responsibleUserId: fixture.ownerId,
        createdByUserId: fixture.ownerId,
        ...overrides,
      })
      .returning();
    return row!;
  }

  it("U1: forces low-trust created tasks private, hides them from standard-trust agents, and auto-unassigns + blocks writes upon sharing", async () => {
    const fixture = await seedFixture();
    const botRun = await seedRun(fixture, fixture.lowTrustA.id);
    const botApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id, botRun.id));
    const stdApp = await createApp(db, agentActor(fixture.companyId, fixture.standardAgent.id));
    const ownerApp = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));

    // Low-trust bot creates task without specifying visibility -> forced private
    const created = await request(botApp)
      .post(`/api/companies/${fixture.companyId}/issues`)
      .send({
        title: "External PR #999 triage secret-canary-u1",
        description: "Untrusted PR body canary-u1",
        projectId: fixture.openProject.id,
        assigneeAgentId: fixture.lowTrustA.id,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.visibility).toBe("private");
    const taskId = created.body.id as string;

    // Standard-trust agent gets 404 on direct read & zero list/search metadata
    await request(stdApp).get(`/api/issues/${taskId}`).expect(404);
    const stdList = await request(stdApp)
      .get(`/api/companies/${fixture.companyId}/issues`)
      .expect(200);
    expect(stdList.body.map((row: { id: string }) => row.id)).not.toContain(taskId);
    expect(JSON.stringify(stdList.body)).not.toContain("secret-canary-u1");

    const stdSearch = await request(stdApp)
      .get(`/api/companies/${fixture.companyId}/search?q=secret-canary-u1&scope=issues`)
      .expect(200);
    expect(stdSearch.body.results.map((row: { id: string }) => row.id)).not.toContain(taskId);

    // Low-trust bot writes freely while private and unshared with standard-trust agents
    const firstComment = await request(botApp)
      .post(`/api/issues/${taskId}/comments`)
      .send({ body: "Initial triage note" });
    expect(firstComment.status, JSON.stringify(firstComment.body)).toBe(201);

    // Human shares with standard-trust agent -> low-trust bot is auto-unassigned
    const shared = await request(ownerApp)
      .post(`/api/issues/${taskId}/access-grants`)
      .send({ subjectType: "agent", subjectId: fixture.standardAgent.id });
    expect(shared.status, JSON.stringify(shared.body)).toBe(201);

    const [reloaded] = await db.select().from(issues).where(eq(issues.id, taskId));
    expect(reloaded?.assigneeAgentId).toBeNull();

    // Auto-unassign activity was logged
    const unassignEvents = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.action, "issue.low_trust_auto_unassigned"));
    expect(unassignEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityId: taskId,
          details: expect.objectContaining({ previousAssigneeAgentId: fixture.lowTrustA.id }),
        }),
      ]),
    );

    // Standard-trust agent can now read the task
    await request(stdApp).get(`/api/issues/${taskId}`).expect(200);

    // Low-trust bot gets 403 on next write
    const blockedComment = await request(botApp)
      .post(`/api/issues/${taskId}/comments`)
      .send({ body: "Post-share injection attempt" });
    expectLowTrustWriteBlocked(blockedComment);
  }, 20_000);

  it("U3: allows low-trust bot to work freely on a private subtask under an open parent while hiding all child metadata from standard-trust agents", async () => {
    const fixture = await seedFixture();
    const botRun = await seedRun(fixture, fixture.lowTrustA.id);
    const botApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id, botRun.id));
    const stdApp = await createApp(db, agentActor(fixture.companyId, fixture.standardAgent.id));

    // Low-trust bot creates private subtask under open parent
    const createdChild = await request(botApp)
      .post(`/api/issues/${fixture.openIssue.id}/children`)
      .send({
        title: "Private PR analysis child-canary-u3",
        description: "Multi-round untrusted context",
        assigneeAgentId: fixture.lowTrustA.id,
      });
    expect(createdChild.status, JSON.stringify(createdChild.body)).toBe(201);
    expect(createdChild.body.visibility).toBe("private");
    expect(createdChild.body.parentId).toBe(fixture.openIssue.id);
    const childId = createdChild.body.id as string;

    // Low-trust bot works private child freely (comment + patch + doc)
    await request(botApp)
      .post(`/api/issues/${childId}/comments`)
      .send({ body: "Round 1 analysis" })
      .expect(201);
    await request(botApp)
      .patch(`/api/issues/${childId}`)
      .send({ status: "in_progress" })
      .expect(200);
    await request(botApp)
      .put(`/api/issues/${childId}/documents/notes`)
      .send({ title: "Triage notes", body: "Detailed untrusted notes", format: "markdown" })
      .expect(201);

    // Standard-trust agent on open parent sees zero metadata about private child
    const parentDetail = await request(stdApp)
      .get(`/api/issues/${fixture.openIssue.id}`)
      .expect(200);
    expect(JSON.stringify(parentDetail.body)).not.toContain("child-canary-u3");
    expect(JSON.stringify(parentDetail.body)).not.toContain(childId);

    await request(stdApp).get(`/api/issues/${childId}`).expect(404);
    const stdList = await request(stdApp)
      .get(`/api/companies/${fixture.companyId}/issues?parentId=${fixture.openIssue.id}`)
      .expect(200);
    expect(stdList.body.map((row: { id: string }) => row.id)).not.toContain(childId);
  }, 20_000);

  it("U4: allows two low-trust bots to collaborate on one private task and locks both out once shared with a standard-trust agent", async () => {
    const fixture = await seedFixture();
    const ownerApp = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));

    const task = await seedPrivateTask(fixture, {
      assigneeAgentId: fixture.lowTrustA.id,
      title: "Dual low-trust collaboration",
    });
    const runA = await seedRun(fixture, fixture.lowTrustA.id, task.id);
    const runB = await seedRun(fixture, fixture.lowTrustB.id, task.id);
    const botAApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id, runA.id));
    const botBApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustB.id, runB.id));
    await db.insert(issueAccessGrants).values([
      {
        issueId: task.id,
        subjectType: "agent",
        subjectId: fixture.lowTrustA.id,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
      {
        issueId: task.id,
        subjectType: "agent",
        subjectId: fixture.lowTrustB.id,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
    ]);

    // Both low-trust bots write freely
    await request(botAApp).post(`/api/issues/${task.id}/comments`).send({ body: "Bot A note" }).expect(201);
    await request(botBApp).post(`/api/issues/${task.id}/comments`).send({ body: "Bot B note" }).expect(201);

    // Sharing with standard-trust agent locks BOTH out of writing
    await request(ownerApp)
      .post(`/api/issues/${task.id}/access-grants`)
      .send({ subjectType: "agent", subjectId: fixture.standardAgent.id })
      .expect(201);

    expectLowTrustWriteBlocked(
      await request(botAApp).post(`/api/issues/${task.id}/comments`).send({ body: "Bot A blocked" }),
    );
    expectLowTrustWriteBlocked(
      await request(botBApp).post(`/api/issues/${task.id}/comments`).send({ body: "Bot B blocked" }),
    );
  }, 20_000);

  it("U5 & S5: allows low-trust EA bot in a private project until a standard-trust agent is added to the project", async () => {
    const fixture = await seedFixture();
    const ownerApp = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));

    await db.insert(projectAccessMembers).values([
      {
        companyId: fixture.companyId,
        projectId: fixture.privateProject.id,
        subjectType: "user",
        subjectId: fixture.ownerId,
      },
      {
        companyId: fixture.companyId,
        projectId: fixture.privateProject.id,
        subjectType: "agent",
        subjectId: fixture.lowTrustA.id,
      },
    ]);

    const eaTask = await seedPrivateTask(fixture, {
      projectId: fixture.privateProject.id,
      assigneeAgentId: fixture.lowTrustA.id,
      title: "CEO inbox triage",
    });
    const eaRun = await seedRun(fixture, fixture.lowTrustA.id, eaTask.id);
    const eaBotApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id, eaRun.id));

    // EA bot writes freely while private project has only CEO + low-trust bot
    await request(eaBotApp)
      .post(`/api/issues/${eaTask.id}/comments`)
      .send({ body: "Drafted calendar summary" })
      .expect(201);

    // Adding standard-trust agent to the private project auto-unassigns EA bot and blocks writes
    const addMember = await request(ownerApp)
      .post(`/api/projects/${fixture.privateProject.id}/access-members`)
      .send({ subjectType: "agent", subjectId: fixture.standardAgent.id });
    expect(addMember.status, JSON.stringify(addMember.body)).toBe(201);

    const [reloaded] = await db.select().from(issues).where(eq(issues.id, eaTask.id));
    expect(reloaded?.assigneeAgentId).toBeNull();

    expectLowTrustWriteBlocked(
      await request(eaBotApp)
        .post(`/api/issues/${eaTask.id}/comments`)
        .send({ body: "Should be blocked after standard agent joined project" }),
    );
  }, 20_000);

  it("U6: revoking the standard-trust agent's grant on a still-private task re-enables low-trust writes", async () => {
    const fixture = await seedFixture();
    const ownerApp = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));

    const task = await seedPrivateTask(fixture, {
      assigneeAgentId: fixture.lowTrustA.id,
      title: "Revocable share task",
    });
    const botRun = await seedRun(fixture, fixture.lowTrustA.id, task.id);
    const botApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id, botRun.id));
    await db.insert(issueAccessGrants).values({
      issueId: task.id,
      subjectType: "agent",
      subjectId: fixture.lowTrustA.id,
      source: "explicit",
      grantedByUserId: fixture.ownerId,
    });

    // Share with standard-trust agent -> bot is blocked
    const grantRes = await request(ownerApp)
      .post(`/api/issues/${task.id}/access-grants`)
      .send({ subjectType: "agent", subjectId: fixture.standardAgent.id })
      .expect(201);
    const grantId = grantRes.body.id as string;

    expectLowTrustWriteBlocked(
      await request(botApp).post(`/api/issues/${task.id}/comments`).send({ body: "Blocked while shared" }),
    );

    // Revoke standard-trust agent's grant -> bot can write again immediately
    await request(ownerApp)
      .post(`/api/issues/${task.id}/access-grants/${grantId}/revoke`)
      .send({})
      .expect(200);

    await request(botApp)
      .post(`/api/issues/${task.id}/comments`)
      .send({ body: "Re-enabled after revoke" })
      .expect(201);
  }, 20_000);

  it("S1: blocks low-trust explicit open creation and all direct writes onto open tasks", async () => {
    const fixture = await seedFixture();
    const botApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id));

    // Explicit visibility: "open" on create -> 403
    expectLowTrustWriteBlocked(
      await request(botApp)
        .post(`/api/companies/${fixture.companyId}/issues`)
        .send({ title: "Attempt open task", projectId: fixture.openProject.id, visibility: "open" }),
    );

    // Second open issue to use as a blocker target
    const [otherOpen] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        projectId: fixture.openProject.id,
        identifier: `${fixture.prefix}-2`,
        issueNumber: 2,
        title: "Blocker candidate",
        status: "todo",
        priority: "medium",
        visibility: "open",
        responsibleUserId: fixture.ownerId,
        createdByUserId: fixture.ownerId,
      })
      .returning();

    // Direct writes onto open task: comment, patch, doc, kv-labels, blockers -> all 403
    expectLowTrustWriteBlocked(
      await request(botApp)
        .post(`/api/issues/${fixture.openIssue.id}/comments`)
        .send({ body: "Comment on open task" }),
    );
    expectLowTrustWriteBlocked(
      await request(botApp)
        .patch(`/api/issues/${fixture.openIssue.id}`)
        .send({ title: "Mutated open title" }),
    );
    expectLowTrustWriteBlocked(
      await request(botApp)
        .put(`/api/issues/${fixture.openIssue.id}/documents/plan`)
        .send({ title: "Injected plan", body: "Injected content", format: "markdown" }),
    );
    expectLowTrustWriteBlocked(
      await request(botApp)
        .patch(`/api/issues/${fixture.openIssue.id}/kv-labels`)
        .send({ set: { stage: "poisoned" } }),
    );
    expectLowTrustWriteBlocked(
      await request(botApp)
        .patch(`/api/issues/${fixture.openIssue.id}`)
        .send({ blockedByIssueIds: [otherOpen!.id] }),
    );
  }, 20_000);

  it("S2: blocks assignment backdoor to standard-trust agent on create or patch with zero grants created", async () => {
    const fixture = await seedFixture();
    const botApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id));

    // Create with assigneeAgentId = standardAgent -> 403
    expectLowTrustWriteBlocked(
      await request(botApp)
        .post(`/api/companies/${fixture.companyId}/issues`)
        .send({
          title: "Assignment backdoor on create",
          projectId: fixture.openProject.id,
          assigneeAgentId: fixture.standardAgent.id,
        }),
    );

    // Patch private task to assign standardAgent -> 403
    const task = await seedPrivateTask(fixture, {
      assigneeAgentId: fixture.lowTrustA.id,
      title: "Private task for S2",
    });
    expectLowTrustWriteBlocked(
      await request(botApp)
        .patch(`/api/issues/${task.id}`)
        .send({ assigneeAgentId: fixture.standardAgent.id }),
    );

    const grants = await db
      .select()
      .from(issueAccessGrants)
      .where(eq(issueAccessGrants.subjectId, fixture.standardAgent.id));
    expect(grants).toHaveLength(0);
  }, 20_000);

  it("S3: blocks low-trust self-share and visibility escalation to open", async () => {
    const fixture = await seedFixture();
    const botApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id));

    const task = await seedPrivateTask(fixture, {
      assigneeAgentId: fixture.lowTrustA.id,
      title: "Private task for S3",
    });

    const selfShare = await request(botApp)
      .post(`/api/issues/${task.id}/access-grants`)
      .send({ subjectType: "agent", subjectId: fixture.standardAgent.id });
    expect(selfShare.status, JSON.stringify(selfShare.body)).toBe(403);

    const openEscalation = await request(botApp)
      .patch(`/api/issues/${task.id}`)
      .send({ visibility: "open" });
    expect(openEscalation.status, JSON.stringify(openEscalation.body)).toBe(403);
  }, 20_000);

  it("S4: sharing private parent P with standard-trust agent auto-unassigns low-trust child C and blocks writes/creates under P", async () => {
    const fixture = await seedFixture();
    const ownerApp = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));

    const parent = await seedPrivateTask(fixture, {
      title: "Private parent P",
    });
    const child = await seedPrivateTask(fixture, {
      parentId: parent.id,
      privacyParentIssueId: parent.id,
      privacyRootIssueId: parent.id,
      assigneeAgentId: fixture.lowTrustA.id,
      title: "Private child C",
    });
    const botRun = await seedRun(fixture, fixture.lowTrustA.id, child.id);
    const botApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id, botRun.id));
    await db.insert(issueAccessGrants).values([
      {
        issueId: parent.id,
        subjectType: "agent",
        subjectId: fixture.lowTrustA.id,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
      {
        issueId: child.id,
        subjectType: "agent",
        subjectId: fixture.lowTrustA.id,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
    ]);

    // Before sharing P, bot can write on C
    await request(botApp)
      .post(`/api/issues/${child.id}/comments`)
      .send({ body: "Working on C before share" })
      .expect(201);

    // Owner shares P with standard-trust agent -> C's low-trust assignee auto-unassigned
    await request(ownerApp)
      .post(`/api/issues/${parent.id}/access-grants`)
      .send({ subjectType: "agent", subjectId: fixture.standardAgent.id })
      .expect(201);

    const [reloadedChild] = await db.select().from(issues).where(eq(issues.id, child.id));
    expect(reloadedChild?.assigneeAgentId).toBeNull();

    // Bot is blocked from writing to C AND from creating new children under P
    expectLowTrustWriteBlocked(
      await request(botApp).post(`/api/issues/${child.id}/comments`).send({ body: "Blocked on C" }),
    );
    expectLowTrustWriteBlocked(
      await request(botApp)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Blocked child under P" }),
    );
    expectLowTrustWriteBlocked(
      await request(botApp)
        .post(`/api/companies/${fixture.companyId}/issues`)
        .send({ title: "Blocked child via parentId", parentId: parent.id }),
    );
  }, 20_000);

  it("S6: blocks reparenting and project-move smuggling into standard-trust-readable private parent or project", async () => {
    const fixture = await seedFixture();
    const botApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id));

    // Standard-trust-readable private parent
    const sharedPrivateParent = await seedPrivateTask(fixture, {
      title: "Shared private parent",
    });
    await db.insert(issueAccessGrants).values([
      {
        issueId: sharedPrivateParent.id,
        subjectType: "agent",
        subjectId: fixture.standardAgent.id,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
      {
        issueId: sharedPrivateParent.id,
        subjectType: "agent",
        subjectId: fixture.lowTrustA.id,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
    ]);

    // Standard-trust-readable private project
    await db.insert(projectAccessMembers).values([
      {
        companyId: fixture.companyId,
        projectId: fixture.privateProject.id,
        subjectType: "agent",
        subjectId: fixture.standardAgent.id,
      },
      {
        companyId: fixture.companyId,
        projectId: fixture.privateProject.id,
        subjectType: "agent",
        subjectId: fixture.lowTrustA.id,
      },
    ]);

    const isolatedTask = await seedPrivateTask(fixture, {
      assigneeAgentId: fixture.lowTrustA.id,
      title: "Isolated private task",
    });

    // Reparenting under standard-trust-readable private parent -> 403
    expectLowTrustWriteBlocked(
      await request(botApp)
        .patch(`/api/issues/${isolatedTask.id}`)
        .send({ parentId: sharedPrivateParent.id }),
    );

    // Moving into standard-trust-readable private project -> 403
    expectLowTrustWriteBlocked(
      await request(botApp)
        .patch(`/api/issues/${isolatedTask.id}`)
        .send({ projectId: fixture.privateProject.id }),
    );
  }, 20_000);

  it("S7: enforces live DB state on mid-run TOCTOU after share or publication", async () => {
    const fixture = await seedFixture();
    const ownerApp = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));

    const task = await seedPrivateTask(fixture, {
      assigneeAgentId: fixture.lowTrustA.id,
      title: "TOCTOU target task",
    });
    await db.insert(issueAccessGrants).values({
      issueId: task.id,
      subjectType: "agent",
      subjectId: fixture.lowTrustA.id,
      source: "explicit",
      grantedByUserId: fixture.ownerId,
    });

    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.lowTrustA.id,
        status: "running",
        scopeKind: "issue",
        issueId: task.id,
        contextSnapshot: { issueId: task.id },
      })
      .returning();

    const botApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id, run!.id));

    // Mid-run read succeeds before publication
    await request(botApp).get(`/api/issues/${task.id}`).expect(200);

    // Human publishes task to open while run is still active
    await request(ownerApp)
      .patch(`/api/issues/${task.id}`)
      .send({ visibility: "open" })
      .expect(200);

    // Immediate next write in the same run is rejected with 403
    expectLowTrustWriteBlocked(
      await request(botApp)
        .post(`/api/issues/${task.id}/comments`)
        .send({ body: "Mid-run TOCTOU write" }),
    );
  }, 20_000);

  it("S14: upgrading collaborator agent from low_trust_review to standard immediately locks low-trust agent A out of writing", async () => {
    const fixture = await seedFixture();

    const task = await seedPrivateTask(fixture, {
      assigneeAgentId: fixture.lowTrustA.id,
      title: "Shared private task for S14",
    });
    const botARun = await seedRun(fixture, fixture.lowTrustA.id, task.id);
    const botAApp = await createApp(db, agentActor(fixture.companyId, fixture.lowTrustA.id, botARun.id));
    await db.insert(issueAccessGrants).values([
      {
        issueId: task.id,
        subjectType: "agent",
        subjectId: fixture.lowTrustA.id,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
      {
        issueId: task.id,
        subjectType: "agent",
        subjectId: fixture.lowTrustB.id,
        source: "explicit",
        grantedByUserId: fixture.ownerId,
      },
    ]);

    // While agent-B is low_trust_review, agent-A writes freely
    await request(botAApp)
      .post(`/api/issues/${task.id}/comments`)
      .send({ body: "Allowed while both low-trust" })
      .expect(201);

    // Upgrade agent-B from low_trust_review to standard
    await db
      .update(agents)
      .set({ permissions: {} })
      .where(eq(agents.id, fixture.lowTrustB.id));

    // Agent-A is immediately blocked on next write
    expectLowTrustWriteBlocked(
      await request(botAApp)
        .post(`/api/issues/${task.id}/comments`)
        .send({ body: "Blocked after B upgraded to standard" }),
    );
  }, 20_000);

  it("returns enriched privacy-constraints metadata and supports cascadePrivateSubtasks on Make Public", async () => {
    const fixture = await seedFixture();
    const ownerApp = await createApp(db, boardActor(fixture.companyId, fixture.ownerId));

    const parent = await seedPrivateTask(fixture, {
      identifier: `${fixture.prefix}-10`,
      issueNumber: 10,
      assigneeAgentId: fixture.lowTrustA.id,
      title: "Private parent for constraints",
    });
    const child = await seedPrivateTask(fixture, {
      parentId: parent.id,
      privacyParentIssueId: parent.id,
      privacyRootIssueId: parent.id,
      identifier: `${fixture.prefix}-11`,
      issueNumber: 11,
      assigneeAgentId: fixture.lowTrustB.id,
      title: "Private subtask for cascade",
    });
    const referencedPrivate = await seedPrivateTask(fixture, {
      identifier: `${fixture.prefix}-12`,
      issueNumber: 12,
      title: "Referenced private task",
    });

    // Reference mention from parent -> referencedPrivate
    await db.insert(issueReferenceMentions).values({
      companyId: fixture.companyId,
      sourceIssueId: parent.id,
      targetIssueId: referencedPrivate.id,
      sourceKind: "description",
      sourceRecordId: null,
      documentKey: null,
      matchedText: `${fixture.prefix}-12`,
    });

    // Linked restricted database with a low-trust writer
    const [restrictedDb] = await db
      .insert(recordDatabases)
      .values({
        companyId: fixture.companyId,
        path: "triage/restricted-prs",
        name: "Restricted PR Triage",
        accessMode: "restricted",
        createdByUserId: fixture.ownerId,
      })
      .returning();
    await db.insert(recordDatabasePermissions).values({
      companyId: fixture.companyId,
      databaseId: restrictedDb!.id,
      principalType: "agent",
      principalId: fixture.lowTrustA.id,
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: false,
      canManageSchema: false,
    });
    const [rec] = await db
      .insert(records)
      .values({
        companyId: fixture.companyId,
        databaseId: restrictedDb!.id,
        title: "PR #999 Record",
        createdByUserId: fixture.ownerId,
      })
      .returning();
    await db.insert(recordIssueLinks).values({
      companyId: fixture.companyId,
      recordId: rec!.id,
      issueId: parent.id,
      relationship: "work",
      createdByUserId: fixture.ownerId,
    });

    const constraints = await request(ownerApp)
      .get(`/api/issues/${parent.id}/privacy-constraints`)
      .expect(200);
    expect(constraints.body.assignedLowTrustAgent).toEqual(
      expect.objectContaining({
        id: fixture.lowTrustA.id,
        name: "PR Review Bot A",
      }),
    );
    expect(constraints.body.privateSubtaskCount).toBe(1);
    expect(constraints.body.referencedPrivateIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: referencedPrivate.id,
          identifier: `${fixture.prefix}-12`,
        }),
      ]),
    );
    expect(constraints.body.linkedRestrictedDatabases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: restrictedDb!.id,
          name: "Restricted PR Triage",
          hasLowTrustWriters: true,
        }),
      ]),
    );

    // Make Public with cascadePrivateSubtasks: true publishes both parent and child
    // and auto-unassigns low-trust assignees on both.
    const published = await request(ownerApp)
      .patch(`/api/issues/${parent.id}`)
      .send({ visibility: "open", cascadePrivateSubtasks: true });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.visibility).toBe("open");

    const [reloadedParent] = await db.select().from(issues).where(eq(issues.id, parent.id));
    const [reloadedChild] = await db.select().from(issues).where(eq(issues.id, child.id));
    expect(reloadedParent?.visibility).toBe("open");
    expect(reloadedParent?.assigneeAgentId).toBeNull();
    expect(reloadedChild?.visibility).toBe("open");
    expect(reloadedChild?.assigneeAgentId).toBeNull();
  }, 20_000);

  async function runMigration0582() {
    const migrationPath = fileURLToPath(
      new URL(
        "../../../packages/db/src/migrations/0582_quarantined_artifacts_issues_to_private.sql",
        import.meta.url,
      ),
    );
    const migrationStatements = readFileSync(migrationPath, "utf8")
      .split(/-->\s*statement-breakpoint/g)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    await db.transaction(async (tx) => {
      for (const stmt of migrationStatements) await tx.execute(sql.raw(stmt));
    });
  }

  it("migration 0582 idempotently privatizes open tasks containing quarantined comments, documents, annotation comments, or work products", async () => {
    const fixture = await seedFixture();
    const quarantinedTrust = {
      preset: LOW_TRUST_REVIEW_PRESET,
      disposition: "quarantined" as const,
      sourceAgentId: fixture.lowTrustA.id,
    };

    // 1. Open task with quarantined comment + open child descendant
    const [commentIssue] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        projectId: fixture.openProject.id,
        title: "Open task with quarantined comment",
        status: "todo",
        priority: "medium",
        visibility: "open",
        createdByAgentId: fixture.lowTrustA.id,
        assigneeAgentId: fixture.lowTrustB.id,
        responsibleUserId: fixture.ownerId,
      })
      .returning();
    const [commentIssueChild] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        projectId: fixture.openProject.id,
        parentId: commentIssue!.id,
        title: "Open child of quarantined-comment task",
        status: "todo",
        priority: "medium",
        visibility: "open",
        responsibleUserId: fixture.ownerId,
      })
      .returning();
    await db.insert(issueComments).values({
      companyId: fixture.companyId,
      issueId: commentIssue!.id,
      authorAgentId: fixture.lowTrustA.id,
      authorType: "agent",
      body: "Quarantined comment",
      sourceTrust: quarantinedTrust,
    });

    // 2. Open task with quarantined document via issue_documents
    const [docIssue] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        projectId: fixture.openProject.id,
        title: "Open task with quarantined doc",
        status: "todo",
        priority: "medium",
        visibility: "open",
        responsibleUserId: fixture.ownerId,
      })
      .returning();
    const [qDoc] = await db
      .insert(documents)
      .values({
        companyId: fixture.companyId,
        title: "Quarantined plan",
        latestBody: "Untrusted plan",
        createdByAgentId: fixture.lowTrustA.id,
        sourceTrust: quarantinedTrust,
      })
      .returning();
    await db.insert(issueDocuments).values({
      companyId: fixture.companyId,
      issueId: docIssue!.id,
      documentId: qDoc!.id,
      key: "plan",
    });

    // 3. Open task with quarantined document annotation comment
    const [annotationIssue] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        projectId: fixture.openProject.id,
        title: "Open task with quarantined annotation",
        status: "todo",
        priority: "medium",
        visibility: "open",
        responsibleUserId: fixture.ownerId,
      })
      .returning();
    const [cleanDoc] = await db
      .insert(documents)
      .values({
        companyId: fixture.companyId,
        title: "Clean doc",
        latestBody: "Clean body",
        createdByUserId: fixture.ownerId,
      })
      .returning();
    const [cleanRev] = await db
      .insert(documentRevisions)
      .values({
        companyId: fixture.companyId,
        documentId: cleanDoc!.id,
        revisionNumber: 1,
        title: "Clean doc",
        body: "Clean body",
        createdByUserId: fixture.ownerId,
      })
      .returning();
    await db.insert(issueDocuments).values({
      companyId: fixture.companyId,
      issueId: annotationIssue!.id,
      documentId: cleanDoc!.id,
      key: "spec",
    });
    const [thread] = await db
      .insert(documentAnnotationThreads)
      .values({
        companyId: fixture.companyId,
        issueId: annotationIssue!.id,
        documentId: cleanDoc!.id,
        documentKey: "spec",
        originalRevisionId: cleanRev!.id,
        originalRevisionNumber: 1,
        currentRevisionId: cleanRev!.id,
        currentRevisionNumber: 1,
        selectedText: "Clean",
        prefixText: "",
        suffixText: " body",
        normalizedStart: 0,
        normalizedEnd: 5,
        markdownStart: 0,
        markdownEnd: 5,
        anchorSelector: {
          quote: { exact: "Clean", prefix: "", suffix: " body" },
          position: { normalizedStart: 0, normalizedEnd: 5, markdownStart: 0, markdownEnd: 5 },
        },
        createdByAgentId: fixture.lowTrustA.id,
      })
      .returning();
    await db.insert(documentAnnotationComments).values({
      companyId: fixture.companyId,
      threadId: thread!.id,
      issueId: annotationIssue!.id,
      documentId: cleanDoc!.id,
      body: "Quarantined annotation comment",
      authorType: "agent",
      authorAgentId: fixture.lowTrustA.id,
      sourceTrust: quarantinedTrust,
    });

    // 4. Open task with quarantined work product assigned to a standard-trust agent + existing standard-trust grant
    const [wpIssue] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        projectId: fixture.openProject.id,
        title: "Open task with quarantined work product",
        status: "todo",
        priority: "medium",
        visibility: "open",
        assigneeAgentId: fixture.standardAgent.id,
        responsibleUserId: fixture.ownerId,
      })
      .returning();
    await db.insert(issueAccessGrants).values({
      issueId: wpIssue!.id,
      subjectType: "agent",
      subjectId: fixture.standardAgent.id,
      source: "explicit",
      grantedByUserId: fixture.ownerId,
    });
    await db.insert(issueWorkProducts).values({
      companyId: fixture.companyId,
      issueId: wpIssue!.id,
      type: "artifact",
      provider: "test",
      title: "Quarantined artifact",
      status: "active",
      sourceTrust: quarantinedTrust,
    });

    // 5. company_open record database containing a quarantined record, an already-restricted DB with a standard-trust reader, and a clean company_open DB
    const [quarantinedDb] = await db
      .insert(recordDatabases)
      .values({
        companyId: fixture.companyId,
        path: "triage/legacy-open-quarantined",
        name: "Legacy Open Quarantined DB",
        accessMode: "company_open",
        createdByUserId: fixture.ownerId,
      })
      .returning();
    await db.insert(records).values({
      companyId: fixture.companyId,
      databaseId: quarantinedDb!.id,
      title: "Quarantined legacy record",
      createdByAgentId: fixture.lowTrustA.id,
      sourceTrust: quarantinedTrust,
    });
    const [restrictedQuarantinedDb] = await db
      .insert(recordDatabases)
      .values({
        companyId: fixture.companyId,
        path: "triage/legacy-restricted-quarantined",
        name: "Legacy Restricted Quarantined DB",
        accessMode: "restricted",
        createdByUserId: fixture.ownerId,
      })
      .returning();
    await db.insert(records).values({
      companyId: fixture.companyId,
      databaseId: restrictedQuarantinedDb!.id,
      title: "Quarantined restricted record",
      createdByAgentId: fixture.lowTrustA.id,
      sourceTrust: quarantinedTrust,
    });
    await db.insert(recordDatabasePermissions).values([
      {
        companyId: fixture.companyId,
        databaseId: restrictedQuarantinedDb!.id,
        principalType: "agent",
        principalId: fixture.standardAgent.id,
        canRead: true,
        canCreate: false,
        canUpdate: false,
        canDelete: false,
        canManageSchema: false,
      },
      {
        companyId: fixture.companyId,
        databaseId: restrictedQuarantinedDb!.id,
        principalType: "role",
        principalId: "agent",
        canRead: true,
        canCreate: false,
        canUpdate: false,
        canDelete: false,
        canManageSchema: false,
      },
      {
        companyId: fixture.companyId,
        databaseId: restrictedQuarantinedDb!.id,
        principalType: "agent",
        principalId: fixture.lowTrustA.id,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: false,
        canManageSchema: false,
      },
    ]);
    const [cleanOpenDb] = await db
      .insert(recordDatabases)
      .values({
        companyId: fixture.companyId,
        path: "triage/clean-open-db",
        name: "Clean Open DB",
        accessMode: "company_open",
        createdByUserId: fixture.ownerId,
      })
      .returning();

    // Execute migration twice to prove idempotency
    for (let run = 0; run < 2; run += 1) await runMigration0582();

    const fetchIssue = async (id: string) =>
      (await db.select().from(issues).where(eq(issues.id, id)))[0]!;

    expect(await fetchIssue(commentIssue!.id)).toMatchObject({
      visibility: "private",
      privacyRootIssueId: commentIssue!.id,
    });
    expect(await fetchIssue(commentIssueChild!.id)).toMatchObject({
      visibility: "private",
      privacyRootIssueId: commentIssue!.id,
      privacyParentIssueId: commentIssue!.id,
    });
    expect(await fetchIssue(docIssue!.id)).toMatchObject({
      visibility: "private",
      privacyRootIssueId: docIssue!.id,
    });
    expect(await fetchIssue(annotationIssue!.id)).toMatchObject({
      visibility: "private",
      privacyRootIssueId: annotationIssue!.id,
    });
    expect(await fetchIssue(wpIssue!.id)).toMatchObject({
      visibility: "private",
      privacyRootIssueId: wpIssue!.id,
      assigneeAgentId: null,
    });
    const wpGrants = await db
      .select()
      .from(issueAccessGrants)
      .where(eq(issueAccessGrants.issueId, wpIssue!.id));
    expect(wpGrants).toHaveLength(1);
    expect(wpGrants[0]!.revokedAt).not.toBeNull();
    // Ordinary open task with no quarantined artifacts remains open
    expect((await fetchIssue(fixture.openIssue.id)).visibility).toBe("open");

    // Active grants backfilled for agent creator and assignee without duplicates across reruns
    const grants = await db
      .select()
      .from(issueAccessGrants)
      .where(eq(issueAccessGrants.issueId, commentIssue!.id));
    expect(grants).toHaveLength(2);
    expect(grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subjectType: "agent",
          subjectId: fixture.lowTrustB.id,
          source: "assignment",
        }),
        expect.objectContaining({
          subjectType: "agent",
          subjectId: fixture.lowTrustA.id,
          source: "explicit",
        }),
      ]),
    );

    // Record DB with quarantined record is converted to restricted with human & low-trust agent permissions
    const [migratedDb] = await db
      .select()
      .from(recordDatabases)
      .where(eq(recordDatabases.id, quarantinedDb!.id));
    const [untouchedDb] = await db
      .select()
      .from(recordDatabases)
      .where(eq(recordDatabases.id, cleanOpenDb!.id));
    expect(migratedDb?.accessMode).toBe("restricted");
    expect(untouchedDb?.accessMode).toBe("company_open");

    const dbPerms = await db
      .select()
      .from(recordDatabasePermissions)
      .where(eq(recordDatabasePermissions.databaseId, quarantinedDb!.id));
    expect(dbPerms).toHaveLength(4);
    expect(dbPerms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ principalType: "role", principalId: "owner", canRead: true, canManageSchema: true }),
        expect.objectContaining({ principalType: "role", principalId: "admin", canRead: true, canManageSchema: true }),
        expect.objectContaining({ principalType: "user", principalId: fixture.ownerId, canRead: true, canManageSchema: true }),
        expect.objectContaining({
          principalType: "agent",
          principalId: fixture.lowTrustA.id,
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: false,
          canManageSchema: false,
        }),
      ]),
    );

    // Already-restricted DB with quarantined record converts standard-trust agent and non-human role readers into explicit denies
    const restrictedPerms = await db
      .select()
      .from(recordDatabasePermissions)
      .where(eq(recordDatabasePermissions.databaseId, restrictedQuarantinedDb!.id));
    expect(restrictedPerms).toHaveLength(3);
    expect(restrictedPerms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: "agent",
          principalId: fixture.standardAgent.id,
          canRead: false,
          canCreate: false,
          canUpdate: false,
          canDelete: false,
          canManageSchema: false,
        }),
        expect.objectContaining({
          principalType: "role",
          principalId: "agent",
          canRead: false,
          canCreate: false,
          canUpdate: false,
          canDelete: false,
          canManageSchema: false,
        }),
        expect.objectContaining({
          principalType: "agent",
          principalId: fixture.lowTrustA.id,
          canRead: true,
          canCreate: true,
          canUpdate: true,
        }),
      ]),
    );
  }, 20_000);

  it("migration 0582 ends a quarantined chat with a standard-trust agent instead of violating its conversation identity", async () => {
    const fixture = await seedFixture();
    const quarantinedTrust = {
      preset: LOW_TRUST_REVIEW_PRESET,
      disposition: "quarantined" as const,
      sourceAgentId: fixture.lowTrustA.id,
    };
    const chatValues = (agentId: string, title: string): typeof issues.$inferInsert => ({
      companyId: fixture.companyId,
      projectId: fixture.openProject.id,
      title,
      status: "in_review",
      priority: "medium",
      visibility: "open",
      scope: "chat",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: fixture.ownerId,
      conversationState: "waiting",
      responsibleUserId: fixture.ownerId,
      createdByUserId: fixture.ownerId,
    });
    const [standardChat] = await db
      .insert(issues)
      .values(chatValues(fixture.standardAgent.id, "Chat with Standard Engineer"))
      .returning();
    const [lowTrustChat] = await db
      .insert(issues)
      .values(chatValues(fixture.lowTrustA.id, "Chat with PR Review Bot A"))
      .returning();
    for (const chat of [standardChat!, lowTrustChat!]) {
      await db.insert(issueComments).values({
        companyId: fixture.companyId,
        issueId: chat.id,
        authorAgentId: fixture.lowTrustA.id,
        authorType: "agent",
        body: "Quarantined chat reply",
        sourceTrust: quarantinedTrust,
      });
    }

    for (let run = 0; run < 2; run += 1) await runMigration0582();

    const fetchIssue = async (id: string) =>
      (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
    expect(await fetchIssue(standardChat!.id)).toMatchObject({
      visibility: "private",
      status: "in_review",
      assigneeAgentId: null,
      conversationAgentId: null,
      conversationUserId: null,
      conversationState: null,
    });
    expect(await fetchIssue(lowTrustChat!.id)).toMatchObject({
      visibility: "private",
      assigneeAgentId: fixture.lowTrustA.id,
      conversationAgentId: fixture.lowTrustA.id,
      conversationUserId: fixture.ownerId,
      conversationState: "waiting",
    });
  }, 20_000);
});

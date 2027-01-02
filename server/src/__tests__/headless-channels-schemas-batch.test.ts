import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  boardEvents,
  channelAccessMembers,
  channels,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issueRelations,
  issues,
  projects,
  type Db,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { headlessChannelsSchemasRoutes } from "../routes/headless-channels-schemas.js";
import { issueRoutes } from "../routes/issues.js";
import {
  mintTimeOrderedUuid,
  resolveHeadlessActor,
  subscribeCompanyBoardEvents,
  touchChannelsLastActivity,
} from "../services/headless-common.js";
import { executeCoalescedHeadlessComment } from "../services/headless-comment-group-commit.js";
import { executeCoalescedChannelPost } from "../services/headless-post-group-commit.js";
import { claimTask } from "../services/headless-task-queue.js";
import { assignTask } from "../services/headless-task-workflows.js";
import { issueService } from "../services/issues.js";
import { withRequestActor } from "../services/request-actor-context.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

describeEmbeddedPostgres("headless channels, schemas, CAS labels, and batch DAG", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null =
    null;

  let companyId!: string;
  let ownerUserId!: string;
  let peerUserId!: string;
  let webProjectId!: string;
  let apiProjectId!: string;
  let reviewerAgentId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase(
      "paperclip-headless-ch-schema-batch-",
    );
    db = createDb(tempDb.connectionString, { maxConnections: 10 });
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    ownerUserId = `user-owner-${randomUUID()}`;
    peerUserId = `user-peer-${randomUUID()}`;
    const prefix = `H${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    const [company] = await db
      .insert(companies)
      .values({
        name: `Headless Test Co ${prefix}`,
        issuePrefix: prefix,
        agentIdentityPolicy: "open_local_profiles",
      })
      .returning();
    companyId = company!.id;

    await db.insert(authUsers).values([
      {
        id: ownerUserId,
        name: "Owner User",
        email: `${ownerUserId}@example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: peerUserId,
        name: "Peer User",
        email: `${peerUserId}@example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: ownerUserId,
        membershipRole: "owner",
        status: "active",
      },
      {
        companyId,
        principalType: "user",
        principalId: peerUserId,
        membershipRole: "operator",
        status: "active",
      },
    ]);

    const [webProj, apiProj] = await db
      .insert(projects)
      .values([
        { companyId, name: "Web App", status: "in_progress" },
        { companyId, name: "API Server", status: "in_progress" },
      ])
      .returning();
    webProjectId = webProj!.id;
    apiProjectId = apiProj!.id;

    const [reviewer] = await db
      .insert(agents)
      .values({
        companyId,
        name: "reviewer",
        role: "qa",
        adapterType: "process",
        status: "idle",
      })
      .returning();
    reviewerAgentId = reviewer!.id;
  });

  function createLocalApp() {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "local_trusted",
      }),
    );
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "local_trusted" }),
    );
    app.use(errorHandler);
    return app;
  }

  function createAuthenticatedApp(sessionUserIdHeader = "x-test-user-id") {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header(sessionUserIdHeader);
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }),
    );
    // Downstream sentinel to verify browser GET /issues/:id calls next()
    app.get("/api/issues/:id", (_req, res) => {
      res.status(200).json({ delegatedToIssueRoutes: true });
    });
    app.use(errorHandler);
    return app;
  }

  it("1. creates channels lazily, distinguishes passive posts vs tasks, and reads subtrees", async () => {
    const app = createLocalApp();

    // Empty lazy channel read returns empty ChannelPage (no 404)
    const emptyRead = await request(app)
      .get(`/api/companies/${companyId}/channels/threads`)
      .query({ channel: "#general" })
      .expect(200);
    expect(emptyRead.body.kind).toBe("channel");
    expect(emptyRead.body.channel).toBe("general");
    expect(emptyRead.body.items).toEqual([]);

    // Passive post into #general
    const generalPost = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-paperclip-actor-profile", "scout")
      .send({
        channel: "#general",
        text: "Build started on main\nMore context on line 2",
        labels: { env: "ci" },
      })
      .expect(201);

    expect(generalPost.body.isPassivePost).toBe(true);
    expect(generalPost.body.status).toBe("backlog");
    expect(generalPost.body.scope).toBe("channel");
    expect(generalPost.body.channel).toBe("general");
    expect(generalPost.body.actorProfile).toBe("scout");
    expect(generalPost.body.title).toBe("Build started on main");
    expect(generalPost.body.kvLabels).toEqual({ env: "ci" });

    // Passive post into #security/findings and queued task into #security/triage
    await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .send({
        channel: "#security/findings",
        text: "Found CORS wildcard",
        labels: { severity: "high" },
      })
      .expect(201);

    const securityTask = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .send({
        channel: "security/triage",
        status: "todo",
        for: "@reviewer",
        title: "Verify CORS fix",
      })
      .expect(201);

    expect(securityTask.body.isPassivePost).toBe(false);
    expect(securityTask.body.status).toBe("todo");
    expect(securityTask.body.assigneeAgentId).toBe(reviewerAgentId);

    // Subtree read on security/ includes both security/findings and security/triage, excludes general
    const subtreeRes = await request(app)
      .get(`/api/companies/${companyId}/channels/threads`)
      .query({ channel: "security/" })
      .expect(200);

    expect(subtreeRes.body.kind).toBe("channel");
    expect(subtreeRes.body.channel).toBe("security/");
    const channelsReturned = subtreeRes.body.items
      .map((i: { channel: string }) => i.channel)
      .sort();
    expect(channelsReturned).toEqual(["security/findings", "security/triage"]);

    // Channel list reflects counts
    const listRes = await request(app)
      .get(`/api/companies/${companyId}/channels`)
      .query({ prefix: "security/" })
      .expect(200);
    expect(listRes.body.items).toHaveLength(2);
    const triageCh = listRes.body.items.find(
      (c: { path: string }) => c.path === "security/triage",
    );
    expect(triageCh.threadCount).toBe(1);
    expect(triageCh.openTaskCount).toBe(1);
    expect(triageCh.readyTaskCount).toBe(0); // assigned to reviewer

    // Promote passive post in general from backlog -> todo via PATCH /issues/:id
    const promoted = await request(app)
      .patch(`/api/issues/${generalPost.body.identifier}`)
      .send({ status: "todo", labels: { stage: "ready" } })
      .expect(200);
    expect(promoted.body.id).toBe(generalPost.body.id);
    expect(promoted.body.status).toBe("todo");
    expect(promoted.body.isPassivePost).toBe(false);
    expect(promoted.body.kvLabels).toEqual({ env: "ci", stage: "ready" });
  });

  it("2. enforces private channel isolation from non-members while allowing creator", async () => {
    const app = createAuthenticatedApp();

    // Owner creates private channel
    const createdCh = await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({
        path: "exec/incident",
        visibility: "private",
        description: "Private incident room",
      })
      .expect(201);
    expect(createdCh.body.visibility).toBe("private");

    const privPost = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .send({
        channel: "exec/incident",
        text: "Confidential incident summary",
      })
      .expect(201);

    // Creator can list channel, read threads, and read issue
    const ownerChannels = await request(app)
      .get(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .expect(200);
    expect(
      ownerChannels.body.items.some(
        (c: { path: string }) => c.path === "exec/incident",
      ),
    ).toBe(true);

    const ownerThreads = await request(app)
      .get(`/api/companies/${companyId}/channels/threads`)
      .set("x-test-user-id", ownerUserId)
      .query({ channel: "exec/incident" })
      .expect(200);
    expect(ownerThreads.body.items).toHaveLength(1);

    // Non-member peer cannot see private channel in list or read threads / issue
    const peerChannels = await request(app)
      .get(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", peerUserId)
      .expect(200);
    expect(
      peerChannels.body.items.some(
        (c: { path: string }) => c.path === "exec/incident",
      ),
    ).toBe(false);

    await request(app)
      .get(`/api/companies/${companyId}/channels/threads`)
      .set("x-test-user-id", peerUserId)
      .query({ channel: "exec/incident" })
      .expect(404);

    await request(app)
      .get(`/api/issues/${privPost.body.identifier}`)
      .set("x-test-user-id", peerUserId)
      .expect(404);

    // Browser UI request with sec-fetch-mode delegates via next() to standard issueRoutes
    const browserRes = await request(app)
      .get(`/api/issues/${privPost.body.identifier}`)
      .set("x-test-user-id", ownerUserId)
      .set("sec-fetch-mode", "cors")
      .expect(200);
    expect(browserRes.body.delegatedToIssueRoutes).toBe(true);
  });

  it("3. enforces optimistic reply concurrency with after cursor", async () => {
    const app = createLocalApp();

    const thread = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .send({ channel: "general", text: "Discuss rollout" })
      .expect(201);

    // after: "none" succeeds when 0 comments exist
    const c1 = await request(app)
      .post(`/api/issues/${thread.body.identifier}/comments`)
      .set("x-paperclip-actor-profile", "alice")
      .send({ body: "First comment", after: "none" })
      .expect(201);
    expect(c1.body.body).toBe("First comment");

    // after matching c1.id succeeds
    const c2 = await request(app)
      .post(`/api/issues/${thread.body.identifier}/comments`)
      .set("x-paperclip-actor-profile", "bob")
      .send({ body: "Second comment", after: c1.body.id })
      .expect(201);
    expect(c2.body.body).toBe("Second comment");

    // Stale after: c1.id now fails with 409 stale_reply_cursor
    const staleRes = await request(app)
      .post(`/api/issues/${thread.body.identifier}/comments`)
      .set("x-paperclip-actor-profile", "charlie")
      .send({ body: "Stale comment", after: c1.body.id })
      .expect(409);

    expect(staleRes.body.code).toBe("stale_reply_cursor");
    expect(staleRes.body.details.latestCommentId).toBe(c2.body.id);

    // GET /issues/:id returns full ThreadDetailView with both comments
    const detail = await request(app)
      .get(`/api/issues/${thread.body.identifier}`)
      .expect(200);
    expect(detail.body.kind).toBe("thread");
    expect(detail.body.comments).toHaveLength(2);
  });

  it("4. performs atomic kv-labels CAS under concurrency and rejects reserved paperclip.* keys", async () => {
    const app = createLocalApp();

    const task = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .send({
        channel: "reviews",
        status: "todo",
        title: "Review PR #42",
        labels: { stage: "review" },
      })
      .expect(201);

    // Concurrent CAS race: both require { stage: "review", reviewer: null }
    const [resA, resB] = await Promise.all([
      request(app)
        .patch(`/api/issues/${task.body.identifier}/kv-labels`)
        .send({
          set: { reviewer: "agent-a", stage: "in_review" },
          if: { stage: "review", reviewer: null },
        }),
      request(app)
        .patch(`/api/issues/${task.body.identifier}/kv-labels`)
        .send({
          set: { reviewer: "agent-b", stage: "in_review" },
          if: { stage: "review", reviewer: null },
        }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const winner = resA.status === 200 ? resA : resB;
    const loser = resA.status === 409 ? resA : resB;

    expect(winner.body.kvLabels.stage).toBe("in_review");
    expect(["agent-a", "agent-b"]).toContain(winner.body.kvLabels.reviewer);
    expect(loser.body.code).toBe("label_conflict");
    expect(loser.body.details.conflictingKeys).toEqual(["stage", "reviewer"]);

    // Reserved paperclip.* key rejected with 400
    const reservedRes = await request(app)
      .patch(`/api/issues/${task.body.identifier}/kv-labels`)
      .send({ set: { "paperclip.pr": "https://github.com/org/repo/pull/1" } })
      .expect(400);
    expect(reservedRes.body.code).toBe("reserved_label");
  });

  it("5. validates built-in and custom immutable JSON schemas with fenced JSON fallback", async () => {
    const app = createLocalApp();

    // Built-in finding@1 works out of the box
    const schemasList = await request(app)
      .get(`/api/companies/${companyId}/schemas`)
      .expect(200);
    expect(
      schemasList.body.items.some(
        (s: { ref: string; builtIn: boolean }) =>
          s.ref === "finding@1" && s.builtIn === true,
      ),
    ).toBe(true);

    const findingPost = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .send({
        channel: "security/findings",
        schema: {
          ref: "finding@1",
          data: { severity: "high", title: "SQLi in search" },
        },
      })
      .expect(201);
    expect(findingPost.body.title).toBe("[finding@1]");
    expect(findingPost.body.description).toContain("```json");
    expect(findingPost.body.blocks).toEqual([
      {
        schema: "finding",
        version: 1,
        data: { severity: "high", title: "SQLi in search" },
      },
    ]);

    // Register custom deploy-report@1
    const deploySchemaDef = {
      type: "object",
      required: ["env", "sha"],
      additionalProperties: false,
      properties: {
        env: { type: "string", enum: ["staging", "prod"] },
        sha: { type: "string", minLength: 7 },
      },
    };

    const createRes = await request(app)
      .post(`/api/companies/${companyId}/schemas`)
      .send({
        ref: "deploy-report@1",
        description: "Deployment report",
        jsonSchema: deploySchemaDef,
      })
      .expect(201);
    expect(createRes.body.created).toBe(true);
    expect(createRes.body.schema.ref).toBe("deploy-report@1");

    // Re-POST identical schema with reordered keys -> 200 created: false
    const idempotentRes = await request(app)
      .post(`/api/companies/${companyId}/schemas`)
      .send({
        ref: "deploy-report@1",
        jsonSchema: {
          properties: {
            sha: { minLength: 7, type: "string" },
            env: { enum: ["staging", "prod"], type: "string" },
          },
          additionalProperties: false,
          required: ["env", "sha"],
          type: "object",
        },
      })
      .expect(200);
    expect(idempotentRes.body.created).toBe(false);

    // Re-POST mutated deploy-report@1 -> 409 schema_version_immutable
    const mutatedRes = await request(app)
      .post(`/api/companies/${companyId}/schemas`)
      .send({
        ref: "deploy-report@1",
        jsonSchema: {
          type: "object",
          required: ["env", "sha", "actor"],
        },
      })
      .expect(409);
    expect(mutatedRes.body.code).toBe("schema_version_immutable");

    // Invalid block against deploy-report@1 -> 422 schema_validation_failed
    const badBlockRes = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .send({
        channel: "deploys",
        blocks: [
          {
            schema: "deploy-report",
            version: 1,
            data: { env: "dev", sha: "abc" },
          },
        ],
      })
      .expect(422);
    expect(badBlockRes.body.code).toBe("schema_validation_failed");
    expect(Array.isArray(badBlockRes.body.details.details)).toBe(true);

    // Valid block without text -> 201 with fenced JSON description
    const goodBlockRes = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .send({
        channel: "deploys",
        blocks: [
          {
            schema: "deploy-report",
            version: 1,
            data: { env: "prod", sha: "deadbeef" },
          },
        ],
      })
      .expect(201);
    expect(goodBlockRes.body.title).toBe("[deploy-report@1]");
    expect(goodBlockRes.body.description).toContain("```json");
    expect(goodBlockRes.body.description).toContain("deadbeef");
  });

  it("6. creates batch plan.json DAGs, enforces ready filter, rejects cycles, and replays idempotently", async () => {
    const app = createLocalApp();

    // Cycle rejected with 422 cyclic_dependencies
    const cycleRes = await request(app)
      .post(`/api/companies/${companyId}/issues/batch`)
      .send({
        channel: "build/auth",
        tasks: [
          { key: "a", title: "Task A", needs: ["b"] },
          { key: "b", title: "Task B", needs: ["a"] },
        ],
      })
      .expect(422);
    expect(cycleRes.body.code).toBe("cyclic_dependencies");

    const planPayload = {
      channel: "build/auth",
      projectId: "web-app",
      idempotencyKey: "plan-auth-001",
      tasks: [
        {
          key: "review",
          projectId: null,
          title: "Review auth patch",
          needs: ["patch"],
          labels: { role: "reviewer" },
        },
        {
          key: "patch",
          title: "Patch token check",
          labels: { role: "worker" },
        },
        {
          key: "audit",
          projectId: apiProjectId,
          title: "Audit API endpoints",
          labels: { role: "worker" },
        },
      ],
    };

    const batchRes = await request(app)
      .post(`/api/companies/${companyId}/issues/batch`)
      .send(planPayload)
      .expect(201);

    expect(batchRes.body.idempotentReplay).toBe(false);
    expect(batchRes.body.tasks.map((t: { key: string }) => t.key)).toEqual([
      "patch",
      "review",
      "audit",
    ]);

    const patchTask = batchRes.body.tasks.find(
      (t: { key: string }) => t.key === "patch",
    );
    const reviewTask = batchRes.body.tasks.find(
      (t: { key: string }) => t.key === "review",
    );
    const auditTask = batchRes.body.tasks.find(
      (t: { key: string }) => t.key === "audit",
    );

    // Top-level projectId + per-task override (explicit null and UUID)
    expect(patchTask.issue.projectId).toBe(webProjectId);
    expect(reviewTask.issue.projectId).toBeNull();
    expect(auditTask.issue.projectId).toBe(apiProjectId);
    expect(reviewTask.issue.blockedByIssueIds).toEqual([patchTask.id]);

    // Verify issue_relations row in Postgres
    const relations = await db
      .select()
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, reviewTask.id),
        ),
      );
    expect(relations).toHaveLength(1);
    expect(relations[0]!.issueId).toBe(patchTask.id);
    expect(relations[0]!.type).toBe("blocks");

    // GET /api/companies/:companyId/issues?ready=true returns ONLY patch and audit (review is blocked by patch)
    const readyRes = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ channel: "build/auth", ready: "true" })
      .expect(200);
    const readyIds = readyRes.body.items.map((i: { id: string }) => i.id).sort();
    expect(readyIds).toEqual([auditTask.id, patchTask.id].sort());

    // Mark patch done -> review becomes ready!
    await db
      .update(issues)
      .set({ status: "done", completedAt: new Date() })
      .where(eq(issues.id, patchTask.id));

    const readyAfterDone = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .query({ channel: "build/auth", ready: "true", label: "role=reviewer" })
      .expect(200);
    expect(readyAfterDone.body.items.map((i: { id: string }) => i.id)).toEqual([
      reviewTask.id,
    ]);

    // Idempotency replay with same payload -> 200 idempotentReplay: true
    const replayRes = await request(app)
      .post(`/api/companies/${companyId}/issues/batch`)
      .send(planPayload)
      .expect(200);
    expect(replayRes.body.idempotentReplay).toBe(true);
    expect(replayRes.body.tasks.map((t: { id: string }) => t.id)).toEqual(
      batchRes.body.tasks.map((t: { id: string }) => t.id),
    );

    // Idempotency conflict with different payload -> 409 idempotency_conflict
    const conflictRes = await request(app)
      .post(`/api/companies/${companyId}/issues/batch`)
      .send({
        channel: "build/auth",
        idempotencyKey: "plan-auth-001",
        tasks: [{ key: "other", title: "Changed payload" }],
      })
      .expect(409);
    expect(conflictRes.body.code).toBe("idempotency_conflict");
  });

  it("6. enforces issue/project/channel privacy on headless and canonical routes, guards channel metadata updates, and serializes concurrent batch idempotency", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }),
    );
    app.use("/api", issueRoutes(db, { deploymentMode: "authenticated" } as any));
    app.use(errorHandler);

    // 1. Private channel persists visibility='private' and stays invisible across both headless & canonical routes
    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "exec/secret", visibility: "private" })
      .expect(201);

    const secretPost = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .send({ channel: "exec/secret", text: "Private board plan" })
      .expect(201);

    const [secretRow] = await db
      .select({ visibility: issues.visibility })
      .from(issues)
      .where(eq(issues.id, secretPost.body.id));
    expect(secretRow?.visibility).toBe("private");

    // Non-member peerUserId gets 404 on headless & canonical issue reads and mutations
    await request(app)
      .get(`/api/issues/${secretPost.body.identifier}`)
      .set("x-test-user-id", peerUserId)
      .expect(404);
    await request(app)
      .get(`/api/issues/${secretPost.body.identifier}?view=thread`)
      .set("x-test-user-id", peerUserId)
      .expect(404);
    await request(app)
      .get(`/api/issues/${secretPost.body.identifier}`)
      .set("x-test-user-id", peerUserId)
      .set("sec-fetch-mode", "cors")
      .expect(404);
    await request(app)
      .patch(`/api/issues/${secretPost.body.identifier}`)
      .set("x-test-user-id", peerUserId)
      .send({ labels: { leaked: "true" } })
      .expect(404);
    await request(app)
      .post(`/api/issues/${secretPost.body.identifier}/comments`)
      .set("x-test-user-id", peerUserId)
      .send({ body: "Probe comment" })
      .expect(404);
    await request(app)
      .patch(`/api/issues/${secretPost.body.identifier}/kv-labels`)
      .set("x-test-user-id", peerUserId)
      .send({ set: { probe: "1" } })
      .expect(404);

    const canonicalListRes = await request(app)
      .get(`/api/companies/${companyId}/issues?scope=channel`)
      .set("x-test-user-id", peerUserId)
      .expect(200);
    expect(canonicalListRes.body.map((r: { id: string }) => r.id)).not.toContain(
      secretPost.body.id,
    );

    // 2. Standalone private issue & private-project issue cannot be read via ?view=thread or mutated via headless PATCH/comments
    const [privateProject] = await db
      .insert(projects)
      .values({ companyId, name: "Secret Project", visibility: "private" })
      .returning();
    const [privIssue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId: privateProject!.id,
        visibility: "private",
        title: "Top secret task",
        status: "todo",
        scope: "board",
        issueNumber: 9001,
        identifier: "PRIV-9001",
        createdByUserId: ownerUserId,
        responsibleUserId: ownerUserId,
      })
      .returning();
    privIssue!.privacyRootIssueId = privIssue!.id;
    await db
      .update(issues)
      .set({ privacyRootIssueId: privIssue!.id })
      .where(eq(issues.id, privIssue!.id));

    await request(app)
      .get(`/api/issues/${privIssue!.identifier}?view=thread`)
      .set("x-test-user-id", peerUserId)
      .expect(404);
    await request(app)
      .patch(`/api/issues/${privIssue!.identifier}`)
      .set("x-test-user-id", peerUserId)
      .send({ labels: { x: "y" } })
      .expect(404);
    await request(app)
      .post(`/api/issues/${privIssue!.identifier}/comments`)
      .set("x-test-user-id", peerUserId)
      .send({ body: "Should fail", kvLabels: { a: "b" } })
      .expect(404);

    // 3. Non-creator/non-admin peer cannot overwrite open channel metadata via POST /channels
    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "team/ops", description: "Ops channel" })
      .expect(201);

    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", peerUserId)
      .send({ path: "team/ops", visibility: "private" })
      .expect(403);

    // 4. Concurrent batch requests with the same idempotencyKey create tasks only once
    const concurrentPlan = {
      channel: "team/ops",
      idempotencyKey: "concurrent-batch-1",
      tasks: [
        { key: "a", title: "Task A" },
        { key: "b", title: "Task B", needs: ["a"] },
      ],
    };
    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/companies/${companyId}/issues/batch`)
        .set("x-test-user-id", ownerUserId)
        .send(concurrentPlan),
      request(app)
        .post(`/api/companies/${companyId}/issues/batch`)
        .set("x-test-user-id", ownerUserId)
        .send(concurrentPlan),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    const opsIssues = await db
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.title, "Task A")));
    expect(opsIssues).toHaveLength(1);
  });

  it("8. inherits private ancestor visibility, rejects idempotency conflicts, and surfaces assigned channel tasks in Mine", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }),
    );
    app.use("/api", issueRoutes(db, { deploymentMode: "authenticated" } as any));
    app.use(errorHandler);

    // 1. Private ancestor rejects explicit visibility='open' child and inherits visibility='private' when omitted
    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "exec/vault", visibility: "private" })
      .expect(201);

    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "exec/vault/public-leak", visibility: "open" })
      .expect(403);

    const inheritedChild = await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "exec/vault/sub" })
      .expect(201);
    expect(inheritedChild.body.visibility).toBe("private");

    // 2. Idempotency key payload mismatch returns 409 idempotency_conflict
    await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .send({
        channel: "eng/ci",
        text: "Original payload",
        idempotencyKey: "post-idem-1",
      })
      .expect(201);

    const idemConflict = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .send({
        channel: "eng/ci",
        text: "Different payload",
        idempotencyKey: "post-idem-1",
      })
      .expect(409);
    expect(idemConflict.body.code).toBe("idempotency_conflict");

    // 3. Assigned scope='channel' task appears in Mine + unreadInboxIssueIds, while creator-only passive channel post stays hidden from Mine
    const passiveChannelPost = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .send({ channel: "eng/ci", text: "Passive CI chatter" })
      .expect(201);

    const assignedChannelTask = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", peerUserId)
      .send({
        channel: "eng/ci",
        status: "todo",
        title: "Human action item",
      })
      .expect(201);

    await db
      .update(issues)
      .set({ assigneeUserId: ownerUserId })
      .where(eq(issues.id, assignedChannelTask.body.id as string));

    // External comments make assigned task unread while passive chatter stays hidden from Mine & unread
    await request(app)
      .post(`/api/issues/${assignedChannelTask.body.identifier}/comments`)
      .set("x-test-user-id", peerUserId)
      .send({ body: "Please handle this assigned channel task" })
      .expect(201);
    await request(app)
      .post(`/api/issues/${passiveChannelPost.body.identifier}/comments`)
      .set("x-test-user-id", peerUserId)
      .send({ body: "Passive channel reply" })
      .expect(201);

    const mineRes = await request(app)
      .get(`/api/companies/${companyId}/issues?touchedByUserId=${encodeURIComponent(ownerUserId)}`)
      .set("x-test-user-id", ownerUserId)
      .expect(200);
    const mineIds = (mineRes.body as Array<{ id: string }>).map((row) => row.id);
    expect(mineIds).toContain(assignedChannelTask.body.id);
    expect(mineIds).not.toContain(passiveChannelPost.body.id);

    const unreadIds = await issueService(db).unreadInboxIssueIds(
      companyId,
      ownerUserId,
      sql`true`,
    );
    expect(unreadIds).toContain(assignedChannelTask.body.id);
    expect(unreadIds).not.toContain(passiveChannelPost.body.id);
  });

  it("7. enforces project:read in resolveProjectReference, filters tasks/threads in SQL before LIMIT, and cascades parent channel privatization", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }),
    );
    app.use(errorHandler);

    // 1. Private project is rejected with 404 in channel defaultProjectId, post projectId, and batch projectId for non-members
    const [privProj] = await db
      .insert(projects)
      .values({ companyId, name: "Locked Project", visibility: "private" })
      .returning();

    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", peerUserId)
      .send({ path: "proj-probe", defaultProjectId: privProj!.id })
      .expect(404);
    await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", peerUserId)
      .send({ channel: "general", text: "Probe post", projectId: privProj!.id })
      .expect(404);
    await request(app)
      .post(`/api/companies/${companyId}/issues/batch`)
      .set("x-test-user-id", peerUserId)
      .send({
        channel: "general",
        projectId: privProj!.id,
        tasks: [{ key: "k1", title: "Should fail 404" }],
      })
      .expect(404);

    // 2. Privatizing an open parent channel cascades visibility='private' to open descendant channels and issues
    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "cascade" })
      .expect(201);
    const childPost = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .send({ channel: "cascade/sub", text: "Initially open subchannel post" })
      .expect(201);

    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "cascade", visibility: "private" })
      .expect(201);

    await request(app)
      .get(`/api/issues/${childPost.body.identifier}?view=thread`)
      .set("x-test-user-id", peerUserId)
      .expect(404);
    await request(app)
      .get(`/api/companies/${companyId}/channels/threads?channel=cascade/sub`)
      .set("x-test-user-id", peerUserId)
      .expect(404);

    // 3. Matching label older than 260 newer nonmatching rows is still returned by GET /tasks and GET /channels/threads
    const chRes = await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "bulk-filter" })
      .expect(201);
    const bulkChannelId = chRes.body.id as string;

    const baseTime = Date.now() - 300_000;
    const bulkRows: Array<typeof issues.$inferInsert> = [];
    const oldMatchId = randomUUID();
    bulkRows.push({
      id: oldMatchId,
      companyId,
      channelId: bulkChannelId,
      title: "Needle in haystack",
      status: "todo",
      scope: "channel",
      priority: "medium",
      issueNumber: 5000,
      identifier: "NEEDLE-5000",
      kvLabels: { env: "prod" },
      createdAt: new Date(baseTime - 10_000),
      updatedAt: new Date(baseTime - 10_000),
    });
    for (let i = 1; i <= 265; i += 1) {
      bulkRows.push({
        companyId,
        channelId: bulkChannelId,
        title: `Noise task ${i}`,
        status: "todo",
        scope: "channel",
        priority: "medium",
        issueNumber: 5000 + i,
        identifier: `NOISE-${5000 + i}`,
        kvLabels: { env: "dev" },
        createdAt: new Date(baseTime + i * 100),
        updatedAt: new Date(baseTime + i * 100),
      });
    }
    await db.insert(issues).values(bulkRows);

    const tasksRes = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .set("x-test-user-id", ownerUserId)
      .query({ channel: "bulk-filter", label: "env=prod", limit: "1" })
      .expect(200);
    expect(tasksRes.body.items.map((t: { id: string }) => t.id)).toEqual([oldMatchId]);

    const threadsRes = await request(app)
      .get(`/api/companies/${companyId}/channels/threads`)
      .set("x-test-user-id", ownerUserId)
      .query({ channel: "bulk-filter", label: "env=prod", limit: "1" })
      .expect(200);
    expect(threadsRes.body.items.map((t: { id: string }) => t.id)).toEqual([oldMatchId]);

    // 4. ready=true + status=done returns empty list rather than finished tasks
    await db.insert(issues).values({
      companyId,
      channelId: bulkChannelId,
      title: "Already done",
      status: "done",
      scope: "channel",
      priority: "medium",
      issueNumber: 5999,
      identifier: "DONE-5999",
    });
    const readyDoneRes = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .set("x-test-user-id", ownerUserId)
      .query({ channel: "bulk-filter", ready: "true", status: "done" })
      .expect(200);
    expect(readyDoneRes.body.items).toEqual([]);

    // 5. Underscore '_' in channel path is NOT a SQL LIKE wildcard during privatization or prefix listing
    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "team_a" })
      .expect(201);
    const decoyPost = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .send({ channel: "teamxa/public", text: "Unrelated open channel with X instead of _" })
      .expect(201);

    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "team_a", visibility: "private" })
      .expect(201);

    const listTeamA = await request(app)
      .get(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .query({ prefix: "team_a" })
      .expect(200);
    expect(listTeamA.body.items.map((c: { path: string }) => c.path)).toEqual(["team_a"]);

    const peerDecoyRead = await request(app)
      .get(`/api/issues/${decoyPost.body.identifier}?view=thread`)
      .set("x-test-user-id", peerUserId)
      .expect(200);
    expect(peerDecoyRead.body.issue.channel).toBe("teamxa/public");

    // 6. Custom schema with catastrophic backtracking regex pattern is rejected cleanly with 400
    await request(app)
      .post(`/api/companies/${companyId}/schemas`)
      .set("x-test-user-id", ownerUserId)
      .send({
        ref: "redos-test@1",
        jsonSchema: {
          type: "object",
          properties: {
            token: { type: "string", pattern: "^(a+)+$" },
          },
        },
      })
      .expect(400);
  });

  it("9. exposes headless issue and comment fields on canonical /api/issues routes, gates channelPath on canAccessChannel, and never serializes claimTokenHash", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }),
    );
    app.use("/api", issueRoutes(db, { deploymentMode: "authenticated" } as any));
    app.use(errorHandler);

    const createdTask = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .set("x-paperclip-actor-profile", "lead")
      .send({
        channel: "build/auth",
        kind: "task",
        text: "Verify SameSite=Lax refresh cookies",
        labels: { role: "worker", env: "staging" },
        resultSchema: "test-report@1",
      })
      .expect(201);

    const leaseExpiresAt = new Date("2099-01-01T00:15:00.000Z");
    await db
      .update(issues)
      .set({
        status: "in_progress",
        claimEpoch: 2,
        claimAttemptCount: 1,
        claimTokenHash: "sha256:super-secret-claim-token-hash",
        claimHolderProfile: "worker-1",
        claimLeasedAt: new Date("2099-01-01T00:00:00.000Z"),
        claimLeaseExpiresAt: leaseExpiresAt,
      })
      .where(eq(issues.id, createdTask.body.id));

    await request(app)
      .post(`/api/issues/${createdTask.body.identifier}/comments`)
      .set("x-test-user-id", ownerUserId)
      .set("x-paperclip-actor-profile", "ci-bot")
      .send({
        body: "All auth cookie checks passed.",
        kvLabels: { status: "fixed" },
        blocks: [
          {
            schema: "test-report",
            version: 1,
            data: { passed: true, total: 12, failed: 0 },
          },
        ],
      })
      .expect(201);

    const detailRes = await request(app)
      .get(`/api/issues/${createdTask.body.id}`)
      .set("x-test-user-id", ownerUserId)
      .set("sec-fetch-mode", "cors")
      .expect(200);

    expect("claimTokenHash" in detailRes.body).toBe(false);
    expect(JSON.stringify(detailRes.body)).not.toContain("super-secret-claim-token-hash");
    expect(detailRes.body.channelPath).toBe("build/auth");
    expect(detailRes.body.createdByProfile).toBe("lead");
    expect(detailRes.body.kvLabels).toEqual({ role: "worker", env: "staging" });
    expect(detailRes.body.resultSchemaRef).toBe("test-report@1");
    expect(detailRes.body.claimEpoch).toBe(2);
    expect(detailRes.body.claimHolderProfile).toBe("worker-1");
    expect(detailRes.body.claimAttemptCount).toBe(1);

    // Direct canonical issueRoutes also gates channelPath on canAccessChannel and actor scopes
    const canonicalOnlyApp = express();
    canonicalOnlyApp.use(express.json());
    canonicalOnlyApp.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    canonicalOnlyApp.use("/api", issueRoutes(db, { deploymentMode: "authenticated" } as any));
    canonicalOnlyApp.use(errorHandler);

    const scopedDetailRes = await request(canonicalOnlyApp)
      .get(`/api/issues/${createdTask.body.id}`)
      .set("x-test-user-id", peerUserId)
      .set("x-paperclip-actor-scopes", JSON.stringify({ channels: ["ops/*"] }))
      .expect(200);
    expect(scopedDetailRes.body.channelPath).toBeNull();
    expect("claimTokenHash" in scopedDetailRes.body).toBe(false);

    // Private channel attached to an open issue resolves channelPath: null for non-member peer
    const privChannelRes = await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "sec/internal", visibility: "private" })
      .expect(201);
    const [crossLinkedIssue] = await db
      .insert(issues)
      .values({
        companyId,
        channelId: privChannelRes.body.id,
        visibility: "open",
        scope: "board",
        title: "Board task referencing restricted channel",
        status: "todo",
        claimTokenHash: "sha256:another-secret-hash",
        createdByUserId: ownerUserId,
      })
      .returning();

    // Non-member peer cannot read private-channel issue (404), while channel owner resolves channelPath cleanly
    await request(canonicalOnlyApp)
      .get(`/api/issues/${crossLinkedIssue!.id}`)
      .set("x-test-user-id", peerUserId)
      .expect(404);

    const ownerCrossRead = await request(app)
      .get(`/api/issues/${crossLinkedIssue!.id}`)
      .set("x-test-user-id", ownerUserId)
      .set("sec-fetch-mode", "cors")
      .expect(200);
    expect(ownerCrossRead.body.channelPath).toBe("sec/internal");
    expect("claimTokenHash" in ownerCrossRead.body).toBe(false);

    // PATCH /api/issues/:id and GET /api/companies/:companyId/issues never serialize claimTokenHash
    const patchRes = await request(app)
      .patch(`/api/issues/${crossLinkedIssue!.id}`)
      .set("x-test-user-id", ownerUserId)
      .send({ priority: "high" })
      .expect(200);
    expect("claimTokenHash" in patchRes.body).toBe(false);
    expect(patchRes.body.channelPath).toBe("sec/internal");

    const fullListRes = await request(app)
      .get(`/api/companies/${companyId}/issues`)
      .set("x-test-user-id", peerUserId)
      .expect(200);
    for (const row of fullListRes.body) {
      expect("claimTokenHash" in row).toBe(false);
    }

    // GET /api/issues/:id/comments returns actorProfile, kvLabels, and schemaBlocks
    const commentsRes = await request(app)
      .get(`/api/issues/${createdTask.body.id}/comments?order=asc`)
      .set("x-test-user-id", ownerUserId)
      .expect(200);
    expect(commentsRes.body).toHaveLength(1);
    expect(commentsRes.body[0].actorProfile).toBe("ci-bot");
    expect(commentsRes.body[0].kvLabels).toEqual({ status: "fixed" });
    expect(commentsRes.body[0].schemaBlocks).toEqual([
      {
        schema: "test-report",
        version: 1,
        data: { passed: true, total: 12, failed: 0 },
      },
    ]);
  });

  it("10. self-heals drifted company issueCounter on channel post and batch create without O(N) pre-scans", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }),
    );
    app.use(errorHandler);

    const [companyRow] = await db
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, companyId));
    const prefix = companyRow!.issuePrefix;

    await db.insert(issues).values({
      companyId,
      title: "Imported legacy #50 without #1..49",
      status: "backlog",
      scope: "board",
      issueNumber: 50,
      identifier: `${prefix}-50`,
      createdByUserId: ownerUserId,
    });
    await db
      .update(companies)
      .set({ issueCounter: 0 })
      .where(eq(companies.id, companyId));

    const postRes = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .set("x-paperclip-actor-profile", "perf-bot")
      .send({
        channel: "eng/perf",
        text: "Post after non-colliding drifted counter",
        labels: { env: "prod" },
        tagLabels: ["fast-path"],
      })
      .expect(201);

    expect(postRes.body.identifier).toBe(`${prefix}-51`);
    expect(postRes.body.channel).toBe("eng/perf");
    expect(postRes.body.kvLabels).toEqual({ env: "prod", "fast-path": "" });
    expect(postRes.body.tagLabels).toEqual(["fast-path"]);
    expect(postRes.body.actorProfile).toBe("perf-bot");

    await db.insert(issues).values({
      companyId,
      title: "Lone backdated imported #95 without #52..94",
      status: "backlog",
      scope: "board",
      issueNumber: 95,
      identifier: `${prefix}-95`,
      createdByUserId: ownerUserId,
      createdAt: new Date("2000-01-01T00:00:00.000Z"),
      updatedAt: new Date("2000-01-01T00:00:00.000Z"),
    });

    const batchRes = await request(app)
      .post(`/api/companies/${companyId}/issues/batch`)
      .set("x-test-user-id", ownerUserId)
      .send({
        channel: "eng/perf",
        tasks: [
          { key: "t1", title: "Batch task 1" },
          { key: "t2", title: "Batch task 2", needs: ["t1"] },
        ],
      })
      .expect(201);

    expect(batchRes.body.tasks.map((t: { identifier: string }) => t.identifier)).toEqual([
      `${prefix}-96`,
      `${prefix}-97`,
    ]);

    const [concurrentPost, concurrentBatch] = await Promise.all([
      request(app)
        .post(`/api/companies/${companyId}/channels/posts`)
        .set("x-test-user-id", ownerUserId)
        .send({
          channel: "eng/perf",
          text: "Concurrent tagged post",
          tagLabels: ["shared-concurrent-z", "shared-concurrent-a"],
        }),
      request(app)
        .post(`/api/companies/${companyId}/issues/batch`)
        .set("x-test-user-id", ownerUserId)
        .send({
          channel: "eng/perf",
          tasks: [
            {
              key: "ct1",
              title: "Concurrent tagged batch task",
              tagLabels: ["shared-concurrent-a", "shared-concurrent-z"],
            },
          ],
        }),
    ]);
    expect(concurrentPost.status).toBe(201);
    expect(concurrentBatch.status).toBe(201);
    expect(concurrentPost.body.tagLabels.sort()).toEqual([
      "shared-concurrent-a",
      "shared-concurrent-z",
    ]);

    await db.insert(agents).values([
      {
        companyId,
        name: "\t雪\t",
        role: "engineer",
        status: "idle",
      },
      {
        companyId,
        name: "\tguardian-bot\t",
        role: "engineer",
        status: "idle",
      },
    ]);

    const tabReservedRes = await request(app)
      .post(`/api/companies/${companyId}/channels/posts`)
      .set("x-test-user-id", ownerUserId)
      .set("x-paperclip-actor-profile", "guardian-bot")
      .send({ channel: "eng/perf", text: "Should collide with tab-padded agent" });
    expect(tabReservedRes.status).toBe(409);
    expect(tabReservedRes.body.code).toBe("profile_matches_registered_agent");

    await expect(
      resolveHeadlessActor(
        db,
        {
          actor: {
            type: "board",
            userId: ownerUserId,
            source: "session",
            companyIds: [companyId],
            isInstanceAdmin: false,
          },
          header: (name: string) =>
            name.toLowerCase() === "x-paperclip-actor-profile" ? "雪" : undefined,
        } as any,
        companyId,
        { deploymentMode: "authenticated", requiredAction: "post" },
      ),
    ).rejects.toMatchObject({
      status: 409,
    });
  });

  it("11. coalesces concurrent channel posts and thread replies with gapless PAP-N identifiers, per-item error isolation, and debounced channel activity", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }),
    );
    app.use(errorHandler);

    await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "general" })
      .expect(201);

    const vaultRes = await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "vault", visibility: "private" })
      .expect(201);

    const sharedVaultRes = await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "shared-vault", visibility: "private" })
      .expect(201);
    await db.insert(channelAccessMembers).values({
      companyId,
      channelId: sharedVaultRes.body.id as string,
      subjectType: "user",
      subjectId: peerUserId,
    });

    const archivedRes = await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "legacy/archived" })
      .expect(201);
    await db
      .update(channels)
      .set({ archivedAt: new Date() })
      .where(eq(channels.id, archivedRes.body.id as string));

    const [lockedProj] = await db
      .insert(projects)
      .values({ companyId, name: "Secret Project", visibility: "private" })
      .returning();

    const postBurst = [
      ...Array.from({ length: 5 }, (_, idx) =>
        request(app)
          .post(`/api/companies/${companyId}/channels/posts`)
          .set("x-test-user-id", ownerUserId)
          .send({ channel: "general", text: `General burst ${idx}` }),
      ),
      ...Array.from({ length: 3 }, (_, idx) =>
        request(app)
          .post(`/api/companies/${companyId}/channels/posts`)
          .set("x-test-user-id", ownerUserId)
          .send({
            channel: "burst/auto-sub",
            status: "todo",
            title: `Burst task ${idx}`,
            labels: { lane: "fast" },
            tagLabels: ["burst-tag-b", "burst-tag-a"],
          }),
      ),
      request(app)
        .post(`/api/companies/${companyId}/channels/posts`)
        .set("x-test-user-id", ownerUserId)
        .send({ channel: "vault", text: "Authorized private post" }),
      request(app)
        .post(`/api/companies/${companyId}/channels/posts`)
        .set("x-test-user-id", ownerUserId)
        .send({
          channel: "general",
          text: "Idempotent sibling post",
          idempotencyKey: "burst-idem-key-1",
        }),
      request(app)
        .post(`/api/companies/${companyId}/channels/posts`)
        .set("x-test-user-id", ownerUserId)
        .send({ channel: "shared-vault/sub", text: "Owner creates private child" }),
      request(app)
        .post(`/api/companies/${companyId}/channels/posts`)
        .set("x-test-user-id", peerUserId)
        .send({ channel: "shared-vault/sub", text: "Peer races on private child" }),
      request(app)
        .post(`/api/companies/${companyId}/channels/posts`)
        .set("x-test-user-id", peerUserId)
        .send({ channel: "vault", text: "Unauthorized private post" }),
      request(app)
        .post(`/api/companies/${companyId}/channels/posts`)
        .set("x-test-user-id", ownerUserId)
        .send({ channel: "legacy/archived", text: "Post to archived channel" }),
      request(app)
        .post(`/api/companies/${companyId}/channels/posts`)
        .set("x-test-user-id", peerUserId)
        .send({
          channel: "general",
          text: "Post with inaccessible project",
          projectId: lockedProj!.id,
        }),
      request(app)
        .post(`/api/companies/${companyId}/channels/posts`)
        .set("x-test-user-id", ownerUserId)
        .send({
          channel: "general",
          status: "todo",
          title: "Unknown assignee task",
          for: "missing-agent-handle",
        }),
    ];

    const burstResponses = await Promise.all(postBurst);
    const generalBurstRes = burstResponses.slice(0, 5);
    const autoSubBurstRes = burstResponses.slice(5, 8);
    const validVaultRes = burstResponses[8]!;
    const validIdemRes = burstResponses[9]!;
    const ownerChildRes = burstResponses[10]!;
    const peerChildRes = burstResponses[11]!;
    const unauthVaultRes = burstResponses[12]!;
    const archivedPostRes = burstResponses[13]!;
    const inaccessibleProjRes = burstResponses[14]!;
    const unknownAssigneeRes = burstResponses[15]!;

    for (const res of generalBurstRes) {
      expect(res.status).toBe(201);
    }
    for (const res of autoSubBurstRes) {
      expect(res.status).toBe(201);
    }
    expect(validVaultRes.status).toBe(201);
    expect(validIdemRes.status).toBe(201);
    expect([ownerChildRes.status, peerChildRes.status].sort()).toEqual([201, 404]);
    expect(unauthVaultRes.status).toBe(404);
    expect(archivedPostRes.status).toBe(404);
    expect(inaccessibleProjRes.status).toBe(404);
    expect(unknownAssigneeRes.status).toBe(404);

    const createdPosts = burstResponses.filter((r) => r.status === 201);
    expect(createdPosts).toHaveLength(11);

    const [companyRow] = await db
      .select({ issuePrefix: companies.issuePrefix, issueCounter: companies.issueCounter })
      .from(companies)
      .where(eq(companies.id, companyId));
    const orderedCreatedPosts = [...createdPosts].sort(
      (a, b) =>
        Number(String(a.body.identifier).split("-").pop()) -
        Number(String(b.body.identifier).split("-").pop()),
    );
    const mintedNumbers = orderedCreatedPosts.map((r) =>
      Number(String(r.body.identifier).split("-").pop()),
    );

    expect(mintedNumbers).toEqual(Array.from({ length: 11 }, (_, idx) => idx + 1));
    expect(companyRow!.issueCounter).toBe(11);

    const postBoundMs = Date.now();
    for (const created of orderedCreatedPosts) {
      expect(Date.parse(created.body.createdAt as string)).toBeLessThanOrEqual(postBoundMs);
    }

    const generalThreadsRes = await request(app)
      .get(`/api/companies/${companyId}/channels/threads`)
      .set("x-test-user-id", ownerUserId)
      .query({ channel: "general" })
      .expect(200);
    const generalItems = generalThreadsRes.body.items as Array<{
      id: string;
      identifier: string;
      createdAt: string;
    }>;
    expect(generalItems).toHaveLength(6);
    const generalIssueNumbers = generalItems.map((t) =>
      Number(String(t.identifier).split("-").pop()),
    );
    for (let i = 1; i < generalIssueNumbers.length; i += 1) {
      expect(generalIssueNumbers[i]!).toBeLessThan(generalIssueNumbers[i - 1]!);
    }

    const oldestGeneralPost = generalItems[generalItems.length - 1]!;
    const afterOldestGeneralRes = await request(app)
      .get(`/api/companies/${companyId}/channels/threads`)
      .set("x-test-user-id", ownerUserId)
      .query({ channel: "general", after: oldestGeneralPost.id })
      .expect(200);
    expect(afterOldestGeneralRes.body.items).toHaveLength(5);

    const anchorThread = autoSubBurstRes[0]!;
    expect(anchorThread.body.tagLabels).toEqual(["burst-tag-a", "burst-tag-b"]);
    expect(anchorThread.body.kvLabels).toEqual({
      lane: "fast",
      "burst-tag-a": "",
      "burst-tag-b": "",
    });

    const [autoSubChannel] = await db
      .select()
      .from(channels)
      .where(and(eq(channels.companyId, companyId), eq(channels.path, "burst/auto-sub")));
    const controlledBase = new Date("2099-01-01T00:00:00.000Z");
    await db
      .update(channels)
      .set({ lastActivityAt: controlledBase })
      .where(eq(channels.id, autoSubChannel!.id));

    await touchChannelsLastActivity(
      db,
      [autoSubChannel!.id],
      new Date("2099-01-01T00:00:00.100Z"),
    );
    const [withinDebounceRow] = await db
      .select({ lastActivityAt: channels.lastActivityAt })
      .from(channels)
      .where(eq(channels.id, autoSubChannel!.id));
    expect(withinDebounceRow!.lastActivityAt.toISOString()).toBe(
      "2099-01-01T00:00:00.000Z",
    );

    await touchChannelsLastActivity(
      db,
      [autoSubChannel!.id],
      new Date("2099-01-01T00:00:00.300Z"),
    );
    const [afterDebounceRow] = await db
      .select({ lastActivityAt: channels.lastActivityAt })
      .from(channels)
      .where(eq(channels.id, autoSubChannel!.id));
    expect(afterDebounceRow!.lastActivityAt.toISOString()).toBe(
      "2099-01-01T00:00:00.300Z",
    );

    const staleTimestamp = new Date("2000-01-01T00:00:00.000Z");
    await db
      .update(channels)
      .set({ lastActivityAt: staleTimestamp })
      .where(eq(channels.id, autoSubChannel!.id));

    const replyBurst = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        request(app)
          .post(`/api/issues/${anchorThread.body.identifier}/comments`)
          .set("x-test-user-id", ownerUserId)
          .send({
            text: `Concurrent reply ${idx}`,
            labels: { seq_hint: String(idx) },
          }),
      ),
    );
    for (const r of replyBurst) {
      expect(r.status).toBe(201);
    }
    const replyIds = new Set(replyBurst.map((r) => r.body.id as string));
    const replyCursors = new Set(replyBurst.map((r) => r.body.cursor as string));
    expect(replyIds.size).toBe(12);
    expect(replyCursors.size).toBe(12);

    const repliesSortedBySeq = [...replyBurst].sort(
      (a, b) =>
        Number(String(a.body.cursor).replace("evt_", "")) -
        Number(String(b.body.cursor).replace("evt_", "")),
    );
    const replyBoundMs = Date.now();
    for (const r of repliesSortedBySeq) {
      expect(Date.parse(r.body.createdAt as string)).toBeLessThanOrEqual(replyBoundMs);
    }
    for (let i = 1; i < repliesSortedBySeq.length; i += 1) {
      const prevTime = Date.parse(repliesSortedBySeq[i - 1]!.body.createdAt as string);
      const currTime = Date.parse(repliesSortedBySeq[i]!.body.createdAt as string);
      expect(currTime).toBeGreaterThanOrEqual(prevTime);
      if (currTime === prevTime) {
        expect(String(repliesSortedBySeq[i]!.body.id) > String(repliesSortedBySeq[i - 1]!.body.id)).toBe(true);
      }
    }

    const latestBurstReply = repliesSortedBySeq[repliesSortedBySeq.length - 1]!;
    const serializedAfterValid = await request(app)
      .post(`/api/issues/${anchorThread.body.identifier}/comments`)
      .set("x-test-user-id", ownerUserId)
      .send({
        text: "Serialized reply after coalesced burst",
        after: latestBurstReply.body.id,
      })
      .expect(201);
    expect(serializedAfterValid.body.identifier).toBe(anchorThread.body.identifier);

    const serializedAfterStale = await request(app)
      .post(`/api/issues/${anchorThread.body.identifier}/comments`)
      .set("x-test-user-id", ownerUserId)
      .send({
        text: "Stale reply reusing pre-serialized cursor",
        after: latestBurstReply.body.id,
      })
      .expect(409);
    expect(serializedAfterStale.body.code).toBe("stale_reply_cursor");
    expect(serializedAfterStale.body.details.latestCommentId).toBe(
      serializedAfterValid.body.id,
    );

    const threadDetailRes = await request(app)
      .get(`/api/issues/${anchorThread.body.identifier}`)
      .set("x-test-user-id", ownerUserId)
      .query({ view: "thread" })
      .expect(200);
    const orderedThreadCommentIds = (
      threadDetailRes.body.comments as Array<{ id: string }>
    ).map((c) => c.id);
    expect(orderedThreadCommentIds).toEqual([
      ...repliesSortedBySeq.map((r) => r.body.id as string),
      serializedAfterValid.body.id as string,
    ]);

    const [afterFirstReplyBurst] = await db
      .select({ lastActivityAt: channels.lastActivityAt })
      .from(channels)
      .where(eq(channels.id, autoSubChannel!.id));
    expect(afterFirstReplyBurst!.lastActivityAt.getTime()).toBeGreaterThan(
      staleTimestamp.getTime(),
    );

    const futurePinnedActivity = new Date("2099-06-01T00:00:00.000Z");
    await db
      .update(channels)
      .set({ lastActivityAt: futurePinnedActivity })
      .where(eq(channels.id, autoSubChannel!.id));

    const immediateFollowup = await request(app)
      .post(`/api/issues/${anchorThread.body.identifier}/comments`)
      .set("x-test-user-id", ownerUserId)
      .send({ text: "Immediate debounced followup" })
      .expect(201);
    expect(immediateFollowup.body.identifier).toBe(anchorThread.body.identifier);

    const [afterSkippedTouch] = await db
      .select({ lastActivityAt: channels.lastActivityAt })
      .from(channels)
      .where(eq(channels.id, autoSubChannel!.id));
    expect(afterSkippedTouch!.lastActivityAt.toISOString()).toBe(
      futurePinnedActivity.toISOString(),
    );

    const observedByHealthySubscriber: string[] = [];
    const unsubThrowing = subscribeCompanyBoardEvents(companyId, () => {
      throw new Error("simulated post-commit subscriber crash");
    });
    const unsubHealthy = subscribeCompanyBoardEvents(companyId, (evt) => {
      observedByHealthySubscriber.push(evt.type);
    });

    try {
      const [postWithThrowingSub1, postWithThrowingSub2] = await Promise.all([
        request(app)
          .post(`/api/companies/${companyId}/channels/posts`)
          .set("x-test-user-id", ownerUserId)
          .send({ channel: "general", text: "No-dup post 1" }),
        request(app)
          .post(`/api/companies/${companyId}/channels/posts`)
          .set("x-test-user-id", ownerUserId)
          .send({ channel: "general", text: "No-dup post 2" }),
      ]);
      expect(postWithThrowingSub1.status).toBe(201);
      expect(postWithThrowingSub2.status).toBe(201);

      const [replyWithThrowingSub1, replyWithThrowingSub2] = await Promise.all([
        request(app)
          .post(`/api/issues/${anchorThread.body.identifier}/comments`)
          .set("x-test-user-id", ownerUserId)
          .send({ text: "No-dup reply 1" }),
        request(app)
          .post(`/api/issues/${anchorThread.body.identifier}/comments`)
          .set("x-test-user-id", ownerUserId)
          .send({ text: "No-dup reply 2" }),
      ]);
      expect(replyWithThrowingSub1.status).toBe(201);
      expect(replyWithThrowingSub2.status).toBe(201);
    } finally {
      unsubThrowing();
      unsubHealthy();
    }

    expect(observedByHealthySubscriber).toEqual([
      "thread.posted",
      "thread.posted",
      "comment.posted",
      "comment.posted",
    ]);

    const totalIssuesInCompany = await db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.companyId, companyId));
    expect(totalIssuesInCompany).toHaveLength(13);

    const totalCommentsOnAnchor = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(eq(issueComments.issueId, anchorThread.body.id as string));
    expect(totalCommentsOnAnchor).toHaveLength(16);

    const storedEvents = await db
      .select({
        seq: boardEvents.seq,
        eventType: boardEvents.eventType,
        issueId: boardEvents.issueId,
        payload: boardEvents.payload,
      })
      .from(boardEvents)
      .where(eq(boardEvents.companyId, companyId))
      .orderBy(boardEvents.seq);
    const seqs = storedEvents.map((e) => Number(e.seq));
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }

    const commentEventsForAnchor = storedEvents.filter(
      (e) => e.eventType === "comment.posted" && e.issueId === anchorThread.body.id,
    );
    expect(commentEventsForAnchor).toHaveLength(16);
    for (const evt of commentEventsForAnchor) {
      const payload = evt.payload as Record<string, unknown>;
      expect(payload.kvLabels).toEqual({
        lane: "fast",
        "burst-tag-a": "",
        "burst-tag-b": "",
      });
      expect(payload.tagLabels).toEqual(["burst-tag-a", "burst-tag-b"]);
    }
    expect(vaultRes.body.visibility).toBe("private");
  });

  it("12. replays solo items on real database insert failure and orders coalesced batches waiting behind serialized replies", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }),
    );
    app.use(errorHandler);

    const generalRes = await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "general" })
      .expect(201);
    const generalChannelId = generalRes.body.id as string;

    const actor = await resolveHeadlessActor(
      db,
      {
        actor: {
          type: "board",
          userId: ownerUserId,
          source: "session",
          companyIds: [companyId],
          isInstanceAdmin: false,
        },
        header: () => undefined,
      } as any,
      companyId,
      { deploymentMode: "authenticated", requiredAction: "post" },
    );

    const makePostInput = (title: string) => ({
      actor,
      channelPath: "general",
      requestedStatus: "backlog" as const,
      resolvedTitle: title,
      resolvedDescription: null,
      projectIdInput: undefined,
      board: false,
      priority: "medium" as const,
      forInput: undefined,
      assigneeAgentIdInput: undefined,
      mergedKvLabels: {},
      tagLabelsInput: [],
      validatedBlocks: [],
      resolvedResultSchemaRef: null,
    });

    const postWarmup = executeCoalescedChannelPost(
      db,
      companyId,
      makePostInput("Warmup post"),
    );
    const postValidA = executeCoalescedChannelPost(
      db,
      companyId,
      makePostInput("Fallback post A"),
    );
    const postNulByte = executeCoalescedChannelPost(
      db,
      companyId,
      makePostInput("Invalid\u0000post"),
    );
    const postValidB = executeCoalescedChannelPost(
      db,
      companyId,
      makePostInput("Fallback post B"),
    );

    const [pWarmup, pA, pBad, pB] = await Promise.allSettled([
      postWarmup,
      postValidA,
      postNulByte,
      postValidB,
    ]);
    expect(pWarmup.status).toBe("fulfilled");
    expect(pA.status).toBe("fulfilled");
    expect(pBad.status).toBe("rejected");
    expect(pB.status).toBe("fulfilled");

    if (
      pWarmup.status !== "fulfilled" ||
      pA.status !== "fulfilled" ||
      pB.status !== "fulfilled"
    ) {
      throw new Error("Expected valid sibling posts to succeed via solo fallback");
    }

    const postNumbers = [pWarmup.value, pA.value, pB.value]
      .map((r) => Number(String(r.issue.identifier).split("-").pop()))
      .sort((a, b) => a - b);
    expect(postNumbers).toEqual([1, 2, 3]);

    const targetIssue = {
      id: pWarmup.value.issue.id,
      identifier: pWarmup.value.issue.identifier,
      companyId,
      channelId: generalChannelId,
      kvLabels: {},
    };
    const makeCommentInput = (bodyText: string) => ({
      actor,
      targetIssue,
      channelPath: "general",
      authorUserId: ownerUserId,
      bodyText,
      mergedKvLabels: {},
      validatedBlocks: [],
      internal: false,
    });

    const replyWarmup = executeCoalescedHeadlessComment(
      db,
      companyId,
      makeCommentInput("Warmup reply"),
    );
    const replyValidA = executeCoalescedHeadlessComment(
      db,
      companyId,
      makeCommentInput("Fallback reply A"),
    );
    const replyNulByte = executeCoalescedHeadlessComment(
      db,
      companyId,
      makeCommentInput("Invalid\u0000reply"),
    );
    const replyValidB = executeCoalescedHeadlessComment(
      db,
      companyId,
      makeCommentInput("Fallback reply B"),
    );

    const [cWarmup, cA, cBad, cB] = await Promise.allSettled([
      replyWarmup,
      replyValidA,
      replyNulByte,
      replyValidB,
    ]);
    expect(cWarmup.status).toBe("fulfilled");
    expect(cA.status).toBe("fulfilled");
    expect(cBad.status).toBe("rejected");
    expect(cB.status).toBe("fulfilled");

    let notifyLocked!: () => void;
    const lockedReady = new Promise<void>((resolve) => {
      notifyLocked = resolve;
    });
    let releaseSerializedLock!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      releaseSerializedLock = resolve;
    });

    const serializedTxPromise = db.transaction(async (tx) => {
      await tx
        .select({ id: issues.id })
        .from(issues)
        .where(eq(issues.id, targetIssue.id))
        .for("update");
      notifyLocked();
      await releaseGate;
      const now = new Date();
      const [inserted] = await tx
        .insert(issueComments)
        .values({
          id: mintTimeOrderedUuid(now.getTime()),
          companyId,
          issueId: targetIssue.id,
          authorUserId: ownerUserId,
          authorType: "user",
          body: "Serialized reply holding FOR UPDATE first",
          kvLabels: {},
          schemaBlocks: [],
          noSync: false,
          createdAt: now,
          updatedAt: now,
        })
        .returning({
          id: issueComments.id,
          createdAt: issueComments.createdAt,
        });
      await tx
        .update(issues)
        .set({ updatedAt: now })
        .where(eq(issues.id, targetIssue.id));
      return inserted!;
    });

    await lockedReady;
    const waitingBatchPromises = [
      executeCoalescedHeadlessComment(db, companyId, makeCommentInput("Waiting batch 1")),
      executeCoalescedHeadlessComment(db, companyId, makeCommentInput("Waiting batch 2")),
    ];
    await new Promise((r) => setTimeout(r, 25));
    releaseSerializedLock();

    const serializedInserted = await serializedTxPromise;
    const waitingResults = await Promise.all(waitingBatchPromises);

    for (const wr of waitingResults) {
      const waitMs = Date.parse(wr.comment.createdAt);
      const serMs = serializedInserted.createdAt.getTime();
      expect(waitMs).toBeGreaterThanOrEqual(serMs);
      if (waitMs === serMs) {
        expect(wr.comment.id > serializedInserted.id).toBe(true);
      }
    }

    const staleCheckAfterWait = await request(app)
      .post(`/api/issues/${targetIssue.identifier}/comments`)
      .set("x-test-user-id", ownerUserId)
      .send({
        text: "Should detect waiting batch that committed after serialized reply",
        after: serializedInserted.id,
      })
      .expect(409);
    expect(staleCheckAfterWait.body.code).toBe("stale_reply_cursor");
    expect(staleCheckAfterWait.body.details.latestCommentId).toBe(
      waitingResults[waitingResults.length - 1]!.comment.id,
    );
  });

  it("13. unifies legacy labels and kv_labels with empty-string tags, Asana swatches, KV option colors, and collision precedence", async () => {
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "local_trusted" }));
    app.use(
      "/api",
      headlessChannelsSchemasRoutes(db, { deploymentMode: "local_trusted" }),
    );
    app.use("/api", issueRoutes(db, { deploymentMode: "local_trusted" } as any));
    app.use(errorHandler);
    const svc = issueService(db);

    // 1. Create a tag catalog entry with Asana swatch id + a key=value option color entry
    const reviewLabelRes = await request(app)
      .post(`/api/companies/${companyId}/labels`)
      .send({ name: "Needs Review", color: "amber" })
      .expect(201);
    expect(reviewLabelRes.body.labelKey).toBe("needs-review");
    expect(reviewLabelRes.body.labelValue).toBeNull();
    expect(reviewLabelRes.body.color).toBe("#e2a026");

    const stageVerifiedLabelRes = await request(app)
      .post(`/api/companies/${companyId}/labels`)
      .send({ labelKey: "stage", labelValue: "verified", color: "emerald" })
      .expect(201);
    expect(stageVerifiedLabelRes.body.name).toBe("stage=verified");
    expect(stageVerifiedLabelRes.body.color).toBe("#2aa876");

    // Recolor via PATCH /api/labels/:labelId
    const recoloredStageRes = await request(app)
      .patch(`/api/labels/${stageVerifiedLabelRes.body.id}`)
      .send({ color: "purple" })
      .expect(200);
    expect(recoloredStageRes.body.color).toBe("#a855f7");

    // Create a colliding legacy tag named "stage"
    const stageTagLabel = await svc.createLabel(companyId, {
      name: "stage",
      color: "#6366f1",
    });

    // 2. Create an issue with valued `stage: "verified"` AND legacy `labelIds: [Needs Review, stage]`
    const created = await svc.create(companyId, {
      title: "Unified label test task",
      status: "todo",
      kvLabels: { stage: "verified" },
      labelIds: [reviewLabelRes.body.id, stageTagLabel!.id],
    });

    // Rule #3: valued `stage: "verified"` wins over bare `stage` tag; `needs-review` becomes `""`
    expect(created.kvLabels).toEqual({
      "needs-review": "",
      stage: "verified",
    });
    expect(created.labelIds).toEqual([reviewLabelRes.body.id]);

    // 3. Filtering by `?labelId` matches BOTH tag label AND `stage=verified` KV option label!
    const byTagList = await svc.list(companyId, { labelId: reviewLabelRes.body.id });
    expect(byTagList.map((i) => i.id)).toContain(created.id);

    const byKvOptionList = await svc.list(companyId, {
      labelId: stageVerifiedLabelRes.body.id,
    });
    expect(byKvOptionList.map((i) => i.id)).toContain(created.id);

    // 4. Setting an empty-string tag via CAS `/kv-labels` projects into `labelIds` and `tagLabels`
    const bugLabel = await svc.createLabel(companyId, {
      name: "Bug",
      color: "coral",
    });
    const casRes = await request(app)
      .patch(`/api/issues/${created.identifier}/kv-labels`)
      .send({
        set: { bug: "" },
        unset: ["needs-review"],
        if: { "needs-review": "", bug: null },
      })
      .expect(200);
    expect(casRes.body.kvLabels).toEqual({
      stage: "verified",
      bug: "",
    });

    const reloaded = await svc.getById(created.id);
    expect(reloaded?.labelIds).toEqual([bugLabel!.id]);
    expect(reloaded?.kvLabels).toEqual({
      stage: "verified",
      bug: "",
    });
  });

  it("14. records each queued caller's API key on coalesced posts and replies, not the key of the request that drains the queue", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, name: uid, email: `${uid}@example.test` },
          };
        },
      }),
    );
    app.use("/api", headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" }));
    app.use(errorHandler);

    const generalRes = await request(app)
      .post(`/api/companies/${companyId}/channels`)
      .set("x-test-user-id", ownerUserId)
      .send({ path: "general" })
      .expect(201);

    const sessionActor = await resolveHeadlessActor(
      db,
      {
        actor: {
          type: "board",
          userId: ownerUserId,
          source: "session",
          companyIds: [companyId],
          isInstanceAdmin: false,
        },
        header: () => undefined,
      } as any,
      companyId,
      { deploymentMode: "authenticated", requiredAction: "post" },
    );
    const keyA = randomUUID();
    const keyB = randomUUID();
    const drainingKey = randomUUID();
    const actorFor = (keyId: string | null) => ({ ...sessionActor, keyId });
    const makePostInput = (title: string, keyId: string | null, channelPath = "general") => ({
      actor: actorFor(keyId),
      channelPath,
      requestedStatus: "backlog" as const,
      resolvedTitle: title,
      resolvedDescription: null,
      projectIdInput: undefined,
      board: false,
      priority: "medium" as const,
      forInput: undefined,
      assigneeAgentIdInput: undefined,
      mergedKvLabels: {},
      tagLabelsInput: [],
      validatedBlocks: [],
      resolvedResultSchemaRef: null,
    });

    const posts = await withRequestActor(
      { type: "board", userId: ownerUserId, keyId: drainingKey, source: "board_key" },
      () => Promise.all([
        executeCoalescedChannelPost(db, companyId, makePostInput("Keyed post A", keyA)),
        executeCoalescedChannelPost(db, companyId, makePostInput("Keyed post B", keyB)),
        executeCoalescedChannelPost(db, companyId, makePostInput("Session post", null)),
        executeCoalescedChannelPost(db, companyId, makePostInput("Keyed new channel post", keyA, "keyed-created")),
        executeCoalescedChannelPost(db, companyId, makePostInput("Session new channel post", null, "session-created")),
      ]),
    );

    const targetIssue = {
      id: posts[0].issue.id,
      identifier: posts[0].issue.identifier,
      companyId,
      channelId: generalRes.body.id as string,
      kvLabels: {},
    };
    const makeCommentInput = (bodyText: string, keyId: string | null) => ({
      actor: actorFor(keyId),
      targetIssue,
      channelPath: "general",
      authorUserId: ownerUserId,
      bodyText,
      mergedKvLabels: {},
      validatedBlocks: [],
      internal: false,
    });
    const replies = await withRequestActor(
      { type: "board", userId: ownerUserId, keyId: drainingKey, source: "board_key" },
      () => Promise.all([
        executeCoalescedHeadlessComment(db, companyId, makeCommentInput("Keyed reply B", keyB)),
        executeCoalescedHeadlessComment(db, companyId, makeCommentInput("Session reply", null)),
      ]),
    );

    const rows = await db
      .select({ entityId: activityLog.entityId, action: activityLog.action, apiKeyId: activityLog.apiKeyId, details: activityLog.details })
      .from(activityLog)
      .where(eq(activityLog.companyId, companyId));
    const postKey = (issueId: string) =>
      rows.filter((r) => r.entityId === issueId && r.action !== "issue.comment_added").map((r) => r.apiKeyId);
    const replyKey = (commentId: string) =>
      rows.filter((r) => r.action === "issue.comment_added" && (r.details as { commentId?: string } | null)?.commentId === commentId).map((r) => r.apiKeyId);

    expect(postKey(posts[0].issue.id)).toEqual([keyA]);
    expect(postKey(posts[1].issue.id)).toEqual([keyB]);
    expect(postKey(posts[2].issue.id)).toEqual([null]);
    expect(replyKey(replies[0].comment.id)).toEqual([keyB]);
    expect(replyKey(replies[1].comment.id)).toEqual([null]);
    const channelKey = (path: string) =>
      rows.filter((r) => r.action === "channel.created" && (r.details as { path?: string } | null)?.path === path).map((r) => r.apiKeyId);
    expect(channelKey("keyed-created")).toEqual([keyA]);
    expect(channelKey("session-created")).toEqual([null]);
    expect(rows.some((r) => r.apiKeyId === drainingKey)).toBe(false);
  });

  it("15. records the caller's API key on task claims and assignments written outside a request context", async () => {
    const sessionActor = await resolveHeadlessActor(
      db,
      {
        actor: {
          type: "board",
          userId: ownerUserId,
          source: "session",
          companyIds: [companyId],
          isInstanceAdmin: false,
        },
        header: () => undefined,
      } as any,
      companyId,
      { deploymentMode: "authenticated", requiredAction: "tasks.claim" },
    );
    const claimKey = randomUUID();
    const assignKey = randomUUID();
    const [prefixRow] = await db.select({ issuePrefix: companies.issuePrefix }).from(companies).where(eq(companies.id, companyId));
    const [toClaim, toAssign] = await db
      .insert(issues)
      .values([1, 2].map((n) => ({
        companyId,
        title: `Keyed task ${n}`,
        status: "todo",
        scope: "board" as const,
        priority: "medium",
        issueNumber: 9000 + n,
        identifier: `${prefixRow!.issuePrefix}-${9000 + n}`,
      })))
      .returning();

    const claim = await claimTask(db, companyId, { ...sessionActor, keyId: claimKey }, { issueId: toClaim!.id, leaseSec: 30 });
    expect(claim?.issue.id).toBe(toClaim!.id);
    await assignTask(db, toAssign!.id, { ...sessionActor, keyId: assignKey }, { assigneeAgentId: reviewerAgentId });

    const rows = await db
      .select({ entityId: activityLog.entityId, action: activityLog.action, apiKeyId: activityLog.apiKeyId })
      .from(activityLog)
      .where(eq(activityLog.companyId, companyId));
    expect(rows.filter((r) => r.action === "issue.claimed").map((r) => [r.entityId, r.apiKeyId])).toEqual([[toClaim!.id, claimKey]]);
    expect(rows.filter((r) => r.action === "issue.assigned").map((r) => [r.entityId, r.apiKeyId])).toEqual([[toAssign!.id, assignKey]]);
  });
});

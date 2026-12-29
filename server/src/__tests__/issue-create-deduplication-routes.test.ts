import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueCreateIdempotencyKeys,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import {
  ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_DAYS,
  issueService,
  MAX_CHILD_ISSUES_CREATED_BY_HELPER,
} from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue create deduplication route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("issue create deduplication routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-create-deduplication-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueCreateIdempotencyKeys);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp() {
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "local_trusted" }));
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `D${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedParent(companyId: string) {
    const [parent] = await db.insert(issues).values({
      companyId,
      title: "Parent issue",
      status: "todo",
      priority: "medium",
    }).returning();
    return parent;
  }

  it("persists create-time blocker links and returns them in the created issue", async () => {
    const companyId = await seedCompany();
    const blocker = await seedParent(companyId);
    const app = createApp();

    const created = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        title: "Blocked launch work",
        status: "blocked",
        blockedByIssueIds: [blocker.id],
      })
      .expect(201);

    expect(created.body.blockedBy).toEqual([
      expect.objectContaining({
        id: blocker.id,
        identifier: blocker.identifier,
        title: blocker.title,
      }),
    ]);

    const fetched = await request(app)
      .get(`/api/issues/${created.body.id}`)
      .expect(200);

    expect(fetched.body.blockedBy).toEqual([
      expect.objectContaining({
        id: blocker.id,
        identifier: blocker.identifier,
        title: blocker.title,
      }),
    ]);
  });

  it("replays the existing issue for the same company idempotency key", async () => {
    const companyId = await seedCompany();
    const parent = await seedParent(companyId);
    const app = createApp();

    const first = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ parentId: parent.id, title: "Prepare release", idempotencyKey: "run-1:prepare-release" })
      .expect(201);
    const replay = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({
        parentId: parent.id,
        title: "Different retry payload",
        idempotencyKey: "run-1:prepare-release",
        allowDuplicate: true,
      })
      .expect(200);

    expect(replay.body).toMatchObject({
      id: first.body.id,
      title: "Prepare release",
      deduplicated: true,
      deduplicationReason: "idempotency_key",
    });
    expect(await db.select().from(issueCreateIdempotencyKeys)).toHaveLength(1);
  });

  it("expires old idempotency keys before replay lookup", async () => {
    const companyId = await seedCompany();
    const parent = await seedParent(companyId);
    const app = createApp();
    const oldIssueId = randomUUID();
    const idempotencyKey = "run-1:expired-retry";
    const expiredCreatedAt = new Date(
      Date.now() - (ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000,
    );
    await db.insert(issues).values({
      id: oldIssueId,
      companyId,
      parentId: parent.id,
      title: "Expired retry target",
      status: "todo",
      priority: "medium",
    });
    await db.insert(issueCreateIdempotencyKeys).values({
      companyId,
      idempotencyKey,
      issueId: oldIssueId,
      createdAt: expiredCreatedAt,
    });

    const recreated = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ parentId: parent.id, title: "Expired retry creates new work", idempotencyKey })
      .expect(201);

    const rows = await db.select().from(issueCreateIdempotencyKeys);
    expect(recreated.body.id).not.toBe(oldIssueId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId,
      idempotencyKey,
      issueId: recreated.body.id,
    });
  });

  it("returns a recent open sibling whose normalized title matches", async () => {
    const companyId = await seedCompany();
    const parent = await seedParent(companyId);
    const app = createApp();

    const first = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ parentId: parent.id, title: "Create   a single PR" })
      .expect(201);
    const duplicate = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ parentId: parent.id, title: "  create a SINGLE pr  " })
      .expect(200);

    expect(duplicate.body).toMatchObject({
      id: first.body.id,
      deduplicated: true,
      deduplicationReason: "recent_open_title",
    });
  });

  it("serializes keyed and title-only creates for the same issue", async () => {
    const companyId = await seedCompany();
    const parent = await seedParent(companyId);
    const app = createApp();

    const [keyed, titleOnly] = await Promise.all([
      request(app)
        .post(`/api/companies/${companyId}/issues`)
        .send({ parentId: parent.id, title: "Coordinate launch", idempotencyKey: "run-2:coordinate-launch" }),
      request(app)
        .post(`/api/companies/${companyId}/issues`)
        .send({ parentId: parent.id, title: "Coordinate launch" }),
    ]);

    expect([keyed.status, titleOnly.status].sort()).toEqual([200, 201]);
    expect(keyed.body.id).toBe(titleOnly.body.id);
    expect([keyed, titleOnly].find((response) => response.status === 200)?.body).toMatchObject({
      deduplicated: true,
      deduplicationReason: "recent_open_title",
    });
    expect(await db.select().from(issues).where(eq(issues.parentId, parent.id))).toHaveLength(1);
    expect(await db.select().from(issueCreateIdempotencyKeys)).toEqual([
      expect.objectContaining({ issueId: keyed.body.id, idempotencyKey: "run-2:coordinate-launch" }),
    ]);

    const replay = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ parentId: parent.id, title: "Different title", idempotencyKey: "run-2:coordinate-launch" })
      .expect(200);
    expect(replay.body).toMatchObject({
      id: keyed.body.id,
      deduplicated: true,
      deduplicationReason: "idempotency_key",
    });
  });

  it("allows an explicit duplicate create", async () => {
    const companyId = await seedCompany();
    const parent = await seedParent(companyId);
    const app = createApp();

    const first = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ parentId: parent.id, title: "Investigate incident" })
      .expect(201);
    const duplicate = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ parentId: parent.id, title: "Investigate incident", allowDuplicate: true })
      .expect(201);

    expect(duplicate.body.id).not.toBe(first.body.id);
  });

  it("does not apply the route soft guard to internal service creates", async () => {
    const companyId = await seedCompany();
    const parent = await seedParent(companyId);
    const svc = issueService(db);

    const first = await svc.create(companyId, {
      parentId: parent.id,
      title: "System-generated follow-up",
      status: "todo",
      priority: "medium",
    });
    const second = await svc.create(companyId, {
      parentId: parent.id,
      title: "System-generated follow-up",
      status: "todo",
      priority: "medium",
    });

    expect(second.id).not.toBe(first.id);
  });

  it("does not let closed or older issues block a recreate", async () => {
    const companyId = await seedCompany();
    const parent = await seedParent(companyId);
    const app = createApp();
    const oldIssueId = randomUUID();
    const closedIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: oldIssueId,
        companyId,
        parentId: parent.id,
        title: "Retry old work",
        status: "todo",
        priority: "medium",
        createdAt: new Date(Date.now() - 49 * 60 * 60 * 1000),
      },
      {
        id: closedIssueId,
        companyId,
        parentId: parent.id,
        title: "Retry closed work",
        status: "done",
        priority: "medium",
      },
    ]);

    const recreatedOld = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ parentId: parent.id, title: "Retry old work" })
      .expect(201);
    const recreatedClosed = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ parentId: parent.id, title: "Retry closed work" })
      .expect(201);

    expect(recreatedOld.body.id).not.toBe(oldIssueId);
    expect(recreatedClosed.body.id).not.toBe(closedIssueId);
  });

  it("stores the request run header on manual creates", async () => {
    const companyId = await seedCompany();
    const parent = await seedParent(companyId);
    const app = createApp();
    const runId = randomUUID();
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Creating agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
    });

    const response = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .set("X-Paperclip-Run-Id", runId)
      .send({ parentId: parent.id, title: "Attributed create" })
      .expect(201);
    const [created] = await db.select().from(issues).where(eq(issues.id, response.body.id));

    expect(created.originKind).toBe("manual");
    expect(created.originRunId).toBe(runId);
  });

  describe("child creation via /issues/:id/children", () => {
    it("replays the existing child for the same idempotency key", async () => {
      const companyId = await seedCompany();
      const parent = await seedParent(companyId);
      const app = createApp();

      const first = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Stage slice A", idempotencyKey: "comment-1:slice-a" })
        .expect(201);
      const replay = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Stage slice A (retry)", idempotencyKey: "comment-1:slice-a" })
        .expect(200);

      expect(replay.body).toMatchObject({
        id: first.body.id,
        title: "Stage slice A",
        deduplicated: true,
        deduplicationReason: "idempotency_key",
      });
      expect(await db.select().from(issues).where(eq(issues.parentId, parent.id))).toHaveLength(1);
      expect(
        await db.select().from(activityLog).where(eq(activityLog.action, "issue.child_created")),
      ).toHaveLength(1);
    });

    it("creates a new child when the expired idempotency key is beyond the cleanup batch", async () => {
      const companyId = await seedCompany();
      const parent = await seedParent(companyId);
      const app = createApp();
      const oldChildId = randomUUID();
      const idempotencyKey = "comment-4:expired-slice";
      await db.insert(issues).values({
        id: oldChildId,
        companyId,
        parentId: parent.id,
        title: "Expired child target",
        status: "todo",
        priority: "medium",
      });
      const expiredAt = new Date(
        Date.now() - (ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000,
      );
      const older = new Date(expiredAt.getTime() - 1000);
      await db.insert(issueCreateIdempotencyKeys).values([
        ...Array.from({ length: 500 }, (_, index) => ({
          companyId,
          idempotencyKey: `older-slice-${index}`,
          issueId: oldChildId,
          createdAt: older,
        })),
        { companyId, idempotencyKey, issueId: oldChildId, createdAt: expiredAt },
      ]);

      const recreated = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Expired child creates new work", idempotencyKey })
        .expect(201);

      expect(recreated.body.id).not.toBe(oldChildId);
      expect(recreated.body.deduplicated).toBeUndefined();
      const rows = await db.select().from(issueCreateIdempotencyKeys);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ companyId, idempotencyKey, issueId: recreated.body.id });

      const replay = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Expired child creates new work (retry)", idempotencyKey })
        .expect(200);
      expect(replay.body).toMatchObject({
        id: recreated.body.id,
        deduplicated: true,
        deduplicationReason: "idempotency_key",
      });
    });

    it.each([
      { scenario: "adds a blocker on title reuse", block: true, repeat: false, keyed: false },
      { scenario: "keeps the same blocker on repeat", block: true, repeat: true, keyed: false },
      { scenario: "omits the blocking flag", block: false, repeat: false, keyed: false },
      { scenario: "ignores a new blocking flag on keyed replay", block: true, repeat: false, keyed: true },
    ])("parent blocker activity when a request $scenario", async ({ block, repeat, keyed }) => {
      const companyId = await seedCompany();
      const parent = await seedParent(companyId);
      const app = createApp();
      const url = `/api/issues/${parent.id}/children`;
      const body = { title: "Prepare release", ...(keyed ? { idempotencyKey: "release:prepare" } : {}) };
      const first = await request(app).post(url).send(body).expect(201);
      const reuse = () => request(app).post(url).send({
        ...body,
        ...(block ? { blockParentUntilDone: true } : {}),
      }).expect(200);
      const blockers = () => db.select().from(issueRelations).where(eq(issueRelations.relatedIssueId, parent.id));
      const parentActivity = () => db.select().from(activityLog).where(eq(activityLog.entityId, parent.id));

      const duplicate = await reuse();
      expect(duplicate.body).toMatchObject({
        id: first.body.id,
        deduplicationReason: keyed ? "idempotency_key" : "recent_open_title",
      });
      const rows = await blockers();
      const events = await parentActivity();
      if (block && !keyed) {
        expect(rows).toMatchObject([{ issueId: first.body.id, type: "blocks" }]);
        expect(events).toMatchObject([{
          companyId,
          actorType: "user",
          actorId: "local-board",
          action: "issue.blockers_updated",
          entityType: "issue",
          details: { addedBlockedByIssueIds: [first.body.id], removedBlockedByIssueIds: [] },
        }]);
      } else {
        expect(rows).toEqual([]);
        expect(events).toEqual([]);
      }
      if (repeat) {
        await reuse();
        expect(await blockers()).toEqual(rows);
        expect(await parentActivity()).toEqual(events);
      }
      expect(await db.select().from(activityLog).where(eq(activityLog.action, "issue.child_created"))).toHaveLength(1);
    });

    it("returns a recent open sibling with the same normalized title", async () => {
      const companyId = await seedCompany();
      const parent = await seedParent(companyId);
      const app = createApp();

      const first = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Build   the programme" })
        .expect(201);
      const duplicate = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: " build the PROGRAMME " })
        .expect(200);

      expect(duplicate.body).toMatchObject({
        id: first.body.id,
        deduplicated: true,
        deduplicationReason: "recent_open_title",
      });
      expect(await db.select().from(issues).where(eq(issues.parentId, parent.id))).toHaveLength(1);
    });

    it("replays a title-matched child when the parent is at the active child limit", async () => {
      const companyId = await seedCompany();
      const parent = await seedParent(companyId);
      await db.insert(issues).values(
        Array.from({ length: MAX_CHILD_ISSUES_CREATED_BY_HELPER - 1 }, (_, index) => ({
          companyId,
          parentId: parent.id,
          title: `Existing child ${index}`,
          status: "todo" as const,
          priority: "medium" as const,
        })),
      );
      const app = createApp();

      const last = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Last free slot" })
        .expect(201);
      const retry = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Last free slot" })
        .expect(200);

      expect(retry.body).toMatchObject({
        id: last.body.id,
        deduplicated: true,
        deduplicationReason: "recent_open_title",
      });
      await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "One too many" })
        .expect(422);
      expect(await db.select().from(issues).where(eq(issues.parentId, parent.id))).toHaveLength(
        MAX_CHILD_ISSUES_CREATED_BY_HELPER,
      );
    });

    it("creates a second child when allowDuplicate is true", async () => {
      const companyId = await seedCompany();
      const parent = await seedParent(companyId);
      const app = createApp();

      const first = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Repeatable check" })
        .expect(201);
      const second = await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Repeatable check", allowDuplicate: true })
        .expect(201);

      expect(second.body.id).not.toBe(first.body.id);
      expect(second.body.deduplicated).toBeUndefined();
    });

    it("rejects the same idempotency key under a different parent", async () => {
      const companyId = await seedCompany();
      const parent = await seedParent(companyId);
      const otherParent = await seedParent(companyId);
      const app = createApp();

      await request(app)
        .post(`/api/issues/${parent.id}/children`)
        .send({ title: "Keyed slice", idempotencyKey: "comment-2:slice-b" })
        .expect(201);
      const conflict = await request(app)
        .post(`/api/issues/${otherParent.id}/children`)
        .send({ title: "Keyed slice", idempotencyKey: "comment-2:slice-b" })
        .expect(409);

      expect(conflict.body.error).toContain("belongs to another parent issue");
      expect(await db.select().from(issues).where(eq(issues.parentId, otherParent.id))).toHaveLength(0);
    });

    it("rejects the same idempotency key under a different parent when both creates race past the early lookup", async () => {
      const companyId = await seedCompany();
      const parent = await seedParent(companyId);
      const otherParent = await seedParent(companyId);
      const app = createApp();
      const idempotencyKey = "comment-3:slice-c";
      const guardKey = `issue-create:idempotency:${companyId}:${idempotencyKey}`;

      // Hold the key lock so both requests pass the early key lookup and
      // queue before either one can claim the key.
      let releaseLock!: () => void;
      const lockReleased = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      let lockHeld!: () => void;
      const lockAcquired = new Promise<void>((resolve) => {
        lockHeld = resolve;
      });
      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${guardKey}, 0))`);
        lockHeld();
        await lockReleased;
      });
      await lockAcquired;

      const settled = Promise.allSettled([
        request(app)
          .post(`/api/issues/${parent.id}/children`)
          .send({ title: "Raced slice", idempotencyKey }),
        request(app)
          .post(`/api/issues/${otherParent.id}/children`)
          .send({ title: "Raced slice", idempotencyKey }),
        holder,
      ]);
      try {
        // One request waits on the key lock, the other on a lock that the
        // first one holds; both are already past the early key lookup.
        await vi.waitFor(async () => {
          const [{ waiting }] = await db.execute<{ waiting: number }>(sql`
            select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `);
          expect(waiting).toBe(2);
        }, { timeout: 10_000, interval: 25 });
      } finally {
        // Settle the requests and the lock holder even when the wait fails, so
        // nothing outlives the test and the wait's error stays the reported one.
        releaseLock();
        await settled;
      }
      const [first, second, held] = await settled;
      const results = [first, second].map((outcome) => {
        if (outcome.status === "rejected") throw outcome.reason;
        return outcome.value;
      });
      expect(held.status).toBe("fulfilled");

      expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
      const created = results.find((response) => response.status === 201)!;
      const rejected = results.find((response) => response.status === 409)!;
      expect(rejected.body.error).toContain("belongs to another parent issue");
      expect(await db.select().from(issues).where(eq(issues.title, "Raced slice"))).toEqual([
        expect.objectContaining({ id: created.body.id }),
      ]);
    });
  });
});

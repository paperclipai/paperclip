import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueRelations,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";

const execute = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.ts", async () => ({
  ...await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts"),
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute })),
}));

const support = await getEmbeddedPostgresTestSupport();
const userId = "board-user";

(support.supported ? describe : describe.skip)("dispatch of a person's reply when the agent's only slot frees", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("heartbeat-direct-reply-dispatch-");
    db = createDb(database.connectionString);
    heartbeat = heartbeatService(db);
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: "board@example.test",
      createdAt: new Date(), updatedAt: new Date() });
  }, 60_000);
  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    await db.execute(sql`truncate table ${companies} cascade`);
  });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("starts a reply on an in-review task first, and a reply on a blocked task after ready work", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Reply dispatch", issuePrefix: "RPL",
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Codie", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    const task = async (title: string, values: Partial<typeof issues.$inferInsert>) => {
      const [issue] = await db.insert(issues).values({ companyId, title, assigneeAgentId: agentId,
        createdByUserId: userId, responsibleUserId: userId, ...values }).returning();
      return issue!.id;
    };
    const occupying = await task("Occupies the slot", { status: "in_progress" });
    const background = await task("Background work", { status: "in_progress", priority: "high" });
    const inReview = await task("Waiting for an answer", { status: "in_review", priority: "low" });
    const blocked = await task("Blocked task", { status: "todo", priority: "critical" });
    const blocker = await task("Blocker", { status: "todo", assigneeAgentId: null });
    await db.insert(issueRelations).values({ companyId, issueId: blocker, relatedIssueId: blocked, type: "blocks" });

    let freeSlot!: () => void;
    const slotFreed = new Promise<void>(resolve => { freeSlot = resolve; });
    const started: string[] = [];
    execute.mockImplementation(async ({ runId }: { runId: string }) => {
      const [run] = await db.select({ issueId: heartbeatRuns.issueId }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      started.push(run!.issueId!);
      if (run!.issueId === occupying) await slotFreed;
      if (run!.issueId !== blocked) await db.update(issues).set({ status: "done" }).where(eq(issues.id, run!.issueId!));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Done.", provider: "test", model: "test" };
    });
    const wake = (issueId: string) => heartbeat.wakeup(agentId, { source: "automation", triggerDetail: "system",
      reason: "issue_assigned", payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_assigned" } });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "session", userId, companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "owner" }], isInstanceAdmin: false } as typeof req.actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as Parameters<typeof issueRoutes>[1]));
    app.use(errorHandler);
    const reply = async (issueId: string) => {
      const response = await request(app).post(`/api/issues/${issueId}/comments`).send({ body: "Here is my answer." });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
    };

    try {
      await wake(occupying);
      await vi.waitFor(() => expect(started).toEqual([occupying]), { timeout: 30_000 });
      await wake(background);
      await reply(blocked);
      await reply(inReview);
      const waiting = [background, blocked, inReview];
      const queued = () => db.select({ issueId: heartbeatRuns.issueId, status: heartbeatRuns.status,
        startedAt: heartbeatRuns.startedAt, actor: agentWakeupRequests.requestedByActorType }).from(heartbeatRuns)
        .innerJoin(agentWakeupRequests, eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId))
        .where(inArray(heartbeatRuns.issueId, waiting)).orderBy(heartbeatRuns.startedAt);
      await vi.waitFor(async () => {
        const rows = await queued();
        expect(new Map(rows.map(row => [row.issueId, [row.status, row.actor]]))).toEqual(new Map([
          [background, ["queued", null]], [blocked, ["queued", "user"]], [inReview, ["queued", "user"]]]));
      }, { timeout: 10_000 });
      expect(started).toEqual([occupying]);

      freeSlot();
      await vi.waitFor(async () => {
        const rows = await queued();
        expect(rows.slice(0, 3).map(row => [row.issueId, row.status])).toEqual(
          [inReview, background, blocked].map(issueId => [issueId, "succeeded"]));
      }, { timeout: 30_000 });
      expect(started.slice(0, 4)).toEqual([occupying, inReview, background, blocked]);
    } finally {
      freeSlot();
    }
  }, 90_000);
});

import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import express from "express";
import { and, eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  agents,
  authUsers,
  boardEvents,
  channelAccessMembers,
  channels,
  companies,
  companyMemberships,
  companySchemas,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueAccessGrants,
  issueComments,
  issueRelations,
  issues,
  issueThreadInteractions,
  issueTreeHolds,
  issueWorkProducts,
  labels,
  projectAccessMembers,
  projects,
  reconcileDatabaseWork,
  scheduledBoardPosts,
  workspaceOperations,
  type Db,
} from "@paperclipai/db";
import { databaseWorkPending, subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import {
  type BoardEventView,
  type HeadlessIssueView,
  type InteractionView,
  type ThreadDetailView,
  type ScheduleView,
  type TaskClaimView,
} from "@paperclipai/shared";
import { parseSseEventStream } from "@paperclipai/shared/sdk/sse";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { headlessChannelsSchemasRoutes } from "../routes/headless-channels-schemas.js";
import { headlessQueuesEventsRoutes } from "../routes/headless-queues-events.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import {
  appendBoardEvent,
  publishCommittedBoardEvent,
} from "../services/headless-common.js";
import { createScheduledBoardPostsWorker } from "../services/headless-events-schedules-interactions.js";
import { createClaimLeaseExpiryWorker } from "../services/headless-task-queue.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { issueService } from "../services/issues.js";
import { recoveryService } from "../services/recovery/service.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-test-home";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest-headless-queues";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-test-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

function createTestServer(db: Db) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const actorType = req.header("x-test-actor-type");
    if (actorType === "agent") {
      req.actor = {
        type: "agent",
        agentId: req.header("x-test-agent-id") ?? undefined,
        companyId: req.header("x-test-company-id") ?? undefined,
        source: "agent_key",
      };
    } else {
      req.actor = {
        type: "board",
        userId: req.header("x-test-user-id") ?? "board-user",
        source: "local_implicit",
        isInstanceAdmin: true,
      };
    }
    next();
  });
  app.use("/api", headlessChannelsSchemasRoutes(db));
  app.use("/api", headlessQueuesEventsRoutes(db));
  app.use(errorHandler);
  return createServer(app);
}

async function listenServer(server: HttpServer): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP server address");
  }
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server: HttpServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describeEmbeddedPostgres("headless queues, fenced leases, events & interactions", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let server!: HttpServer;
  let baseUrl = "";
  let issueSeq = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("headless-queues-events-");
    db = createDb(tempDb.connectionString, {
      maxConnections: 10,
      idleTimeoutSeconds: 0,
      connectTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    server = createTestServer(db);
    baseUrl = await listenServer(server);
  }, 30_000);

  afterEach(async () => {
    await reconcileDatabaseWork(db, DELIVERY_QUEUES.claimLeaseExpiry);
    await reconcileDatabaseWork(db, DELIVERY_QUEUES.scheduledBoardPosts);
    await db.execute(sql`truncate companies cascade`);
    await db.delete(authUsers);
    issueSeq = 0;
  });

  afterAll(async () => {
    await closeServer(server);
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seedCompanyAndChannel(channelPath = "eng") {
    const prefix = `HQ${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`;
    const [company] = await db
      .insert(companies)
      .values({
        name: `Headless Test ${prefix}`,
        issuePrefix: prefix,
        defaultResponsibleUserId: "board-user",
      })
      .returning();

    const [channel] = await db
      .insert(channels)
      .values({
        companyId: company!.id,
        path: channelPath,
        visibility: "open",
      })
      .returning();

    const [agent] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: "worker-bot",
        role: "engineer",
        status: "idle",
        lifecycleState: "ready",
        adapterType: "process",
      })
      .returning();

    return { company: company!, channel: channel!, agent: agent! };
  }

  async function seedTask(
    companyId: string,
    issuePrefix: string,
    opts: {
      title?: string;
      channelId?: string | null;
      projectId?: string | null;
      assigneeAgentId?: string | null;
      visibility?: "open" | "private";
      priority?: "critical" | "high" | "medium" | "low";
      status?: string;
      kvLabels?: Record<string, string>;
      resultSchemaRef?: string | null;
    } = {},
  ) {
    issueSeq += 1;
    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        channelId: opts.channelId ?? null,
        projectId: opts.projectId ?? null,
        assigneeAgentId: opts.assigneeAgentId ?? null,
        visibility: opts.visibility ?? "open",
        title: opts.title ?? `Task ${issueSeq}`,
        status: opts.status ?? "todo",
        scope: opts.channelId ? "channel" : "board",
        priority: opts.priority ?? "medium",
        issueNumber: issueSeq,
        identifier: `${issuePrefix}-${issueSeq}`,
        kvLabels: opts.kvLabels ?? {},
        resultSchemaRef: opts.resultSchemaRef ?? null,
      })
      .returning();
    if (issue && opts.visibility === "private") {
      await db
        .update(issues)
        .set({ privacyRootIssueId: issue.id })
        .where(eq(issues.id, issue.id));
    }
    return issue!;
  }

  it("signals the Dot mailbox after headless issue comments commit", async () => {
    const { company, channel } = await seedCompanyAndChannel();
    const issue = await seedTask(company.id, company.issuePrefix, { channelId: channel.id });
    const required = await seedTask(company.id, company.issuePrefix, { channelId: channel.id });
    const confirm = await seedTask(company.id, company.issuePrefix, { channelId: channel.id });
    const commits: Array<Promise<{ hints: string[]; comments: number }>> = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.dotEvents, (event, hints) => {
      if (event !== "settled" || !hints) return;
      commits.push(db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.companyId, company.id))
        .then(rows => ({ hints: [...hints], comments: rows.length })));
    });
    const post = async (path: string, body: Record<string, unknown>, status: number) => {
      const start = commits.length;
      const response = await fetch(`${baseUrl}/api${path}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const payload = await response.json();
      expect(response.status, JSON.stringify(payload)).toBe(status);
      return Promise.all(commits.slice(start));
    };
    try {
      const comments = `/issues/${issue.id}/comments`;
      const explicit = { text: "One idempotent note", idempotencyKey: "explicit-headless-note" };
      const results = {
        ordinary: await post(comments, { text: "A task note" }, 201),
        serialized: await post(comments, explicit, 201),
        replay: await post(comments, explicit, 200),
        channel: await post(`/companies/${company.id}/channels/posts`, { channel: channel.path, text: "A channel-only note" }, 201),
        ask: await post(`/issues/${issue.id}/ask`, { question: "Which path?", choices: ["A", "B"] }, 200),
        answer: await post(`/issues/${issue.id}/approve`, { note: "A" }, 200),
        confirm: await post(`/issues/${confirm.id}/confirm`, { prompt: "Confirm the synthetic action?" }, 200),
        dependency: await post(`/issues/${issue.id}/dependencies`, { add: [required.identifier], comment: "A dependency note" }, 200),
      };
      const companyWake = (comments: number) => [{ hints: [`company:${company.id}`], comments }];
      expect(results).toEqual({ ordinary: companyWake(1), serialized: companyWake(2), replay: [], channel: [],
        ask: companyWake(3), answer: companyWake(4), confirm: companyWake(5), dependency: companyWake(6) });
    } finally {
      unsubscribe();
    }
  });

  it.each(["grouped", "serialized"] as const)("registers Dot scan work before the %s issue comment write", async kind => {
    const { company, channel } = await seedCompanyAndChannel();
    const issue = await seedTask(company.id, company.issuePrefix, { channelId: channel.id });
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const transaction = db.transaction(async tx => {
      await tx.execute(sql`lock table ${issueComments} in share mode`);
      const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      locked.resolve(backend!.pid);
      await release.promise;
    });
    let writing: Promise<Response> | undefined;
    try {
      const pid = await locked.promise;
      writing = fetch(`${baseUrl}/api/issues/${issue.id}/comments`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "A locked comment write",
          ...(kind === "serialized" ? { idempotencyKey: "serialized-locked-comment" } : {}) }),
      });
      await vi.waitFor(async () => {
        const [row] = await db.execute<{ waiting: boolean }>(sql`select exists (
          select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid)) and query like '%insert into "issue_comments"%'
        ) as waiting`);
        expect(row?.waiting).toBe(true);
      }, { interval: 10, timeout: 2500 });
      expect(databaseWorkPending(db, DELIVERY_QUEUES.dotEvents)).toBe(true);
    } finally {
      release.resolve();
      const [, response] = await Promise.all([transaction, writing]);
      if (response) expect(response.status).toBe(201);
    }
    expect(databaseWorkPending(db, DELIVERY_QUEUES.dotEvents)).toBe(false);
  });

  it("notifies Dot for a completion note when the headless action leaves its native checkout live", async () => {
    const { company, channel, agent } = await seedCompanyAndChannel();
    const active = await seedTask(company.id, company.issuePrefix, { channelId: channel.id, assigneeAgentId: agent.id, status: "in_progress" });
    const idle = await seedTask(company.id, company.issuePrefix, { channelId: channel.id });
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "running",
      runtimeMode: "native", driverKind: "openai_dot_mcp", nativeIssueId: active.id, nativePhase: "turn_running" }).returning();
    await db.update(issues).set({ checkoutRunId: run!.id, executionRunId: run!.id }).where(eq(issues.id, active.id));
    const wakes = vi.fn();
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.dotEvents, (event, hints) => {
      if (event === "settled" && hints?.has(`company:${company.id}`)) wakes();
    });
    try {
      const complete = async (id: string) => {
        const result = await fetch(`${baseUrl}/api/issues/${id}/claim/complete`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "A completion note" }),
        });
        expect(result.status).toBe(200);
      };
      await complete(idle.id);
      expect(wakes).not.toHaveBeenCalled();
      await complete(active.id);
      const readCheckout = () => db.select({ status: issues.status, executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
        .from(issues).where(eq(issues.id, active.id));
      const [current] = await readCheckout();
      expect(current).toEqual({ status: "done", executionRunId: run!.id, checkoutRunId: run!.id });
      expect((await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id)))[0])
        .toEqual({ status: "running" });
      expect(wakes).toHaveBeenCalledOnce();
      const reopened = await fetch(`${baseUrl}/api/issues/${active.id}/reopen`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "backlog", comment: "A reopen note" }),
      });
      expect(reopened.status).toBe(200);
      expect(await readCheckout()).toEqual([{ status: "backlog", executionRunId: null, checkoutRunId: null }]);
      expect(wakes).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it("1. atomically pops distinct tasks under concurrent FOR UPDATE SKIP LOCKED claims", async () => {
    const { company, channel } = await seedCompanyAndChannel("workers");
    const seeded = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        seedTask(company.id, company.issuePrefix, {
          title: `Pool task ${i + 1}`,
          channelId: channel.id,
        }),
      ),
    );

    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fetch(`${baseUrl}/api/companies/${company.id}/tasks/claim`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-paperclip-actor-profile": `worker-${i}`,
          },
          body: JSON.stringify({
            ready: true,
            channel: "workers",
            leaseSec: 30,
          }),
        }),
      ),
    );

    const successes = responses.filter((r) => r.status === 200);
    const empties = responses.filter((r) => r.status === 204);

    expect(successes).toHaveLength(5);
    expect(empties).toHaveLength(5);

    const claims = (await Promise.all(
      successes.map((r) => r.json() as Promise<TaskClaimView>),
    ));
    const claimedIds = new Set(claims.map((c) => c.issue.id));
    expect(claimedIds.size).toBe(5);
    for (const s of seeded) {
      expect(claimedIds.has(s.id)).toBe(true);
    }
    for (const c of claims) {
      expect(c.claimEpoch).toBe(1);
      expect(c.claimToken).toMatch(/^clm_/);
      expect(c.issue.status).toBe("in_progress");
    }
  });

  it("2. wakes blocking waitSec claim immediately when task.ready is published", async () => {
    const { company, channel } = await seedCompanyAndChannel("wait-queue");

    const startedAt = Date.now();
    const claimPromise = fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-actor-profile": "waiter-1",
        },
        body: JSON.stringify({
          ready: true,
          channel: "wait-queue",
          waitSec: 3,
          leaseSec: 30,
        }),
      },
    );

    await new Promise((r) => setTimeout(r, 100));
    const created = await seedTask(company.id, company.issuePrefix, {
      title: "Late arriving task",
      channelId: channel.id,
    });
    const readyEvent = await appendBoardEvent(db, {
      companyId: company.id,
      type: "task.ready",
      channelId: channel.id,
      channelPath: channel.path,
      issueId: created.id,
      identifier: created.identifier,
      actor: { principalType: "system", actorProfile: "producer" },
      payload: {},
    });
    publishCommittedBoardEvent(readyEvent);

    const res = await claimPromise;
    const elapsedMs = Date.now() - startedAt;

    expect(res.status).toBe(200);
    expect(elapsedMs).toBeLessThan(800);
    const claim = (await res.json()) as TaskClaimView;
    expect(claim.issue.id).toBe(created.id);
    expect(claim.claimEpoch).toBe(1);
  });

  it("3. enforces laptop-sleep-safe renewal and fenced 409 claim_lost after lease expiry", async () => {
    const { company, channel } = await seedCompanyAndChannel("leases");
    const task = await seedTask(company.id, company.issuePrefix, {
      title: "Lease test task",
      channelId: channel.id,
    });

    const claimRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-actor-profile": "sleeper",
        },
        body: JSON.stringify({ issueId: task.id, leaseSec: 1 }),
      },
    );
    expect(claimRes.status).toBe(200);
    const claim1 = (await claimRes.json()) as TaskClaimView;

    // Backdate claimLeaseExpiresAt past TTL WITHOUT running the lease expiry reconciler -> laptop-sleep-safe renew succeeds!
    await db
      .update(issues)
      .set({ claimLeaseExpiresAt: new Date(Date.now() - 5_000) })
      .where(eq(issues.id, task.id));

    const sleepRenewRes = await fetch(
      `${baseUrl}/api/issues/${task.id}/claim/renew`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": claim1.claimToken,
        },
        body: JSON.stringify({
          claimEpoch: claim1.claimEpoch,
          leaseSec: 1,
        }),
      },
    );
    expect(sleepRenewRes.status).toBe(200);
    const renewed = (await sleepRenewRes.json()) as TaskClaimView;
    expect(renewed.claimEpoch).toBe(claim1.claimEpoch);
    expect(renewed.claimToken).toBe(claim1.claimToken);

    // Backdate renewed lease past expiry AND run the lease expiry worker
    await db
      .update(issues)
      .set({ claimLeaseExpiresAt: new Date(Date.now() - 5_000) })
      .where(eq(issues.id, task.id));
    const worker = createClaimLeaseExpiryWorker(db);
    const expiredCount = await worker.expireDueClaimLeases();
    expect(expiredCount).toBe(1);
    expect(worker.nextRunAt()).toBeNull();

    // Stale worker's renew & complete fail with 409 claim_lost
    const staleRenew = await fetch(
      `${baseUrl}/api/issues/${task.id}/claim/renew`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": claim1.claimToken,
        },
        body: JSON.stringify({ claimEpoch: claim1.claimEpoch }),
      },
    );
    expect(staleRenew.status).toBe(409);
    const staleRenewJson = (await staleRenew.json()) as {
      error: string;
      code: string;
    };
    expect(staleRenewJson.code).toBe("claim_lost");

    const staleComplete = await fetch(
      `${baseUrl}/api/issues/${task.id}/claim/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": claim1.claimToken,
        },
        body: JSON.stringify({ claimEpoch: claim1.claimEpoch, message: "late" }),
      },
    );
    expect(staleComplete.status).toBe(409);
    const staleCompleteJson = (await staleComplete.json()) as { code: string };
    expect(staleCompleteJson.code).toBe("claim_lost");

    // New worker claims at bumped claimEpoch (reconciler bumped 1 -> 2, new claim bumps 2 -> 3)
    const reclaimRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-actor-profile": "fresh-worker",
        },
        body: JSON.stringify({ ready: true, channel: "leases", leaseSec: 30 }),
      },
    );
    expect(reclaimRes.status).toBe(200);
    const claim2 = (await reclaimRes.json()) as TaskClaimView;
    expect(claim2.issue.id).toBe(task.id);
    expect(claim2.claimEpoch).toBeGreaterThan(claim1.claimEpoch);
    expect(claim2.claimToken).not.toBe(claim1.claimToken);
  });

  it("4. poison-blocks a task after maxClaimAttempts failures and emits task.lease_poison_blocked", async () => {
    const { company, channel } = await seedCompanyAndChannel("poison");
    const task = await seedTask(company.id, company.issuePrefix, {
      title: "Flaky task",
      channelId: channel.id,
    });

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const claimRes = await fetch(
        `${baseUrl}/api/companies/${company.id}/tasks/claim`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ready: true, channel: "poison", leaseSec: 30 }),
        },
      );
      expect(claimRes.status).toBe(200);
      const claim = (await claimRes.json()) as TaskClaimView;
      expect(claim.issue.claimAttemptCount).toBe(attempt);

      const failRes = await fetch(
        `${baseUrl}/api/issues/${task.id}/claim/fail`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-paperclip-claim-token": claim.claimToken,
          },
          body: JSON.stringify({
            claimEpoch: claim.claimEpoch,
            reason: `crash #${attempt}`,
          }),
        },
      );
      expect(failRes.status).toBe(200);
      const updated = (await failRes.json()) as HeadlessIssueView;
      expect(updated.status).toBe(attempt < 3 ? "todo" : "blocked");
    }

    const events = await db
      .select()
      .from(boardEvents)
      .where(
        and(
          eq(boardEvents.companyId, company.id),
          eq(boardEvents.issueId, task.id),
          eq(boardEvents.eventType, "task.lease_poison_blocked"),
        ),
      );
    expect(events).toHaveLength(1);
  });

  it("5. validates resultSchemaRef on complete (422 vs 200) and unblocks downstream DAG dependent", async () => {
    const { company, channel } = await seedCompanyAndChannel("dag");

    await db.insert(companySchemas).values({
      companyId: company.id,
      name: "audit-result",
      version: 1,
      jsonSchema: {
        type: "object",
        required: ["passed", "score"],
        properties: {
          passed: { type: "boolean" },
          score: { type: "integer", minimum: 0, maximum: 100 },
        },
        additionalProperties: false,
      },
    });

    const upstream = await seedTask(company.id, company.issuePrefix, {
      title: "Run audit",
      channelId: channel.id,
      resultSchemaRef: "audit-result@1",
    });
    const downstream = await seedTask(company.id, company.issuePrefix, {
      title: "Deploy after audit",
      channelId: channel.id,
    });

    await db.insert(issueRelations).values({
      companyId: company.id,
      issueId: upstream.id,
      relatedIssueId: downstream.id,
      type: "blocks",
    });

    // Pool pop must skip blocked downstream and claim upstream
    const claimRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ready: true, channel: "dag" }),
      },
    );
    expect(claimRes.status).toBe(200);
    const claim = (await claimRes.json()) as TaskClaimView;
    expect(claim.issue.id).toBe(upstream.id);

    // Invalid result payload -> 422
    const invalidComplete = await fetch(
      `${baseUrl}/api/issues/${upstream.id}/claim/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": claim.claimToken,
        },
        body: JSON.stringify({
          claimEpoch: claim.claimEpoch,
          data: { passed: "yes", score: 150 },
        }),
      },
    );
    expect(invalidComplete.status).toBe(422);
    const errBody = (await invalidComplete.json()) as { code: string };
    expect(errBody.code).toBe("result_schema_validation_failed");

    // Start waiting for downstream task.ready event
    const waitReadyPromise = fetch(
      `${baseUrl}/api/companies/${company.id}/events/wait?issueId=${downstream.id}&event=task.ready&after=${claim.cursor}&timeoutMs=3000`,
    );

    // Valid result payload + prUrl -> 200
    const validComplete = await fetch(
      `${baseUrl}/api/issues/${upstream.id}/claim/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": claim.claimToken,
        },
        body: JSON.stringify({
          claimEpoch: claim.claimEpoch,
          message: "Audit passed cleanly",
          data: { passed: true, score: 98 },
          prUrl: "https://github.com/paperclipai/paperclip/pull/999",
        }),
      },
    );
    expect(validComplete.status).toBe(200);
    const completed = (await validComplete.json()) as HeadlessIssueView;
    expect(completed.status).toBe("done");

    const workProducts = await db
      .select()
      .from(issueWorkProducts)
      .where(eq(issueWorkProducts.issueId, upstream.id));
    expect(workProducts).toHaveLength(1);
    expect(workProducts[0]!.url).toBe(
      "https://github.com/paperclipai/paperclip/pull/999",
    );

    const waitRes = await waitReadyPromise;
    expect(waitRes.status).toBe(200);
    const readyEv = (await waitRes.json()) as BoardEventView;
    expect(readyEv.type).toBe("task.ready");
    expect(readyEv.issueId).toBe(downstream.id);

    // Downstream is now claimable!
    const claimDownstream = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ready: true, channel: "dag" }),
      },
    );
    expect(claimDownstream.status).toBe(200);
    const downstreamClaim = (await claimDownstream.json()) as TaskClaimView;
    expect(downstreamClaim.issue.id).toBe(downstream.id);
  });

  it("6. auto-releases lease on ask, rejects agent humanOnly ask (422), enforces board humanOnly on approve (403 for agent), and requeues on human approve", async () => {
    const { company, channel, agent } = await seedCompanyAndChannel("approvals");
    const task = await seedTask(company.id, company.issuePrefix, {
      title: "Prod migration",
      channelId: channel.id,
    });

    const claimRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-actor-type": "agent",
          "x-test-agent-id": agent.id,
          "x-test-company-id": company.id,
        },
        body: JSON.stringify({ ready: true, channel: "approvals" }),
      },
    );
    expect(claimRes.status).toBe(200);
    const claim = (await claimRes.json()) as TaskClaimView;

    // Agent cannot set humanOnly on ask -> 422
    const disallowedAskRes = await fetch(`${baseUrl}/api/issues/${task.id}/ask`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-actor-type": "agent",
        "x-test-agent-id": agent.id,
        "x-test-company-id": company.id,
        "x-paperclip-claim-token": claim.claimToken,
      },
      body: JSON.stringify({
        question: "Proceed with table drop?",
        choices: ["yes", "no"],
        humanOnly: true,
        claimToken: claim.claimToken,
      }),
    });
    expect(disallowedAskRes.status).toBe(422);

    // Stateless agent ask without humanOnly releases lease and blocks task
    const agentAskRes = await fetch(`${baseUrl}/api/issues/${task.id}/ask`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-actor-type": "agent",
        "x-test-agent-id": agent.id,
        "x-test-company-id": company.id,
        "x-paperclip-claim-token": claim.claimToken,
      },
      body: JSON.stringify({
        question: "Proceed with table drop?",
        choices: ["yes", "no"],
        claimToken: claim.claimToken,
      }),
    });
    expect(agentAskRes.status).toBe(200);
    const agentInteraction = (await agentAskRes.json()) as InteractionView;
    expect(agentInteraction.status).toBe("pending");
    expect(agentInteraction.resolverPolicy).toBe("anyone");
    expect(agentInteraction.continuationPolicy).toBe("requeue_on_resolve");

    const [blockedRow] = await db
      .select()
      .from(issues)
      .where(eq(issues.id, task.id));
    expect(blockedRow!.status).toBe("blocked");
    expect(blockedRow!.claimTokenHash).toBeNull();
    expect(blockedRow!.claimAttemptCount).toBe(0);

    // Human resolves agent ask -> requeues to todo
    const firstApprove = await fetch(`${baseUrl}/api/issues/${task.id}/approve`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-actor-type": "board",
        "x-test-user-id": "dotta",
      },
      body: JSON.stringify({ note: "Proceeding to human gate" }),
    });
    expect(firstApprove.status).toBe(200);

    // Board/human caller can create a humanOnly question
    const askRes = await fetch(`${baseUrl}/api/issues/${task.id}/ask`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-actor-type": "board",
        "x-test-user-id": "dotta",
      },
      body: JSON.stringify({
        question: "Final human sign-off on table drop?",
        choices: ["yes", "no"],
        humanOnly: true,
      }),
    });
    expect(askRes.status).toBe(200);
    const interaction = (await askRes.json()) as InteractionView;
    expect(interaction.status).toBe("pending");
    expect(interaction.resolverPolicy).toBe("human_only");
    expect(interaction.continuationPolicy).toBe("requeue_on_resolve");

    // Agent attempt to approve humanOnly interaction -> 403
    const agentApprove = await fetch(
      `${baseUrl}/api/issues/${task.id}/approve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-actor-type": "agent",
          "x-test-agent-id": agent.id,
          "x-test-company-id": company.id,
        },
        body: JSON.stringify({ note: "self-approve" }),
      },
    );
    expect(agentApprove.status).toBe(403);
    const agentApproveErr = (await agentApprove.json()) as { code: string };
    expect(agentApproveErr.code).toBe("human_resolver_required");

    // Human approve -> resolves interaction, requeues task to todo, emits task.ready
    const waitReady = fetch(
      `${baseUrl}/api/companies/${company.id}/events/wait?issueId=${task.id}&event=task.ready&after=${interaction.cursor}&timeoutMs=3000`,
    );
    const humanApprove = await fetch(
      `${baseUrl}/api/issues/${task.id}/approve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-actor-type": "board",
          "x-test-user-id": "dotta",
        },
        body: JSON.stringify({ note: "Yes, proceed" }),
      },
    );
    expect(humanApprove.status).toBe(200);
    const resolved = (await humanApprove.json()) as InteractionView;
    expect(resolved.status).toBe("answered");

    const [requeuedRow] = await db
      .select()
      .from(issues)
      .where(eq(issues.id, task.id));
    expect(requeuedRow!.status).toBe("todo");

    const readyRes = await waitReady;
    expect(readyRes.status).toBe(200);
    const readyEv = (await readyRes.json()) as BoardEventView;
    expect(readyEv.type).toBe("task.ready");
  });

  it("7. supports race-free events/wait, SSE events/stream replay+live, and sleep-aware workers with null nextRunAt when idle", async () => {
    const { company, channel } = await seedCompanyAndChannel("stream");

    // Seed an earlier event before stream starts
    const ev1 = await appendBoardEvent(db, {
      companyId: company.id,
      type: "thread.posted",
      channelId: channel.id,
      channelPath: channel.path,
      actor: { principalType: "user", userId: "board-user", agentId: null, agentName: null, actorProfile: "dotta" },
      payload: { text: "Hello @alice", kvLabels: { env: "prod" } },
    });
    publishCommittedBoardEvent(ev1);

    const ev2 = await appendBoardEvent(db, {
      companyId: company.id,
      type: "thread.posted",
      channelId: channel.id,
      channelPath: channel.path,
      actor: { principalType: "user", userId: "board-user", agentId: null, agentName: null, actorProfile: "dotta" },
      payload: { text: "Deploy @alice now", kvLabels: { env: "prod" } },
    });
    publishCommittedBoardEvent(ev2);

    // Start SSE stream after ev1, filtering by mentions=alice and label=env=prod
    const sseAbort = new AbortController();
    const sseRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/events/stream?after=${ev1.cursor}&mentions=alice&label=${encodeURIComponent("env=prod")}`,
      {
        headers: { accept: "text/event-stream" },
        signal: sseAbort.signal,
      },
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.body).toBeTruthy();

    const received: BoardEventView[] = [];
    const readerTask = (async () => {
      for await (const ev of parseSseEventStream(sseRes.body!, sseAbort.signal)) {
        received.push(ev);
        if (received.length >= 2) {
          sseAbort.abort();
          break;
        }
      }
    })();

    // Publish a non-matching event then a matching live event
    const nonMatching = await appendBoardEvent(db, {
      companyId: company.id,
      type: "thread.posted",
      channelId: channel.id,
      channelPath: channel.path,
      actor: { principalType: "user", userId: "board-user", agentId: null, agentName: null, actorProfile: "dotta" },
      payload: { text: "Ping @bob", kvLabels: { env: "prod" } },
    });
    publishCommittedBoardEvent(nonMatching);

    const ev3 = await appendBoardEvent(db, {
      companyId: company.id,
      type: "thread.posted",
      channelId: channel.id,
      channelPath: channel.path,
      actor: { principalType: "user", userId: "board-user", agentId: null, agentName: null, actorProfile: "dotta" },
      payload: { text: "Live ping @alice", kvLabels: { env: "prod" } },
    });
    publishCommittedBoardEvent(ev3);

    await readerTask.catch(() => {});
    expect(received.map((e) => e.seq)).toEqual([ev2.seq, ev3.seq]);

    // Sleep-aware workers test with DeliveryWorkCoordinator
    const coordinatorErrors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (err) => coordinatorErrors.push(err),
    });

    const leaseWorker = createClaimLeaseExpiryWorker(db);
    const scheduleWorker = createScheduledBoardPostsWorker(db);

    const regLease = coordinator.register(
      DELIVERY_QUEUES.claimLeaseExpiry,
      leaseWorker.deliveryTask,
    );
    const regSchedule = coordinator.register(
      DELIVERY_QUEUES.scheduledBoardPosts,
      scheduleWorker.deliveryTask,
    );

    try {
      await Promise.all([regLease.ready, regSchedule.ready]);
      // Wait for initial pass to settle when idle
      await vi.waitFor(() => {
        expect(leaseWorker.nextRunAt()).toBeNull();
        expect(scheduleWorker.nextRunAt()).toBeNull();
        expect(coordinator.nextWakeAt()).toBeNull();
      });

      // Schedule a post in 80ms via HTTP API
      const schedRes = await fetch(
        `${baseUrl}/api/companies/${company.id}/schedules`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            target: "#stream",
            message: "Scheduled check-in\n\nDetails here",
            in: "80ms",
          }),
        },
      );
      expect(schedRes.status).toBe(201);
      const schedule = (await schedRes.json()) as ScheduleView;
      expect(schedule.status).toBe("scheduled");

      // Wait for scheduled post worker to fire automatically and return to idle (nextRunAt() === null)
      await vi.waitFor(
        async () => {
          const [row] = await db
            .select()
            .from(scheduledBoardPosts)
            .where(eq(scheduledBoardPosts.id, schedule.id));
          expect(row?.status).toBe("completed");
          expect(scheduleWorker.nextRunAt()).toBeNull();
          expect(coordinator.nextWakeAt()).toBeNull();
        },
        { timeout: 3000 },
      );

      const createdTasks = await db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, company.id),
            eq(issues.originKind, "scheduled_post"),
          ),
        );
      expect(createdTasks).toHaveLength(1);
      expect(createdTasks[0]!.title).toBe("Scheduled check-in");
      expect(createdTasks[0]!.status).toBe("todo");

      expect(coordinatorErrors).toEqual([]);
    } finally {
      await coordinator.stop();
    }
  });

  it("8. enforces lease fencing on release->complete & ask/confirm, schema overrides, pause holds, and Web UI requeue_on_resolve", async () => {
    const { company, channel, agent } = await seedCompanyAndChannel("fencing");

    // 1. release followed by complete must fail with 409 claim_lost (even without token or with old token)
    const releaseTask = await seedTask(company.id, company.issuePrefix, {
      title: "Release fencing task",
      channelId: channel.id,
    });
    const relClaimRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-actor-type": "agent",
          "x-test-agent-id": agent.id,
          "x-test-company-id": company.id,
        },
        body: JSON.stringify({ issueId: releaseTask.id }),
      },
    );
    expect(relClaimRes.status).toBe(200);
    const relClaim = (await relClaimRes.json()) as TaskClaimView;

    // ask without claimToken while task has an active pool lease fails 409 claim_lost
    const stolenAskRes = await fetch(`${baseUrl}/api/issues/${releaseTask.id}/ask`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-actor-type": "agent",
        "x-test-agent-id": agent.id,
        "x-test-company-id": company.id,
      },
      body: JSON.stringify({ question: "Attempt without claim token" }),
    });
    expect(stolenAskRes.status).toBe(409);

    await fetch(`${baseUrl}/api/issues/${releaseTask.id}/claim/release`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-paperclip-claim-token": relClaim.claimToken,
      },
      body: JSON.stringify({ claimEpoch: relClaim.claimEpoch }),
    }).then((r) => expect(r.status).toBe(200));

    const postReleaseComplete = await fetch(
      `${baseUrl}/api/issues/${releaseTask.id}/claim/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": relClaim.claimToken,
        },
        body: JSON.stringify({ message: "Stale completion" }),
      },
    );
    expect(postReleaseComplete.status).toBe(409);

    // 2. resultSchema override on complete is rejected with 409 result_schema_mismatch, and extra invalid block returns 422
    const schemaTask = await seedTask(company.id, company.issuePrefix, {
      title: "Strict result schema task",
      channelId: channel.id,
      resultSchemaRef: "handoff@1",
    });
    const schemaClaimRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issueId: schemaTask.id }),
      },
    );
    const schemaClaim = (await schemaClaimRes.json()) as TaskClaimView;

    const overrideRes = await fetch(
      `${baseUrl}/api/issues/${schemaTask.id}/claim/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": schemaClaim.claimToken,
        },
        body: JSON.stringify({
          claimEpoch: schemaClaim.claimEpoch,
          resultSchema: "approval@1",
          data: { status: "approved" },
        }),
      },
    );
    expect(overrideRes.status).toBe(409);

    const invalidExtraBlock = await fetch(
      `${baseUrl}/api/issues/${schemaTask.id}/claim/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": schemaClaim.claimToken,
        },
        body: JSON.stringify({
          claimEpoch: schemaClaim.claimEpoch,
          data: { summary: "Done", nextSteps: ["Verify"] },
          blocks: [{ schema: "approval", version: 1, data: {} }],
        }),
      },
    );
    expect(invalidExtraBlock.status).toBe(422);

    // 3. Task with active pause hold is excluded from pool claims
    const pausedTask = await seedTask(company.id, company.issuePrefix, {
      title: "Paused tree task",
      channelId: channel.id,
    });
    await db.insert(issueTreeHolds).values({
      companyId: company.id,
      rootIssueId: pausedTask.id,
      mode: "pause",
      status: "active",
      reason: "Paused by test",
    });

    const claimPaused = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issueId: pausedTask.id }),
      },
    );
    expect(claimPaused.status).toBe(409);

    // 4. Web UI issueThreadInteractionService acceptInteraction & answerQuestions requeue requeue_on_resolve blocked pool tasks
    const uiTask = await seedTask(company.id, company.issuePrefix, {
      title: "Web UI confirm requeue",
      channelId: channel.id,
    });
    const uiClaim = (await (
      await fetch(`${baseUrl}/api/companies/${company.id}/tasks/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issueId: uiTask.id }),
      })
    ).json()) as TaskClaimView;

    const confirmRes = await fetch(`${baseUrl}/api/issues/${uiTask.id}/confirm`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-paperclip-claim-token": uiClaim.claimToken,
      },
      body: JSON.stringify({
        prompt: "Proceed with UI confirm?",
        continuationPolicy: "requeue_on_resolve",
      }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmView = (await confirmRes.json()) as InteractionView;

    const interactionSvc = issueThreadInteractionService(db);
    await interactionSvc.acceptInteraction(
      uiTask,
      confirmView.id,
      {},
      { userId: "board-user" },
    );
    const [requeuedRow] = await db.select().from(issues).where(eq(issues.id, uiTask.id));
    expect(requeuedRow?.status).toBe("todo");

    // 5. Multi-question ask rejects collapsing via /approve and resolves via Web UI answerQuestions into todo
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, uiTask.id));
    const [multiQRow] = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: company.id,
        issueId: uiTask.id,
        kind: "ask_user_questions",
        status: "pending",
        requestedResolverPolicy: "anyone",
        effectiveResolverPolicy: "anyone",
        continuationPolicy: "requeue_on_resolve",
        payload: {
          version: 1,
          questions: [
            { id: "q1", prompt: "Env?", selectionMode: "single", options: [{ id: "staging", label: "staging" }, { id: "prod", label: "prod" }] },
            { id: "q2", prompt: "Canary?", selectionMode: "single", options: [{ id: "yes", label: "yes" }, { id: "no", label: "no" }] },
          ],
        } as never,
      })
      .returning();

    const multiCollapse = await fetch(`${baseUrl}/api/issues/${uiTask.id}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ interactionId: multiQRow!.id, answer: "staging" }),
    });
    expect(multiCollapse.status).toBe(422);

    await interactionSvc.answerQuestions(
      uiTask,
      multiQRow!.id,
      {
        answers: [
          { questionId: "q1", optionIds: ["staging"] },
          { questionId: "q2", optionIds: ["yes"] },
        ],
      },
      { userId: "board-user" },
    );
    const [requeuedMulti] = await db.select().from(issues).where(eq(issues.id, uiTask.id));
    expect(requeuedMulti?.status).toBe("todo");
  });

  it("9. blocks paused project claims, redacts private-project events on /events/wait & /events/stream, and wakes assigned agents on issue schedules", async () => {
    const { company, channel, agent } = await seedCompanyAndChannel("proj-pause-ev");

    // 1. Paused project blocks both explicit and pool claims
    const [pausedProject] = await db
      .insert(projects)
      .values({
        companyId: company.id,
        name: "Paused Budget Project",
        visibility: "open",
        pausedAt: new Date(),
        pauseReason: "budget",
      })
      .returning();

    const pausedProjTask = await seedTask(company.id, company.issuePrefix, {
      title: "Paused project task",
      channelId: channel.id,
      projectId: pausedProject!.id,
    });

    const explicitPaused = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issueId: pausedProjTask.id }),
      },
    );
    expect(explicitPaused.status).toBe(409);

    const poolPaused = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: channel.path, wait: 0 }),
      },
    );
    expect(poolPaused.status).toBe(204);

    // 2. Issue-target scheduled post with post=false invokes onWakeAssignee
    const assignedTask = await seedTask(company.id, company.issuePrefix, {
      title: "Monitor task",
      channelId: channel.id,
      assigneeAgentId: agent.id,
    });
    const dueSchedRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/schedules`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          target: assignedTask.identifier,
          message: "Check CI status",
          in: "1s",
          post: false,
        }),
      },
    );
    expect(dueSchedRes.status).toBe(201);
    const dueSched = (await dueSchedRes.json()) as ScheduleView;
    await db
      .update(scheduledBoardPosts)
      .set({ nextRunAt: new Date(Date.now() - 5_000) })
      .where(eq(scheduledBoardPosts.id, dueSched.id));

    const woken: Array<{ issueId: string; assigneeAgentId: string; scheduleId: string }> = [];
    const wakeWorker = createScheduledBoardPostsWorker(db, {
      onWakeAssignee: async (wake) => {
        woken.push({
          issueId: wake.issueId,
          assigneeAgentId: wake.assigneeAgentId,
          scheduleId: wake.scheduleId,
        });
      },
    });
    await wakeWorker.runDueScheduledPosts();
    expect(woken).toEqual([
      {
        issueId: assignedTask.id,
        assigneeAgentId: agent.id,
        scheduleId: dueSched.id,
      },
    ]);

    // 3. Authenticated app: private-project task events in an open channel must NOT leak over /events/wait or /events/stream
    const ownerId = randomUUID();
    const viewerId = randomUUID();
    await db.insert(authUsers).values([
      { id: ownerId, name: "Priv Owner", email: `${ownerId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
      { id: viewerId, name: "Priv Viewer", email: `${viewerId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    ]);
    await db.insert(companyMemberships).values([
      { companyId: company.id, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
      { companyId: company.id, principalType: "user", principalId: viewerId, status: "active", membershipRole: "viewer" },
    ]);

    const [privProject] = await db
      .insert(projects)
      .values({ companyId: company.id, name: "Secret Proj", visibility: "private" })
      .returning();
    const privIssue = await seedTask(company.id, company.issuePrefix, {
      title: "Secret Project Title Leak Test",
      channelId: channel.id,
      projectId: privProject!.id,
      visibility: "private",
    });

    const leakedEv = await appendBoardEvent(db, {
      companyId: company.id,
      type: "task.created",
      channelId: channel.id,
      channelPath: channel.path,
      issueId: privIssue.id,
      identifier: privIssue.identifier,
      actor: { principalType: "user", userId: ownerId, agentId: null, agentName: null, actorProfile: null },
      payload: { title: "Secret Project Title Leak Test", description: "Confidential body" },
    });

    const authApp = express();
    authApp.use(express.json());
    authApp.use(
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
    authApp.use("/api", headlessQueuesEventsRoutes(db, { deploymentMode: "authenticated" }));
    authApp.use(errorHandler);
    const authSrv = createServer(authApp);
    await new Promise<void>((resolve) => authSrv.listen(0, "127.0.0.1", resolve));
    const authPort = (authSrv.address() as { port: number }).port;
    const authBase = `http://127.0.0.1:${authPort}`;

    try {
      const waitRes = await fetch(
        `${authBase}/api/companies/${company.id}/events/wait?after=evt_${leakedEv.seq - 1}&event=task.created&timeoutMs=0`,
        { headers: { "x-test-user-id": viewerId } },
      );
      expect(waitRes.status).toBe(204);

      const streamRes = await fetch(
        `${authBase}/api/companies/${company.id}/events/stream?after=evt_${leakedEv.seq - 1}`,
        { headers: { "x-test-user-id": viewerId } },
      );
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      const firstChunk = await reader.read();
      await reader.cancel();
      const text = Buffer.from(firstChunk.value ?? []).toString("utf8");
      expect(text).not.toContain("Secret Project Title Leak Test");

      // 4. listSchedules & cancelSchedule hide/deny private-issue schedules from non-granted company members
      const memberId = randomUUID();
      await db.insert(authUsers).values({
        id: memberId,
        name: "Priv NonMember",
        email: `${memberId}@example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(companyMemberships).values({
        companyId: company.id,
        principalType: "user",
        principalId: memberId,
        status: "active",
        membershipRole: "member",
      });
      await db
        .update(issues)
        .set({ privacyRootIssueId: privIssue.id })
        .where(eq(issues.id, privIssue.id));
      await db.insert(projectAccessMembers).values({
        companyId: company.id,
        projectId: privProject!.id,
        subjectType: "user",
        subjectId: ownerId,
      });
      await db.insert(issueAccessGrants).values({
        issueId: privIssue.id,
        subjectType: "user",
        subjectId: ownerId,
        source: "explicit",
      });

      const ownerSchedRes = await fetch(
        `${authBase}/api/companies/${company.id}/schedules`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-user-id": ownerId },
          body: JSON.stringify({
            target: privIssue.identifier,
            message: "Confidential schedule ping",
            in: "10m",
            post: false,
          }),
        },
      );
      expect(ownerSchedRes.status).toBe(201);
      const ownerSched = (await ownerSchedRes.json()) as ScheduleView;

      const memberListAll = await fetch(
        `${authBase}/api/companies/${company.id}/schedules`,
        { headers: { "x-test-user-id": memberId } },
      );
      expect(memberListAll.status).toBe(200);
      const memberListBody = (await memberListAll.json()) as { items: ScheduleView[] };
      expect(memberListBody.items.some((s) => s.id === ownerSched.id)).toBe(false);

      const memberListTarget = await fetch(
        `${authBase}/api/companies/${company.id}/schedules?target=${encodeURIComponent(privIssue.identifier!)}`,
        { headers: { "x-test-user-id": memberId } },
      );
      expect(memberListTarget.status).toBe(404);

      const memberCancel = await fetch(
        `${authBase}/api/companies/${company.id}/schedules/${ownerSched.id}`,
        { method: "DELETE", headers: { "x-test-user-id": memberId } },
      );
      expect(memberCancel.status).toBe(404);

      const ownerList = await fetch(
        `${authBase}/api/companies/${company.id}/schedules?target=${encodeURIComponent(privIssue.identifier!)}`,
        { headers: { "x-test-user-id": ownerId } },
      );
      expect(ownerList.status).toBe(200);
      const ownerListBody = (await ownerList.json()) as { items: ScheduleView[] };
      expect(ownerListBody.items.some((s) => s.id === ownerSched.id)).toBe(true);

      const ownerCancel = await fetch(
        `${authBase}/api/companies/${company.id}/schedules/${ownerSched.id}`,
        { method: "DELETE", headers: { "x-test-user-id": ownerId } },
      );
      expect(ownerCancel.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => authSrv.close(() => resolve()));
    }
  });

  it("10. enforces completion gates, cancelled-blocker holds, 30d schedule intervalMs, and browser-path interaction.resolved events", async () => {
    const { company, channel } = await seedCompanyAndChannel("gates-bigint-events");

    // 1. Cancelled blocker keeps dependent unready across explicit claim and pool claim
    const cancelledBlocker = await seedTask(company.id, company.issuePrefix, {
      title: "Cancelled blocker",
      channelId: channel.id,
      status: "cancelled",
    });
    const gatedDep = await seedTask(company.id, company.issuePrefix, {
      title: "Dependent held by cancelled blocker",
      channelId: channel.id,
    });
    await db.insert(issueRelations).values({
      companyId: company.id,
      issueId: cancelledBlocker.id,
      relatedIssueId: gatedDep.id,
      type: "blocks",
    });
    const claimBlocked = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issueId: gatedDep.id }),
      },
    );
    expect(claimBlocked.status).toBe(409);
    const poolBlocked = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: channel.path, wait: 0 }),
      },
    );
    expect(poolBlocked.status).toBe(204);

    // 2. completeTaskClaim enforces requiredQualityReview gate
    const qrTask = await seedTask(company.id, company.issuePrefix, {
      title: "Quality review gated task",
      channelId: channel.id,
    });
    await db
      .update(issues)
      .set({
        executionPolicy: {
          requiredQualityReview: {
            version: 1,
            deliverables: [{ key: "report", label: "Report" }],
          },
        },
      })
      .where(eq(issues.id, qrTask.id));
    const qrClaimRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issueId: qrTask.id }),
      },
    );
    expect(qrClaimRes.status).toBe(200);
    const qrClaim = (await qrClaimRes.json()) as TaskClaimView;
    const blockedComplete = await fetch(
      `${baseUrl}/api/issues/${qrTask.id}/claim/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": qrClaim.claimToken,
        },
        body: JSON.stringify({ claimEpoch: qrClaim.claimEpoch }),
      },
    );
    expect(blockedComplete.status).toBe(422);
    expect(((await blockedComplete.json()) as { code: string }).code).toBe(
      "required_quality_review_incomplete",
    );

    // 3. Long recurrence intervals (> int32 max ms) persist in scheduled_board_posts.interval_ms
    const sched30dRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/schedules`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          target: channel.path,
          message: "Monthly audit",
          every: "30d",
        }),
      },
    );
    expect(sched30dRes.status).toBe(201);
    const sched30d = (await sched30dRes.json()) as ScheduleView;
    expect(sched30d.intervalMs).toBe(2_592_000_000);

    // 4. Web UI / service-path interaction resolution emits interaction.resolved board event
    const askRes = await fetch(
      `${baseUrl}/api/issues/${qrTask.id}/ask`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": qrClaim.claimToken,
        },
        body: JSON.stringify({
          question: "Approve rollout?",
          choices: ["yes", "no"],
          claimToken: qrClaim.claimToken,
          idempotencyKey: "approve-rollout",
        }),
      },
    );
    expect(askRes.status).toBe(200);
    const askView = (await askRes.json()) as InteractionView;
    const waitEvPromise = fetch(
      `${baseUrl}/api/companies/${company.id}/events/wait?issueId=${qrTask.id}&event=interaction.resolved&after=${askView.cursor}&timeoutMs=3000`,
    );
    await issueThreadInteractionService(db).answerQuestions(
      { id: qrTask.id, companyId: company.id, status: "blocked" },
      askView.id,
      { answers: [{ questionId: "q1", optionIds: ["opt_1"] }] },
      { userId: "board-user" },
    );
    const waitEvRes = await waitEvPromise;
    expect(waitEvRes.status).toBe(200);
    const resolvedEv = (await waitEvRes.json()) as BoardEventView;
    expect(resolvedEv.type).toBe("interaction.resolved");
    expect(resolvedEv.payload.interactionId).toBe(askView.id);

    const repeatedAskRes = await fetch(`${baseUrl}/api/issues/${qrTask.id}/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        question: "Approve rollout?",
        choices: ["yes", "no"],
        idempotencyKey: "approve-rollout",
      }),
    });
    expect(repeatedAskRes.status).toBe(200);
    expect(await repeatedAskRes.json()).toMatchObject({
      id: askView.id,
      status: "answered",
      answer: "yes",
    });
    const threadRes = await fetch(`${baseUrl}/api/issues/${qrTask.id}?view=thread`);
    expect(threadRes.status).toBe(200);
    const thread = (await threadRes.json()) as ThreadDetailView;
    expect(thread.interactions.find((entry) => entry.id === askView.id)?.answer).toBe("yes");

    // 5. Completing a blocker with an unfinalized workspace withholds task.ready, then workspace_finalize backstop wakes waiting pool workers
    const [finalizeChannel] = await db
      .insert(channels)
      .values({
        companyId: company.id,
        path: "finalize-wake",
        visibility: "open",
      })
      .returning();
    const [execWs] = await db
      .insert(executionWorkspaces)
      .values({
        companyId: company.id,
        mode: "isolated_worktree",
        strategyType: "git_worktree",
        name: "blocker-ws",
      })
      .returning();
    const finalizeBlocker = await seedTask(company.id, company.issuePrefix, {
      title: "Finalize gated blocker",
      channelId: finalizeChannel!.id,
    });
    await db
      .update(issues)
      .set({ executionWorkspaceId: execWs!.id })
      .where(eq(issues.id, finalizeBlocker.id));
    await db.insert(workspaceOperations).values({
      companyId: company.id,
      executionWorkspaceId: execWs!.id,
      issueId: finalizeBlocker.id,
      phase: "workspace_prepare",
      status: "succeeded",
      startedAt: new Date(Date.now() - 2_000),
    });
    const poolDep = await seedTask(company.id, company.issuePrefix, {
      title: "Pool dependent waiting on finalize",
      channelId: finalizeChannel!.id,
    });
    await db.insert(issueRelations).values({
      companyId: company.id,
      issueId: finalizeBlocker.id,
      relatedIssueId: poolDep.id,
      type: "blocks",
    });

    const fbClaimRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issueId: finalizeBlocker.id }),
      },
    );
    expect(fbClaimRes.status).toBe(200);
    const fbClaim = (await fbClaimRes.json()) as TaskClaimView;

    const fbCompleteRes = await fetch(
      `${baseUrl}/api/issues/${finalizeBlocker.id}/claim/complete`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-claim-token": fbClaim.claimToken,
        },
        body: JSON.stringify({ claimEpoch: fbClaim.claimEpoch }),
      },
    );
    expect(fbCompleteRes.status).toBe(200);

    // Still unready while workspace_finalize has not succeeded
    const stillUnreadyClaim = await fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: finalizeChannel!.path, wait: 0 }),
      },
    );
    expect(stillUnreadyClaim.status).toBe(204);

    // Blocking pool worker waits while workspace_finalize completes and backstop runs
    const waitingWorkerClaim = fetch(
      `${baseUrl}/api/companies/${company.id}/tasks/claim`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: finalizeChannel!.path, wait: "3s" }),
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    await db.insert(workspaceOperations).values({
      companyId: company.id,
      executionWorkspaceId: execWs!.id,
      issueId: finalizeBlocker.id,
      phase: "workspace_finalize",
      status: "succeeded",
      startedAt: new Date(Date.now() - 500),
      finishedAt: new Date(),
    });
    await recoveryService(db, {
      enqueueWakeup: async () => null,
    }).reconcileResolvedDependencyWakeBackstop({
      blockerIssueId: finalizeBlocker.id,
      source: "workspace.finalize",
    });

    const wokenClaimRes = await waitingWorkerClaim;
    expect(wokenClaimRes.status).toBe(200);
    const wokenClaim = (await wokenClaimRes.json()) as TaskClaimView;
    expect(wokenClaim.issue.id).toBe(poolDep.id);
  });

  it("11. drains live SSE bursts in strict seq order with payload.labels filtering and immediate private-channel revocation", async () => {
    const { company, channel: openCh, agent } = await seedCompanyAndChannel("sse-burst");
    const [privCh] = await db
      .insert(channels)
      .values({
        companyId: company.id,
        path: "sec/live",
        visibility: "private",
        createdByUserId: "owner-user",
      })
      .returning();
    await db.insert(channelAccessMembers).values({
      companyId: company.id,
      channelId: privCh!.id,
      subjectType: "agent",
      subjectId: agent.id,
    });

    const openIssue = await seedTask(company.id, company.issuePrefix, {
      title: "Open burst thread",
      channelId: openCh.id,
    });
    const [privIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        channelId: privCh!.id,
        visibility: "private",
        title: "Private burst thread",
        status: "backlog",
        scope: "channel",
        issueNumber: ++issueSeq + 5000,
        identifier: `${company.issuePrefix}-${issueSeq + 5000}`,
        createdByUserId: "owner-user",
      })
      .returning();
    await db
      .update(issues)
      .set({ privacyRootIssueId: privIssue!.id })
      .where(eq(issues.id, privIssue!.id));

    const ac = new AbortController();
    const res = await fetch(
      `${baseUrl}/api/companies/${company.id}/events/stream?label=env%3Dprod`,
      {
        headers: {
          "x-test-actor-type": "agent",
          "x-test-agent-id": agent.id,
          "x-test-company-id": company.id,
        },
        signal: ac.signal,
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).not.toBeNull();

    const received: BoardEventView[] = [];
    const readerDone = (async () => {
      for await (const ev of parseSseEventStream(res.body!, ac.signal)) {
        received.push(ev);
      }
    })().catch(() => {});

    try {
      await new Promise((r) => setTimeout(r, 50));

      const expectedSeqs: number[] = [];
      for (let i = 0; i < 25; i += 1) {
        const matchEv = await appendBoardEvent(db, {
          companyId: company.id,
          type: "thread.posted",
          channelId: openCh.id,
          channelPath: openCh.path,
          issueId: openIssue.id,
          identifier: openIssue.identifier,
          actor: {
            principalType: "user",
            userId: "owner-user",
            agentId: null,
            agentName: null,
            actorProfile: "burst-bot",
          },
          payload: { title: `Burst #${i}`, labels: { env: "prod", idx: String(i) } },
        });
        expectedSeqs.push(matchEv.seq);
        publishCommittedBoardEvent(matchEv);

        if (i < 10) {
          const skipEv = await appendBoardEvent(db, {
            companyId: company.id,
            type: "thread.posted",
            channelId: openCh.id,
            channelPath: openCh.path,
            issueId: openIssue.id,
            identifier: openIssue.identifier,
            actor: {
              principalType: "user",
              userId: "owner-user",
              agentId: null,
              agentName: null,
              actorProfile: "burst-bot",
            },
            payload: { title: `Skip #${i}`, labels: { env: "staging" } },
          });
          publishCommittedBoardEvent(skipEv);
        }
      }

      const allowedPrivEv = await appendBoardEvent(db, {
        companyId: company.id,
        type: "thread.posted",
        channelId: privCh!.id,
        channelPath: privCh!.path,
        issueId: privIssue!.id,
        identifier: privIssue!.identifier,
        actor: {
          principalType: "user",
          userId: "owner-user",
          agentId: null,
          agentName: null,
          actorProfile: "owner",
        },
        payload: { title: "Before revocation", labels: { env: "prod" } },
      });
      expectedSeqs.push(allowedPrivEv.seq);
      publishCommittedBoardEvent(allowedPrivEv);

      await vi.waitFor(() => {
        expect(received.map((e) => e.seq)).toEqual(expectedSeqs);
      });

      await db
        .delete(channelAccessMembers)
        .where(
          and(
            eq(channelAccessMembers.channelId, privCh!.id),
            eq(channelAccessMembers.subjectId, agent.id),
          ),
        );

      const revokedPrivEv = await appendBoardEvent(db, {
        companyId: company.id,
        type: "thread.posted",
        channelId: privCh!.id,
        channelPath: privCh!.path,
        issueId: privIssue!.id,
        identifier: privIssue!.identifier,
        actor: {
          principalType: "user",
          userId: "owner-user",
          agentId: null,
          agentName: null,
          actorProfile: "owner",
        },
        payload: { title: "After revocation", labels: { env: "prod" } },
      });
      publishCommittedBoardEvent(revokedPrivEv);

      const sentinelEv = await appendBoardEvent(db, {
        companyId: company.id,
        type: "thread.posted",
        channelId: openCh.id,
        channelPath: openCh.path,
        issueId: openIssue.id,
        identifier: openIssue.identifier,
        actor: {
          principalType: "user",
          userId: "owner-user",
          agentId: null,
          agentName: null,
          actorProfile: "burst-bot",
        },
        payload: { title: "Sentinel after revocation", labels: { env: "prod" } },
      });
      expectedSeqs.push(sentinelEv.seq);
      publishCommittedBoardEvent(sentinelEv);

      await vi.waitFor(() => {
        expect(received.map((e) => e.seq)).toEqual(expectedSeqs);
      });
    } finally {
      ac.abort();
      await readerDone;
    }

    const [urgentLabelRow] = await db
      .insert(labels)
      .values({
        companyId: company.id,
        name: "urgent",
        color: "#ef4444",
      })
      .returning();

    const [maxBeforeRealBurst] = await db
      .select({ maxSeq: sql<number>`coalesce(max(${boardEvents.seq}), 0)::int` })
      .from(boardEvents)
      .where(eq(boardEvents.companyId, company.id));
    const afterBeforeRealBurst = `evt_${maxBeforeRealBurst?.maxSeq ?? 0}`;

    const claimOnlyAc = new AbortController();
    const claimOnlyRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/events/stream?event=task.claimed&label=urgent`,
      {
        headers: {
          "x-test-actor-type": "agent",
          "x-test-agent-id": agent.id,
          "x-test-company-id": company.id,
        },
        signal: claimOnlyAc.signal,
      },
    );
    expect(claimOnlyRes.status).toBe(200);
    const claimOnlyReceived: BoardEventView[] = [];
    const claimOnlyDone = (async () => {
      for await (const ev of parseSseEventStream(claimOnlyRes.body!, claimOnlyAc.signal)) {
        claimOnlyReceived.push(ev);
      }
    })().catch(() => {});

    const existsAc = new AbortController();
    const existsRes = await fetch(
      `${baseUrl}/api/companies/${company.id}/events/stream?label=urgent`,
      {
        headers: {
          "x-test-actor-type": "agent",
          "x-test-agent-id": agent.id,
          "x-test-company-id": company.id,
        },
        signal: existsAc.signal,
      },
    );
    expect(existsRes.status).toBe(200);
    const existsReceived: BoardEventView[] = [];
    const existsReaderDone = (async () => {
      for await (const ev of parseSseEventStream(existsRes.body!, existsAc.signal)) {
        existsReceived.push(ev);
      }
    })().catch(() => {});

    try {
      await new Promise((r) => setTimeout(r, 50));

      const untaggedCreateRes = await fetch(
        `${baseUrl}/api/companies/${company.id}/channels/posts`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            channel: "burst/open/real-1",
            status: "todo",
            title: "Initially untagged task",
          }),
        },
      );
      expect(untaggedCreateRes.status).toBe(201);
      const untaggedTask = (await untaggedCreateRes.json()) as HeadlessIssueView;

      await issueService(db).update(untaggedTask.id, {
        labelIds: [urgentLabelRow!.id],
      });

      const untaggedClaimRes = await fetch(
        `${baseUrl}/api/companies/${company.id}/tasks/claim`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-test-actor-type": "agent",
            "x-test-agent-id": agent.id,
            "x-test-company-id": company.id,
          },
          body: JSON.stringify({ channel: "burst/open/real-1" }),
        },
      );
      expect(untaggedClaimRes.status).toBe(200);
      const untaggedClaim = (await untaggedClaimRes.json()) as TaskClaimView;
      expect(untaggedClaim.issue.id).toBe(untaggedTask.id);

      await vi.waitFor(() => {
        expect(
          claimOnlyReceived.map((e) => `${e.issueId}:${e.type}`),
        ).toContain(`${untaggedTask.id}:task.claimed`);
        expect(
          existsReceived.map((e) => `${e.issueId}:${e.type}`),
        ).toContain(`${untaggedTask.id}:task.claimed`);
      });
      expect(
        claimOnlyReceived.find((e) => e.issueId === untaggedTask.id)?.payload.tagLabels,
      ).toEqual(["urgent"]);

      await issueService(db).update(untaggedTask.id, { labelIds: [] });

      const untaggedReleaseRes = await fetch(
        `${baseUrl}/api/issues/${untaggedTask.id}/claim/release`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-paperclip-claim-token": untaggedClaim.claimToken,
            "x-test-actor-type": "agent",
            "x-test-agent-id": agent.id,
            "x-test-company-id": company.id,
          },
          body: JSON.stringify({ claimEpoch: untaggedClaim.claimEpoch }),
        },
      );
      expect(untaggedReleaseRes.status).toBe(200);

      const taggedCreateRes = await fetch(
        `${baseUrl}/api/companies/${company.id}/channels/posts`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            channel: "burst/open/real-2",
            status: "todo",
            title: "Tagged lifecycle task",
            tagLabels: ["urgent"],
          }),
        },
      );
      expect(taggedCreateRes.status).toBe(201);
      const taggedTask = (await taggedCreateRes.json()) as HeadlessIssueView;

      const taggedClaimRes = await fetch(
        `${baseUrl}/api/companies/${company.id}/tasks/claim`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-test-actor-type": "agent",
            "x-test-agent-id": agent.id,
            "x-test-company-id": company.id,
          },
          body: JSON.stringify({ channel: "burst/open/real-2" }),
        },
      );
      expect(taggedClaimRes.status).toBe(200);
      const taggedClaim = (await taggedClaimRes.json()) as TaskClaimView;
      expect(taggedClaim.issue.id).toBe(taggedTask.id);

      const taggedCommentRes = await fetch(
        `${baseUrl}/api/issues/${taggedTask.id}/comments`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body: "Unlabeled comment while issue has urgent tag" }),
        },
      );
      expect(taggedCommentRes.status).toBe(201);

      await vi.waitFor(() => {
        expect(
          existsReceived.map((e) => `${e.issueId}:${e.type}`),
        ).toContain(`${taggedTask.id}:comment.posted`);
      });
      expect(
        existsReceived.find(
          (e) => e.issueId === taggedTask.id && e.type === "task.claimed",
        )?.payload.tagLabels,
      ).toEqual(["urgent"]);
      expect(
        existsReceived.find(
          (e) => e.issueId === taggedTask.id && e.type === "comment.posted",
        )?.payload.tagLabels,
      ).toEqual(["urgent"]);

      await issueService(db).update(taggedTask.id, { labelIds: [] });

      const taggedReleaseRes = await fetch(
        `${baseUrl}/api/issues/${taggedTask.id}/claim/release`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-paperclip-claim-token": taggedClaim.claimToken,
            "x-test-actor-type": "agent",
            "x-test-agent-id": agent.id,
            "x-test-company-id": company.id,
          },
          body: JSON.stringify({ claimEpoch: taggedClaim.claimEpoch }),
        },
      );
      expect(taggedReleaseRes.status).toBe(200);

      const kvCreateRes = await fetch(
        `${baseUrl}/api/companies/${company.id}/channels/posts`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            channel: "burst/open/real-3",
            status: "todo",
            title: "KV urgent lifecycle task",
            labels: { urgent: "1" },
          }),
        },
      );
      expect(kvCreateRes.status).toBe(201);
      const kvTask = (await kvCreateRes.json()) as HeadlessIssueView;

      const kvClaimRes = await fetch(
        `${baseUrl}/api/companies/${company.id}/tasks/claim`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-test-actor-type": "agent",
            "x-test-agent-id": agent.id,
            "x-test-company-id": company.id,
          },
          body: JSON.stringify({ channel: "burst/open/real-3" }),
        },
      );
      expect(kvClaimRes.status).toBe(200);
      const kvClaim = (await kvClaimRes.json()) as TaskClaimView;
      expect(kvClaim.issue.id).toBe(kvTask.id);

      const [legacyPreDeployRow] = await db
        .insert(boardEvents)
        .values({
          companyId: company.id,
          eventType: "task.lease_renewed",
          channelId: openCh.id,
          channelPath: "burst/open/real-3",
          issueId: kvTask.id,
          identifier: kvTask.identifier,
          actorType: "agent",
          actorId: agent.id,
          actorName: agent.name,
          payload: { leaseExpiresAt: "2099-01-01T00:00:00.000Z" },
        })
        .returning();

      const kvUnsetRes = await fetch(
        `${baseUrl}/api/issues/${kvTask.id}/kv-labels`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ unset: ["urgent"] }),
        },
      );
      expect(kvUnsetRes.status).toBe(200);

      const kvReleaseRes = await fetch(
        `${baseUrl}/api/issues/${kvTask.id}/claim/release`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-paperclip-claim-token": kvClaim.claimToken,
            "x-test-actor-type": "agent",
            "x-test-agent-id": agent.id,
            "x-test-company-id": company.id,
          },
          body: JSON.stringify({ claimEpoch: kvClaim.claimEpoch }),
        },
      );
      expect(kvReleaseRes.status).toBe(200);

      const expectedLivePairs = [
        `${untaggedTask.id}:task.claimed`,
        `${taggedTask.id}:task.created`,
        `${taggedTask.id}:task.ready`,
        `${taggedTask.id}:task.claimed`,
        `${taggedTask.id}:comment.posted`,
        `${kvTask.id}:task.created`,
        `${kvTask.id}:task.ready`,
        `${kvTask.id}:task.claimed`,
      ];

      await vi.waitFor(() => {
        expect(existsReceived.map((e) => `${e.issueId}:${e.type}`)).toEqual(
          expectedLivePairs,
        );
      });

      const expectedReplayPairs = [
        ...expectedLivePairs,
        `${kvTask.id}:task.lease_renewed`,
      ];
      expect(legacyPreDeployRow).toBeDefined();

      const replayAc = new AbortController();
      const replayRes = await fetch(
        `${baseUrl}/api/companies/${company.id}/events/stream?after=${encodeURIComponent(afterBeforeRealBurst)}&label=urgent`,
        {
          headers: {
            "x-test-actor-type": "agent",
            "x-test-agent-id": agent.id,
            "x-test-company-id": company.id,
          },
          signal: replayAc.signal,
        },
      );
      expect(replayRes.status).toBe(200);
      const replayReceived: BoardEventView[] = [];
      const replayDone = (async () => {
        for await (const ev of parseSseEventStream(replayRes.body!, replayAc.signal)) {
          replayReceived.push(ev);
        }
      })().catch(() => {});
      try {
        await vi.waitFor(() => {
          expect(replayReceived.map((e) => `${e.issueId}:${e.type}`)).toEqual(
            expectedReplayPairs,
          );
        });
      } finally {
        replayAc.abort();
        await replayDone;
      }
    } finally {
      claimOnlyAc.abort();
      existsAc.abort();
      await Promise.all([claimOnlyDone, existsReaderDone]);
    }
  });
});

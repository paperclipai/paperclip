import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

const REUSE_SETTLE_TIMEOUT_MS = 10_000;

describeEmbeddedPostgres("issue create reuse check inside the create transaction", () => {
  let db!: ReturnType<typeof createDb>;
  let singleConnectionDb!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const runId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-issue-create-reuse-check-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Coder", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", invocationSource: "manual", startedAt: new Date(),
    });
  }, 30_000);

  beforeEach(() => {
    singleConnectionDb = createDb(database!.connectionString, { maxConnections: 1 });
  });

  afterEach(async () => {
    await singleConnectionDb.$client.end({ timeout: 1 });
  });

  afterAll(async () => {
    await database?.cleanup();
  });

  function app() {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => {
      req.actor = {
        type: "agent", companyId, agentId, runId, source: "agent_jwt", onBehalfOfUserId: null, onBehalfOfMemberships: [],
      } as Express.Request["actor"];
      next();
    });
    instance.use("/api", issueRoutes(singleConnectionDb, {} as never));
    instance.use(errorHandler);
    return instance;
  }

  async function createIssue(body: Record<string, unknown>) {
    const timedOut = new Promise<"timed out">((resolve) => {
      setTimeout(() => resolve("timed out"), REUSE_SETTLE_TIMEOUT_MS).unref();
    });
    const response = request(app()).post(`/api/companies/${companyId}/issues`).send(body).then((res) => res);
    return Promise.race([response, timedOut]);
  }

  it("reuses a task found by idempotency key with a one-connection pool", async () => {
    const body = { title: "Rotate the deploy key", idempotencyKey: `reuse-${randomUUID()}` };
    const first = await createIssue(body);
    expect(first).not.toBe("timed out");
    expect(first).toMatchObject({ status: 201 });

    const reused = await createIssue(body);
    expect(reused).not.toBe("timed out");
    expect(reused).toMatchObject({
      status: 200,
      body: { id: (first as request.Response).body.id, deduplicated: true, deduplicationReason: "idempotency_key" },
    });
  }, 30_000);

  it("reuses a recent open task with the same title with a one-connection pool", async () => {
    const body = { title: `Update the runbook ${randomUUID()}` };
    const first = await createIssue(body);
    expect(first).not.toBe("timed out");
    expect(first).toMatchObject({ status: 201 });

    const reused = await createIssue(body);
    expect(reused).not.toBe("timed out");
    expect(reused).toMatchObject({
      status: 200,
      body: { id: (first as request.Response).body.id, deduplicated: true, deduplicationReason: "recent_open_title" },
    });
  }, 30_000);
});

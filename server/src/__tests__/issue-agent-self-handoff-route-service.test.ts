import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { recordAgentSelfHandoff } from "../services/agent-self-handoff.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const hooks = vi.hoisted(() => ({ beforeUpdate: null as null | (() => Promise<void>) }));

vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  return {
    ...actual,
    issueService: (db: Db) => {
      const real = actual.issueService(db);
      return {
        ...real,
        update: async (...args: Parameters<typeof real.update>) => {
          const beforeUpdate = hooks.beforeUpdate;
          hooks.beforeUpdate = null;
          if (beforeUpdate) await beforeUpdate();
          return real.update(...args);
        },
      };
    },
  };
});

const { issueService } = await import("../services/index.js");

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("agent self-handoff route/service fence", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-agent-self-handoff-route-");
    db = createDb(temporary.connectionString, { maxConnections: 4 });
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Agent hand-off", issuePrefix: `H${companyId.slice(0, 6)}` });
    const [owner] = await db.insert(agents).values({ companyId, name: "Outgoing", role: "engineer", adapterType: "process", status: "active" }).returning();
    const [peer] = await db.insert(agents).values({ companyId, name: "Recipient", role: "engineer", adapterType: "process", status: "active" }).returning();
    const [created] = await db.insert(issues).values({
      companyId, title: "Task handed to a peer", status: "todo", assigneeAgentId: owner!.id,
      resultSchemaRef: "test-report@1", kvLabels: { stage: "build" },
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: owner!.id, invocationSource: "assignment", status: "running", runtimeMode: "legacy",
      startedAt: new Date(), contextSnapshot: { issueId: created!.id, taskId: created!.id },
    }).returning();
    const [issue] = await db.update(issues).set({
      status: "in_progress", checkoutRunId: run!.id, executionRunId: run!.id, executionLockedAt: new Date(),
    }).where(eq(issues.id, created!.id)).returning();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: owner!.id, companyId, runId: run!.id, source: "agent_jwt" } as typeof req.actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    const handOff = async () => {
      expect(await recordAgentSelfHandoff(db, {
        companyId, runId: run!.id, agentId: owner!.id, issueId: issue!.id, assigneeAgentId: peer!.id,
      })).toBe(true);
      await issueService(db).update(issue!.id, {
        assigneeAgentId: peer!.id, status: "todo", actorAgentId: owner!.id, actorRunId: run!.id,
      });
    };
    return { app, issue: issue!, peerId: peer!.id, handOff };
  }

  it.each([
    ["kvLabels", { kvLabels: { stage: "late" } }],
    ["output", { output: { passed: true, summary: "late" } }],
  ])("rejects a %s-only write that passed the route guard before the hand-off committed", async (_name, body) => {
    const { app, issue, peerId, handOff } = await fixture();
    let handedOff = false;
    hooks.beforeUpdate = async () => { await handOff(); handedOff = true; };

    const response = await request(app).patch(`/api/issues/${issue.id}`).send(body);

    expect(handedOff).toBe(true);
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.details).toMatchObject({ code: "issue_handed_off" });
    const [saved] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(saved).toMatchObject({ assigneeAgentId: peerId, status: "todo", kvLabels: { stage: "build" } });
    expect(saved?.schemaBlocks ?? []).toEqual(issue.schemaBlocks ?? []);
  });

  it("still lets the outgoing run comment on the task it handed off", async () => {
    const { app, issue, peerId, handOff } = await fixture();
    await handOff();

    const response = await request(app).patch(`/api/issues/${issue.id}`).send({ comment: "Handed to the recipient." });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const [saved] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(saved).toMatchObject({ assigneeAgentId: peerId, status: "todo" });
  });
});

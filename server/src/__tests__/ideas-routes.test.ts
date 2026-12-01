import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, ideaGuidance, ideas, issues } from "@paperclipai/db";
import { DEFAULT_IDEA_GUIDANCE } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { ideaRoutes } from "../routes/ideas.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_IDEAS_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping embedded Postgres ideas tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

describeEmbeddedPostgres("ideas routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ideas-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
    if (externalUrl) await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  }, 20_000);

  afterEach(async () => {
    await db.delete(ideas);
    await db.delete(ideaGuidance);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function fixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    // Issue prefixes are unique, so each company in a test gets its own.
    const issuePrefix = `ID${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Ideas", issuePrefix });
    await db.insert(agents).values({ id: agentId, companyId, name: "Builder", role: "engineer" });

    const agentApp = express();
    agentApp.use(express.json());
    agentApp.use((req, _res, next) => {
      req.actor = {
        type: "agent", source: "agent_jwt", agentId, companyId, onBehalfOfUserId: "local-board",
        onBehalfOfMemberships: [{ companyId, membershipRole: "member", status: "active" }],
      };
      next();
    });
    agentApp.use("/api", ideaRoutes(db));
    agentApp.use(errorHandler);

    const boardApp = express();
    boardApp.use(express.json());
    boardApp.use((req, _res, next) => {
      // A signed-in member, not the implicit local board, so company scoping applies.
      (req as any).actor = { type: "board", source: "session", userId: "local-board", companyIds: [companyId], isInstanceAdmin: false };
      next();
    });
    boardApp.use("/api", ideaRoutes(db));
    boardApp.use(errorHandler);

    return { companyId, agentId, agentApp, boardApp };
  }

  it("lets an agent suggest ideas, dedups by open title and ranks by score", async () => {
    const { companyId, agentId, agentApp, boardApp } = await fixture();

    const low = await request(agentApp)
      .post(`/api/companies/${companyId}/ideas`)
      .send({ kind: "work", title: "Write the onboarding doc", why: "Two tasks asked for it.", score: 20 });
    expect(low.status).toBe(201);
    expect(low.body.authorAgentId).toBe(agentId);

    const high = await request(agentApp)
      .post(`/api/companies/${companyId}/ideas`)
      .send({ kind: "workflow", title: "Cache the build", why: "Installs keep timing out.", impact: "6 min per run", score: 80 });
    expect(high.status).toBe(201);

    const repeat = await request(agentApp)
      .post(`/api/companies/${companyId}/ideas`)
      .send({ kind: "workflow", title: "cache the build", why: "Same thing again." });
    expect(repeat.status).toBe(200);
    expect(repeat.body.id).toBe(high.body.id);

    const list = await request(boardApp).get(`/api/companies/${companyId}/ideas?status=open`);
    expect(list.status).toBe(200);
    expect(list.body.map((idea: { title: string }) => idea.title)).toEqual(["Cache the build", "Write the onboarding doc"]);

    const logged = await db.select().from(activityLog).where(eq(activityLog.action, "idea.created"));
    expect(logged).toHaveLength(2);
  });

  it("keeps accepting and dismissing for the board, and links the task", async () => {
    const { companyId, agentApp, boardApp } = await fixture();
    const created = await request(agentApp)
      .post(`/api/companies/${companyId}/ideas`)
      .send({ kind: "agent", title: "Add a QA agent", why: "Reviews wait two days." });
    const ideaId = created.body.id as string;

    const agentTry = await request(agentApp).patch(`/api/ideas/${ideaId}`).send({ status: "dismissed" });
    expect(agentTry.status).toBe(403);

    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Add a QA agent", createdByUserId: "local-board" });
    const accepted = await request(boardApp)
      .patch(`/api/ideas/${ideaId}`)
      .send({ status: "accepted", issueId, comment: "Start next week" });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ status: "accepted", issueId, comment: "Start next week", resolvedByUserId: "local-board" });

    const reopened = await request(boardApp).patch(`/api/ideas/${ideaId}`).send({ status: "open" });
    expect(reopened.body).toMatchObject({ status: "open", issueId: null, comment: null, resolvedAt: null });

    const foreignIssue = await request(boardApp)
      .patch(`/api/ideas/${ideaId}`)
      .send({ status: "accepted", issueId: randomUUID() });
    expect(foreignIssue.status).toBe(422);
  });

  it("serves the default guidance until the board saves its own, and restores it on empty", async () => {
    const { companyId, agentApp, boardApp } = await fixture();

    const initial = await request(agentApp).get(`/api/companies/${companyId}/ideas/guidance`);
    expect(initial.body).toMatchObject({ prompt: DEFAULT_IDEA_GUIDANCE, isDefault: true });

    const agentWrite = await request(agentApp).put(`/api/companies/${companyId}/ideas/guidance`).send({ prompt: "Anything" });
    expect(agentWrite.status).toBe(403);

    const saved = await request(boardApp).put(`/api/companies/${companyId}/ideas/guidance`).send({ prompt: "  Look for cost savings.  " });
    expect(saved.body).toMatchObject({ prompt: "Look for cost savings.", isDefault: false });
    const read = await request(agentApp).get(`/api/companies/${companyId}/ideas/guidance`);
    expect(read.body.prompt).toBe("Look for cost savings.");

    const restored = await request(boardApp).put(`/api/companies/${companyId}/ideas/guidance`).send({ prompt: "" });
    expect(restored.body).toMatchObject({ prompt: DEFAULT_IDEA_GUIDANCE, isDefault: true });
  });

  it("keeps companies apart", async () => {
    const first = await fixture();
    const second = await fixture();
    const created = await request(first.agentApp)
      .post(`/api/companies/${first.companyId}/ideas`)
      .send({ kind: "work", title: "Private", why: "Only for the first company." });

    const crossRead = await request(second.agentApp).get(`/api/companies/${first.companyId}/ideas`);
    expect(crossRead.status).toBe(403);
    const crossWrite = await request(second.boardApp).patch(`/api/ideas/${created.body.id}`).send({ status: "dismissed" });
    expect(crossWrite.status).toBe(403);
  });
});

import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  issues,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { agentService } from "../services/agents.js";
import { skillAccessRequestContext } from "../services/skill-access.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres agent detail perf tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("agent detail and activity-summary SQL perf", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-detail-perf-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.delete(principalPermissionGrants);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use(skillAccessRequestContext);
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function recordStatements<T>(work: () => Promise<T>) {
    const statements: string[] = [];
    const client = db.$client as unknown as {
      options: { debug?: ((conn: number, query: string) => void) | boolean };
    };
    const previousDebug = client.options.debug;
    client.options.debug = (_conn, query) => {
      statements.push(query);
    };
    try {
      return { result: await work(), statements };
    } finally {
      client.options.debug = previousDebug;
    }
  }

  async function seedOrgChain() {
    const [company] = await db
      .insert(companies)
      .values({ name: "Perf Co", issuePrefix: "PRF" })
      .returning();

    const [ceo] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: "Ada CEO",
        role: "ceo",
        title: "Chief Executive Officer",
      })
      .returning();

    const [vp] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: "Grace VP",
        role: "cto",
        title: "VP Engineering",
        reportsTo: ceo!.id,
      })
      .returning();

    const [lead] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: "Linus Lead",
        role: "engineer",
        title: "Staff Engineer",
        reportsTo: vp!.id,
      })
      .returning();

    const [ic] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: "Codie",
        role: "engineer",
        title: "Software Engineer",
        reportsTo: lead!.id,
        adapterConfig: { instructions: "x".repeat(2048) },
      })
      .returning();

    const now = new Date();
    await db.insert(costEvents).values([
      {
        companyId: company!.id,
        agentId: ic!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 125,
        occurredAt: now,
      },
      {
        companyId: company!.id,
        agentId: lead!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 50,
        occurredAt: now,
      },
      {
        companyId: company!.id,
        agentId: ceo!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 200,
        occurredAt: now,
      },
    ]);

    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "agent",
      principalId: ic!.id,
      status: "active",
      membershipRole: "member",
    });

    await db.insert(principalPermissionGrants).values({
      companyId: company!.id,
      principalType: "agent",
      principalId: ic!.id,
      permissionKey: "tasks:assign",
    });

    return { company: company!, ceo: ceo!, vp: vp!, lead: lead!, ic: ic! };
  }

  it("GET /api/agents/:id/activity-summary executes zero cost_events queries and skips JSONB agent reads", async () => {
    const { company, ic } = await seedOrgChain();
    const [hiddenIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Hidden Issue",
        status: "todo",
        hiddenAt: new Date(),
      })
      .returning();
    const [visibleIssue] = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Visible Issue",
        status: "todo",
      })
      .returning();

    const now = Date.now();
    const sinceIso = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
    await db.insert(activityLog).values([
      {
        companyId: company.id,
        actorType: "agent",
        actorId: ic.id,
        agentId: ic.id,
        action: "issue.updated",
        entityType: "issue",
        entityId: hiddenIssue!.id,
        createdAt: new Date(now - 30_000),
      },
      {
        companyId: company.id,
        actorType: "agent",
        actorId: ic.id,
        agentId: ic.id,
        action: "issue.updated",
        entityType: "issue",
        entityId: visibleIssue!.id,
        createdAt: new Date(now - 20_000),
      },
      {
        companyId: company.id,
        actorType: "agent",
        actorId: ic.id,
        agentId: ic.id,
        action: "agent.status_changed",
        entityType: "agent",
        entityId: ic.id,
        createdAt: new Date(now - 10_000),
      },
    ]);

    const app = createApp({
      type: "board",
      userId: "user-admin",
      companyIds: [company.id],
      source: "session",
      isInstanceAdmin: true,
    });

    // UUID path
    const uuidRun = await recordStatements(() =>
      request(app)
        .get(`/api/agents/${ic.id}/activity-summary`)
        .query({ since: sinceIso, cap: "200" }),
    );
    expect(uuidRun.result.status).toBe(200);
    expect(uuidRun.result.body).toEqual({ count: 2, capped: false });

    const uuidCostQueries = uuidRun.statements.filter((q) => /cost_events/i.test(q));
    expect(uuidCostQueries).toHaveLength(0);
    const uuidAgentJsonbQueries = uuidRun.statements.filter(
      (q) => /from\s+"?agents"?/i.test(q) && /adapter_config|runtime_config/i.test(q),
    );
    expect(uuidAgentJsonbQueries).toHaveLength(0);

    // Slug path — reuses resolved scope without re-querying agents
    const slugRun = await recordStatements(() =>
      request(app)
        .get(`/api/agents/codie/activity-summary`)
        .query({ companyId: company.id, since: sinceIso, cap: "200" }),
    );
    expect(slugRun.result.status).toBe(200);
    expect(slugRun.result.body).toEqual({ count: 2, capped: false });

    const slugCostQueries = slugRun.statements.filter((q) => /cost_events/i.test(q));
    expect(slugCostQueries).toHaveLength(0);
    const slugAgentQueries = slugRun.statements.filter((q) => /from\s+"?agents"?/i.test(q));
    expect(slugAgentQueries).toHaveLength(1);
    const slugAgentJsonbQueries = slugAgentQueries.filter((q) => /adapter_config|runtime_config/i.test(q));
    expect(slugAgentJsonbQueries).toHaveLength(0);
  });

  it("GET /api/agents/:slug executes 1 cost_events query and 1 chain query with identical payload", async () => {
    const { company, ceo, vp, lead, ic } = await seedOrgChain();
    const app = createApp({
      type: "board",
      userId: "user-admin",
      companyIds: [company.id],
      source: "session",
      isInstanceAdmin: true,
    });

    const { result: res, statements } = await recordStatements(() =>
      request(app)
        .get("/api/agents/codie")
        .query({ companyId: company.id }),
    );

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(ic.id);
    expect(res.body.name).toBe("Codie");
    expect(res.body.urlKey).toBe("codie");
    expect(res.body.spentMonthlyCents).toBe(125);
    expect(res.body.chainOfCommand).toEqual([
      { id: lead.id, name: "Linus Lead", role: "engineer", title: "Staff Engineer" },
      { id: vp.id, name: "Grace VP", role: "cto", title: "VP Engineering" },
      { id: ceo.id, name: "Ada CEO", role: "ceo", title: "Chief Executive Officer" },
    ]);
    expect(res.body.access).toMatchObject({
      canAssignTasks: true,
      taskAssignSource: "explicit_grant",
    });
    expect(res.body.access.membership).toMatchObject({
      principalType: "agent",
      principalId: ic.id,
      status: "active",
    });
    expect(res.body.access.grants).toEqual(
      expect.arrayContaining([expect.objectContaining({ permissionKey: "tasks:assign" })]),
    );

    // Exactly 1 cost_events spend query (from getById), never repeated in resolveByReference or getChainOfCommand
    const costQueries = statements.filter((q) => /cost_events/i.test(q));
    expect(costQueries).toHaveLength(1);

    // Chain of command is a single recursive CTE, not N+1 sequential getById calls.
    // Total `from agents` queries across the entire request:
    // 1 (resolveByReference lightweight projection) + 1 (getById row) + 1 (readAgentReportingChain) + 1 (getChainOfCommand CTE) = 4
    // Before optimization this was 1 + 1 + 1 + (1 + 3) * 2 = 11!
    const agentQueries = statements.filter((q) => /from\s+"?agents"?/i.test(q));
    expect(agentQueries.length).toBeLessThanOrEqual(4);

    // resolveByReference must not fetch JSONB columns across the whole company
    const fullAgentTableScans = agentQueries.filter(
      (q) => /adapter_config/i.test(q) && /where\b[^;]*company_id/i.test(q),
    );
    expect(fullAgentTableScans).toHaveLength(0);
  });

  it("getChainOfCommand handles cycles, root agents, and missing agents with zero cost_events queries", async () => {
    const { company, ceo, vp, lead, ic } = await seedOrgChain();
    const svc = agentService(db);

    // Top-level CEO has empty chain
    const ceoChain = await recordStatements(() => svc.getChainOfCommand(ceo.id));
    expect(ceoChain.result).toEqual([]);
    expect(ceoChain.statements.filter((q) => /cost_events/i.test(q))).toHaveLength(0);

    // Missing agent has empty chain
    const missingChain = await svc.getChainOfCommand(randomUUID());
    expect(missingChain).toEqual([]);

    // Cycle: ceo -> vp -> lead -> ic, now set ceo.reportsTo = vp.id (cycle between ceo & vp)
    await db.update(agents).set({ reportsTo: vp.id }).where(eq(agents.id, ceo.id));
    const cycleRun = await recordStatements(() => svc.getChainOfCommand(ic.id));
    expect(cycleRun.result).toEqual([
      { id: lead.id, name: "Linus Lead", role: "engineer", title: "Staff Engineer" },
      { id: vp.id, name: "Grace VP", role: "cto", title: "VP Engineering" },
      { id: ceo.id, name: "Ada CEO", role: "ceo", title: "Chief Executive Officer" },
    ]);
    expect(cycleRun.statements.filter((q) => /cost_events/i.test(q))).toHaveLength(0);
    expect(cycleRun.statements).toHaveLength(1);

    // Self-reporting agent
    const [selfAgent] = await db
      .insert(agents)
      .values({ companyId: company.id, name: "Loop Bot", role: "engineer" })
      .returning();
    await db.update(agents).set({ reportsTo: selfAgent!.id }).where(eq(agents.id, selfAgent!.id));
    expect(await svc.getChainOfCommand(selfAgent!.id)).toEqual([]);
  });

  it("resolveByReference resolves UUID and slug with lightweight projection and zero cost_events queries", async () => {
    const { company, ic } = await seedOrgChain();
    const svc = agentService(db);

    const uuidRun = await recordStatements(() => svc.resolveByReference(company.id, ic.id));
    expect(uuidRun.result.ambiguous).toBe(false);
    expect(uuidRun.result.agent).toMatchObject({
      id: ic.id,
      companyId: company.id,
      name: "Codie",
      urlKey: "codie",
      status: "idle",
      orgChainHealth: { status: "healthy" },
    });
    expect(uuidRun.statements.filter((q) => /cost_events/i.test(q))).toHaveLength(0);
    expect(uuidRun.statements.filter((q) => /adapter_config/i.test(q))).toHaveLength(0);

    const slugRun = await recordStatements(() => svc.resolveByReference(company.id, "codie"));
    expect(slugRun.result.ambiguous).toBe(false);
    expect(slugRun.result.agent).toMatchObject({
      id: ic.id,
      companyId: company.id,
      name: "Codie",
      urlKey: "codie",
      orgChainHealth: { status: "healthy" },
    });
    expect(slugRun.statements.filter((q) => /cost_events/i.test(q))).toHaveLength(0);
    expect(slugRun.statements.filter((q) => /adapter_config/i.test(q))).toHaveLength(0);
  });
});

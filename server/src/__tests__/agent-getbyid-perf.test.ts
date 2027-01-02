import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, costEvents, createDb } from "@paperclipai/db";
import { getAgentWorkEligibility } from "@paperclipai/shared";
import { agentRecordQueries } from "../lib/agent-records.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres getById perf tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("agentRecordQueries.getById single-CTE perf and parity", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-getbyid-perf-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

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

  async function seedOrgAndSpend() {
    const [company] = await db
      .insert(companies)
      .values({ name: "Single CTE Co", issuePrefix: "CTE" })
      .returning();
    const [otherCompany] = await db
      .insert(companies)
      .values({ name: "Other Co", issuePrefix: "OTH" })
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

    const pausedAt = new Date("2026-01-15T12:00:00.000Z");
    const lastHeartbeatAt = new Date("2026-01-16T08:30:00.000Z");
    const [ic] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: "Codie Worker",
        role: "engineer",
        title: "Software Engineer",
        reportsTo: lead!.id,
        status: "idle",
        lifecycleState: "ready",
        lifecycleHolds: ["manual_hold"],
        lifecycleVersion: 3,
        adapterType: "process",
        adapterConfig: { command: "node", timeoutSec: 60 },
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } },
        budgetMonthlyCents: 5000,
        spentMonthlyCents: 9999,
        pausedAt,
        lastHeartbeatAt,
        metadata: { team: "core" },
        harnessVerifiedDigest: "secret-digest-should-not-leak",
      })
      .returning();

    const [otherAgent] = await db
      .insert(agents)
      .values({
        companyId: otherCompany!.id,
        name: "Foreign Agent",
        role: "engineer",
      })
      .returning();

    const now = new Date();
    const currentMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
    const previousMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0, 23, 59, 59, 0));
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));

    await db.insert(costEvents).values([
      {
        companyId: company!.id,
        agentId: ic!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 120,
        occurredAt: currentMonthStart,
      },
      {
        companyId: company!.id,
        agentId: ic!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 35,
        occurredAt: now,
      },
      // Excluded: previous UTC month
      {
        companyId: company!.id,
        agentId: ic!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 400,
        occurredAt: previousMonth,
      },
      // Excluded: next UTC month boundary (lt end)
      {
        companyId: company!.id,
        agentId: ic!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 500,
        occurredAt: nextMonth,
      },
      // Excluded: different agent in same company
      {
        companyId: company!.id,
        agentId: lead!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 250,
        occurredAt: now,
      },
      // Excluded: different company
      {
        companyId: otherCompany!.id,
        agentId: otherAgent!.id,
        provider: "openai",
        model: "gpt-5",
        costCents: 300,
        occurredAt: now,
      },
    ]);

    return { company: company!, ceo: ceo!, vp: vp!, lead: lead!, ic: ic!, pausedAt, lastHeartbeatAt };
  }

  it("executes exactly 1 SQL query for getById and preserves full row shape, reporting chain, and UTC-month spend", async () => {
    const { company, ceo, vp, lead, ic, pausedAt, lastHeartbeatAt } = await seedOrgAndSpend();
    const queries = agentRecordQueries(db);

    const { result, statements } = await recordStatements(() => queries.getById(ic.id));

    expect(statements).toHaveLength(1);
    expect(result).not.toBeNull();
    expect(result!.id).toBe(ic.id);
    expect(result!.companyId).toBe(company.id);
    expect(result!.name).toBe("Codie Worker");
    expect(result!.urlKey).toBe("codie-worker");
    expect(result!.spentMonthlyCents).toBe(155);
    expect(result!.budgetMonthlyCents).toBe(5000);
    expect(result!.lifecycleHolds).toEqual(["manual_hold"]);
    expect(result!.lifecycleVersion).toBe(3);
    expect(result!.adapterConfig).toEqual({ command: "node", timeoutSec: 60 });
    expect(result!.runtimeConfig).toEqual({ heartbeat: { maxConcurrentRuns: 2 } });
    expect(result!.metadata).toEqual({ team: "core" });
    expect(result!.createdAt).toBeInstanceOf(Date);
    expect(result!.updatedAt).toBeInstanceOf(Date);
    expect(result!.pausedAt).toEqual(pausedAt);
    expect(result!.lastHeartbeatAt).toEqual(lastHeartbeatAt);
    expect(result!.avatarUrl).toMatch(/^\/api\/agent-avatars\//);
    expect("harnessVerifiedDigest" in result!).toBe(false);
    expect("harnessVerifiedAt" in result!).toBe(false);
    expect("lifecycleOperation" in result!).toBe(false);
    expect("lifecycleRequiredPluginIds" in result!).toBe(false);

    const companyRows = await queries.listCompanyAgentEligibilityRows(company.id);
    const expectedHealth = getAgentWorkEligibility({
      agent: { id: ic.id, companyId: company.id, name: ic.name, status: ic.status, reportsTo: ic.reportsTo },
      agents: companyRows,
    }).orgChainHealth;
    expect(result!.orgChainHealth).toEqual(expectedHealth);
    expect(result!.orgChainHealth.fullChain.map((node) => node.id)).toEqual([ic.id, lead.id, vp.id, ceo.id]);
  });

  it("returns null in 1 SQL query when agent does not exist", async () => {
    const queries = agentRecordQueries(db);
    const { result, statements } = await recordStatements(() => queries.getById(randomUUID()));
    expect(result).toBeNull();
    expect(statements).toHaveLength(1);
  });

  it("handles root agents, terminated ancestors, cycles, and self-reporting agents in 1 SQL query each", async () => {
    const { company, ceo, vp, lead, ic } = await seedOrgAndSpend();
    const queries = agentRecordQueries(db);

    // 1. Root agent (reportsTo = null)
    const rootRun = await recordStatements(() => queries.getById(ceo.id));
    expect(rootRun.statements).toHaveLength(1);
    expect(rootRun.result?.orgChainHealth.reason).toBe("healthy");
    expect(rootRun.result?.spentMonthlyCents).toBe(0);

    // 2. Terminated ancestor
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, vp.id));
    const termRun = await recordStatements(() => queries.getById(ic.id));
    expect(termRun.statements).toHaveLength(1);
    expect(termRun.result?.orgChainHealth.reason).toBe("terminated_ancestor");
    const termCompanyRows = await queries.listCompanyAgentEligibilityRows(company.id);
    expect(termRun.result?.orgChainHealth).toEqual(
      getAgentWorkEligibility({
        agent: { id: ic.id, companyId: company.id, name: ic.name, status: ic.status, reportsTo: ic.reportsTo },
        agents: termCompanyRows,
      }).orgChainHealth,
    );

    // 3. Multi-node cycle: ceo -> vp -> lead -> ic, set ceo.reportsTo = vp.id
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, vp.id));
    await db.update(agents).set({ reportsTo: vp.id }).where(eq(agents.id, ceo.id));
    const cycleRun = await recordStatements(() => queries.getById(ic.id));
    expect(cycleRun.statements).toHaveLength(1);
    const cycleCompanyRows = await queries.listCompanyAgentEligibilityRows(company.id);
    expect(cycleRun.result?.orgChainHealth).toEqual(
      getAgentWorkEligibility({
        agent: { id: ic.id, companyId: company.id, name: ic.name, status: ic.status, reportsTo: ic.reportsTo },
        agents: cycleCompanyRows,
      }).orgChainHealth,
    );
    expect(cycleRun.result?.orgChainHealth.reason).toBe("cycle");
    expect(cycleRun.result?.orgChainHealth.fullChain.map((n) => n.id)).toEqual([ic.id, lead.id, vp.id, ceo.id, vp.id]);

    // 4. Self-reporting agent
    const [selfAgent] = await db
      .insert(agents)
      .values({ companyId: company.id, name: "Self Loop", role: "engineer" })
      .returning();
    await db.update(agents).set({ reportsTo: selfAgent!.id }).where(eq(agents.id, selfAgent!.id));
    const selfRun = await recordStatements(() => queries.getById(selfAgent!.id));
    expect(selfRun.statements).toHaveLength(1);
    const selfCompanyRows = await queries.listCompanyAgentEligibilityRows(company.id);
    expect(selfRun.result?.orgChainHealth).toEqual(
      getAgentWorkEligibility({
        agent: {
          id: selfAgent!.id,
          companyId: company.id,
          name: selfAgent!.name,
          status: selfAgent!.status,
          reportsTo: selfAgent!.id,
        },
        agents: selfCompanyRows,
      }).orgChainHealth,
    );
    expect(selfRun.result?.orgChainHealth.reason).toBe("cycle");
  });
});

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { responsibilityDashboardService } from "../services/responsibility-dashboard.js";

const OWNER = "board-owner";
const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeDb = embeddedSupport.supported ? describe : describe.skip;

type QueryTrace = {
  sql: string;
  wave: number;
};

function createWaveTracingDb(baseDb: Db) {
  const traces: QueryTrace[] = [];
  let wave = 0;
  let scheduled = false;
  const recorded = drizzle(baseDb.$client, {
    schema: baseDb._.fullSchema,
    logger: {
      logQuery(query: string) {
        if (!scheduled) {
          scheduled = true;
          wave += 1;
          queueMicrotask(() => {
            scheduled = false;
          });
        }
        traces.push({ sql: query, wave });
      },
    },
  }) as unknown as Db;
  return { db: recorded, traces };
}

describeDb("responsibilityDashboardService wave and query efficiency", () => {
  let db: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-resp-dash-perf-");
    db = createDb(tempDb.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
  }, 60_000);

  afterAll(async () => {
    if (tempDb) await tempDb.cleanup();
  });

  async function seedCompanyWithAgent() {
    const [company] = await db
      .insert(companies)
      .values({
        name: `Perf Co ${randomUUID().slice(0, 6)}`,
        issuePrefix: `P${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: "CEO",
        role: "ceo",
        status: "idle",
        adapterType: "process",
      })
      .returning();
    return { company: company!, agent: agent! };
  }

  function boardActor(userId: string) {
    return {
      userId,
      runId: null,
      identityContextId: null,
      authorizationActor: {
        type: "board" as const,
        userId,
        source: "local_implicit" as const,
        isInstanceAdmin: true,
      },
    };
  }

  it("hydrates pending proposal in one issue_thread_interactions query with exact getById parity", async () => {
    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    const { company, agent } = await seedCompanyWithAgent();
    const svc = responsibilityDashboardService(db);
    const interactions = issueThreadInteractionService(db);

    const started = await svc.startConversation(
      company.id,
      OWNER,
      { mode: "create", agentId: agent.id },
      boardActor(OWNER),
    );

    const { interaction: createdProposal } = await svc.propose(
      started.issue,
      {
        message: "Initial dashboard proposal",
        changes: [
          { op: "add_area", ref: "product", name: "Product", reason: "Core ownership" },
          { op: "add_responsibility", areaRef: "product", sentence: "Ship reliable weekly releases" },
        ],
      },
      { agentId: agent.id, runId: null },
    );

    const traced = createWaveTracingDb(db);
    const state = await responsibilityDashboardService(traced.db).state(company.id, OWNER);
    const interactionQueries = traced.traces.filter((t) =>
      t.sql.toLowerCase().includes("issue_thread_interactions"),
    );

    expect(interactionQueries).toHaveLength(1);
    expect(traced.traces).toHaveLength(5);
    expect(Math.max(...traced.traces.map((t) => t.wave))).toBe(2);

    const directInteraction = await interactions.getById(createdProposal.id);
    expect(state.state).toBe("proposal_waiting");
    expect(state.proposal).toEqual(directInteraction);
  });

  it("overlaps agent and company lookups in the same wave during startConversation", async () => {
    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    const { company, agent } = await seedCompanyWithAgent();
    const traced = createWaveTracingDb(db);

    const started = await responsibilityDashboardService(traced.db).startConversation(
      company.id,
      OWNER,
      { mode: "edit", agentId: agent.id },
      boardActor(OWNER),
    );

    expect(started.created).toBe(true);
    const agentLookup = traced.traces.find(
      (t) => t.sql.includes('from "agents"') && t.sql.includes('"status"'),
    );
    const companyPrefixLookup = traced.traces.find(
      (t) => t.sql.includes('from "companies"') && t.sql.includes('"issue_prefix"'),
    );

    expect(agentLookup).toBeDefined();
    expect(companyPrefixLookup).toBeDefined();
    expect(companyPrefixLookup!.wave).toBe(agentLookup!.wave);
  });

  it("handles settled, declined, and absent conversations without extra interaction fetches", async () => {
    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    const { company, agent } = await seedCompanyWithAgent();
    const svc = responsibilityDashboardService(db);

    const initial = await svc.state(company.id, OWNER);
    expect(initial.state).toBe("none");
    expect(initial.proposal).toBeNull();

    const started = await svc.startConversation(
      company.id,
      OWNER,
      { mode: "create", agentId: agent.id },
      boardActor(OWNER),
    );

    const { interaction: first } = await svc.propose(
      started.issue,
      {
        message: "Draft 1",
        changes: [{ op: "add_area", ref: "ops", name: "Operations" }],
      },
      { agentId: agent.id, runId: null },
    );
    await svc.decline(started.issue, first.id, { userId: OWNER });

    const afterDecline = await svc.state(company.id, OWNER);
    expect(afterDecline.state).toBe("discussing");
    expect(afterDecline.proposal).toBeNull();

    const { interaction: second } = await svc.propose(
      started.issue,
      {
        message: "Draft 2",
        changes: [{ op: "add_area", ref: "ops", name: "Operations" }],
      },
      { agentId: agent.id, runId: null },
    );
    await svc.accept(started.issue, second.id, { userId: OWNER });

    const afterAccept = await svc.state(company.id, OWNER);
    expect(afterAccept.state).toBe("settled");
    expect(afterAccept.proposal).toBeNull();
  });

  it("keeps mutating methods gated by assertEnabled before any write when feature is disabled", async () => {
    const { company, agent } = await seedCompanyWithAgent();
    const svc = responsibilityDashboardService(db);
    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    const started = await svc.startConversation(
      company.id,
      OWNER,
      { mode: "create", agentId: agent.id },
      boardActor(OWNER),
    );

    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: false });
    try {
      await expect(
        svc.startConversation(
          company.id,
          "other-owner",
          { mode: "create", agentId: agent.id },
          boardActor("other-owner"),
        ),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        svc.propose(
          started.issue,
          { changes: [{ op: "add_area", ref: "x", name: "X" }] },
          { agentId: agent.id, runId: null },
        ),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        svc.accept(started.issue, randomUUID(), { userId: OWNER }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        svc.decline(started.issue, randomUUID(), { userId: OWNER }),
      ).rejects.toMatchObject({ status: 404 });

      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.issueId, started.issue.id));
      expect(rows.filter((r) => r.kind === "propose_dashboard_changes")).toHaveLength(0);
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    }
  });
});

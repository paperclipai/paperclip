import { randomUUID } from "node:crypto";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createHeartbeatAgentStatus } from "./agent-status.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

const PAST_RECONCILIATION_GRACE_MS = 6 * 60_000;
const modelListingProcessId = () => `pi-models-${Date.now()}-${Math.random().toString(16).slice(2)}`;

describeEmbeddedPostgres("stranded agent status repair", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-stranded-agent-status-");
    db = createDb(database.connectionString);
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "SAS", requireBoardApprovalForNewAgents: false });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function strandedAgent() {
    const agentId = randomUUID();
    const runId = randomUUID();
    const settledAt = new Date(Date.now() - PAST_RECONCILIATION_GRACE_MS);
    await db.insert(agents).values({ id: agentId, companyId, name: `Worker ${agentId.slice(0, 8)}`, role: "engineer",
      status: "running", adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {}, updatedAt: settledAt });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "succeeded", invocationSource: "manual",
      startedAt: settledAt, finishedAt: settledAt });
    return { agentId, runId };
  }

  const statusOf = async (agentId: string) =>
    (await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId)))[0]?.status;

  it("repairs a stranded agent when nothing is live in this process", async () => {
    const { agentId } = await strandedAgent();

    await createHeartbeatAgentStatus(db).reconcileStrandedAgentStatuses(() => new Set(), { companyId, agentId });

    expect(await statusOf(agentId)).toBe("idle");
  });

  it("repairs a stranded agent while a helper process with a non-uuid id is live", async () => {
    const { agentId } = await strandedAgent();
    const liveIds = new Set([modelListingProcessId()]);

    await createHeartbeatAgentStatus(db).reconcileStrandedAgentStatuses(() => liveIds, { companyId, agentId });

    expect(await statusOf(agentId)).toBe("idle");
  });

  it("keeps an agent whose run is live in this process next to a non-uuid helper id", async () => {
    const { agentId, runId } = await strandedAgent();
    const liveIds = new Set([modelListingProcessId(), runId]);

    await createHeartbeatAgentStatus(db).reconcileStrandedAgentStatuses(() => liveIds, { companyId, agentId });

    expect(await statusOf(agentId)).toBe("running");
  });
});

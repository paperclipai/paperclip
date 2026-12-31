import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { agentService } from "../services/agents.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("provider limit waits after a harness change", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-provider-limit-harness-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });

  async function heldRetry(adapterType: string, adapterConfig: Record<string, unknown> = {}) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Harness change", issuePrefix: `HC${companyId.slice(0, 6)}` });
    const [agent] = await db.insert(agents).values({
      companyId, name: "Held agent", adapterType, adapterConfig, runtimeConfig: {},
    }).returning();
    const [held] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "cancelled", errorCode: "provider_limit_wait",
      resultJson: { providerLimitWait: {} },
    }).returning();
    const resetAt = new Date(Date.now() + 3_600_000);
    const [retry] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "scheduled_retry", retryOfRunId: held.id,
      scheduledRetryAt: resetAt, scheduledRetryReason: "provider_limit_wait", contextSnapshot: {},
    }).returning();
    return { agent, retry, resetAt };
  }

  it("rechecks a parked run when the agent changes harness on the host sign-in", async () => {
    const { agent, retry, resetAt } = await heldRetry("codex_local");
    await agentService(db).update(agent.id, { adapterType: "claude_local" });
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(after.scheduledRetryAt!.getTime()).toBeLessThan(resetAt.getTime());
    expect(after.scheduledRetryAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("rechecks when a runner agent changes provider harness", async () => {
    const { agent, retry, resetAt } = await heldRetry("paperclip_runner", { provider: "codex", model: "gpt-5.6-sol" });
    await agentService(db).update(agent.id, { adapterConfig: { provider: "claude", model: "claude-sonnet-4-5" } });
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(after.scheduledRetryAt!.getTime()).toBeLessThan(resetAt.getTime());
  });

  it("keeps the wait when only the model changes on the same harness", async () => {
    const { agent, retry, resetAt } = await heldRetry("paperclip_runner", { provider: "codex", model: "gpt-5.6-sol" });
    await agentService(db).update(agent.id, { adapterConfig: { provider: "codex", model: "gpt-5.6-luna" } });
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(after.scheduledRetryAt!.getTime()).toBe(resetAt.getTime());
  });
});

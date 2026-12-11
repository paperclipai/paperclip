import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentProviderLimits, deriveAgentProviderLimit } from "../services/agent-provider-limit.js";

const now = new Date("2026-12-06T12:00:00Z");
const wait = (patch: Partial<Parameters<typeof deriveAgentProviderLimit>[0][number]> = {}) => ({
  agentId: "agent-1",
  heldAt: new Date("2026-12-06T11:00:00Z"),
  resetAt: "2026-12-06T15:12:00.000Z",
  resetReported: "true",
  category: "quota_exhausted",
  quotaScope: null,
  ...patch,
});

describe("deriveAgentProviderLimit", () => {
  it("reports the reset of the held provider limit wait", () => {
    expect(deriveAgentProviderLimit([wait()], now)).toEqual({
      resetAt: "2026-12-06T15:12:00.000Z",
      reported: true,
      category: "quota_exhausted",
      since: "2026-12-06T11:00:00.000Z",
    });
  });

  it("keeps the latest reset and marks a default wait as not reported", () => {
    const limit = deriveAgentProviderLimit([
      wait(),
      wait({ resetAt: "2026-12-06T16:00:00.000Z", resetReported: "false", category: "rate_limit" }),
    ], now);
    expect(limit).toMatchObject({ resetAt: "2026-12-06T16:00:00.000Z", reported: false, category: "rate_limit" });
  });

  it("ignores waits on a separate quota scope, past resets, and bad dates", () => {
    expect(deriveAgentProviderLimit([wait({ quotaScope: "antigravity_cli" })], now)).toBeNull();
    expect(deriveAgentProviderLimit([wait({ resetAt: "2026-12-06T11:59:00.000Z" })], now)).toBeNull();
    expect(deriveAgentProviderLimit([wait({ resetAt: "not a date" })], now)).toBeNull();
    expect(deriveAgentProviderLimit([], now)).toBeNull();
  });
});

const externalDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("agentProviderLimits", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (externalDatabaseUrl) {
      await applyPendingMigrations(externalDatabaseUrl);
      db = createDb(externalDatabaseUrl);
    } else {
      database = await startEmbeddedPostgresTestDatabase("paperclip-agent-provider-limit-");
      db = createDb(database.connectionString);
    }
  }, 120_000);
  afterAll(async () => {
    if (externalDatabaseUrl) await closeRegisteredClients(externalDatabaseUrl);
    await database?.cleanup();
  }, 60_000);

  it("reads the held waits of every agent of a company in one pass", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Limit tests", issuePrefix: companyId.slice(0, 8).toUpperCase() });
    const [held, released, swarm, idle] = await db.insert(agents).values(["Held", "Released", "Swarm", "Idle"].map((name) => ({
      companyId, name, role: "qa", adapterType: "process", adapterConfig: {}, runtimeConfig: {},
    }))).returning();
    const clock = Date.now();
    const resetAt = new Date(clock + 192 * 60_000);
    async function heldWait(agentId: string, input: { retryAt: Date; quotaScope?: string }) {
      const waitRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: waitRunId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
        status: "cancelled", errorCode: "provider_limit_wait",
        startedAt: new Date(clock - 60_000), finishedAt: new Date(clock - 60_000),
        resultJson: {
          providerLimitWait: {
            resetAt: resetAt.toISOString(), resetReported: true, category: "quota_exhausted", sourceRunId: null,
            ...(input.quotaScope ? { quotaScope: input.quotaScope } : {}),
          },
        },
      } as never);
      await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
        status: "scheduled_retry", retryOfRunId: waitRunId, scheduledRetryAttempt: 1,
        scheduledRetryAt: input.retryAt, scheduledRetryReason: "ai_connection_pool_wait",
      } as never);
    }
    await heldWait(held!.id, { retryAt: new Date(resetAt.getTime() + 1000) });
    await heldWait(released!.id, { retryAt: new Date(clock - 1000) });
    await heldWait(swarm!.id, { retryAt: new Date(resetAt.getTime() + 1000), quotaScope: "antigravity_cli" });

    const limits = await agentProviderLimits(db, companyId, [held!, released!, swarm!, idle!], new Date(clock));
    expect(limits.get(held!.id)).toEqual({
      resetAt: resetAt.toISOString(),
      reported: true,
      category: "quota_exhausted",
      since: new Date(clock - 60_000).toISOString(),
    });
    expect(limits.get(released!.id)).toBeNull();
    expect(limits.get(swarm!.id)).toBeNull();
    expect(limits.get(idle!.id)).toBeNull();
  });

  it("skips agents of another company", async () => {
    const limits = await agentProviderLimits(db, randomUUID(), [{ id: randomUUID(), companyId: randomUUID() }], now);
    expect(limits.size).toBe(0);
  });
});

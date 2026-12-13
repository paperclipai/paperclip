import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { AgentRunSlotsFull, assertAgentRunSlotFree, instanceMaxConcurrentRuns } from "../services/heartbeat/run-slot-admission.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("instanceMaxConcurrentRuns", () => {
  it("reads the instance limit only from a whole positive integer", () => {
    expect(instanceMaxConcurrentRuns({})).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "0" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "abc" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "2.5" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "2abc" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "-1" })).toBeNull();
    expect(instanceMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: " 2 " })).toBe(2);
  });
});

describe("run slot admission with an instance limit", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const previous = process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("run-slot-admission-");
    db = createDb(temporary.connectionString);
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
    else process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = previous;
  });

  async function company() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: `Slots ${id.slice(0, 8)}`, issuePrefix: `S${id.slice(0, 4).toUpperCase()}` });
    return id;
  }

  async function agent(companyId: string) {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name: `Agent ${id.slice(0, 8)}`, status: "active" });
    return id;
  }

  async function run(companyId: string, agentId: string, status: string) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId, agentId, invocationSource: "assignment", status });
    return id;
  }

  const claiming = (companyId: string, agentId: string) =>
    ({ id: randomUUID(), companyId, agentId, retryOfRunId: null, contextSnapshot: {} });

  it("counts running runs of every agent and company, and admits again once one ends", async () => {
    const first = await company();
    const second = await company();
    const claimer = await agent(first);
    const sibling = await agent(first);
    const elsewhere = await agent(second);
    const siblingRun = await run(first, sibling, "running");
    await run(second, elsewhere, "running");
    await run(second, elsewhere, "succeeded");
    await run(first, claimer, "queued");

    delete process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
    await expect(assertAgentRunSlotFree(db, claiming(first, claimer))).resolves.toBeUndefined();

    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "3";
    await expect(assertAgentRunSlotFree(db, claiming(first, claimer))).resolves.toBeUndefined();

    process.env.PAPERCLIP_MAX_CONCURRENT_RUNS = "2";
    await expect(assertAgentRunSlotFree(db, claiming(first, claimer)))
      .rejects.toMatchObject({ name: "AgentRunSlotsFull", running: 2, limit: 2 });

    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, siblingRun));
    await expect(assertAgentRunSlotFree(db, claiming(first, claimer))).resolves.toBeUndefined();
  });

  it("keeps the per-agent limit without an instance limit", async () => {
    const companyId = await company();
    const agentId = await agent(companyId);
    await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } }).where(eq(agents.id, agentId));
    await run(companyId, agentId, "running");
    delete process.env.PAPERCLIP_MAX_CONCURRENT_RUNS;
    await expect(assertAgentRunSlotFree(db, claiming(companyId, agentId))).rejects.toBeInstanceOf(AgentRunSlotsFull);
  });
});

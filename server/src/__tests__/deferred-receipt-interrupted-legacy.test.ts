import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { registerDeferredReceiptWork } from "../services/heartbeat/deferred-receipt-work.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("deferred receipt interrupted legacy runs", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let coordinator: ReturnType<typeof createDeliveryWorkCoordinator> | undefined;
  const errors: unknown[] = [];
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-deferred-interrupt-");
    db = createDb(temp.connectionString);
  }, 120_000);
  afterEach(async () => { await coordinator?.stop(); coordinator = undefined; expect(errors.splice(0)).toEqual([]); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temp?.cleanup(); });

  async function interruptedQueue(marker: (wakeId: string) => string) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Interrupted queue", issuePrefix: `IQ${companyId.slice(0, 6)}` });
    const [agent] = await db.insert(agents).values({ companyId, name: "Legacy agent", adapterType: "process" }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId: agent.id, source: "on_demand",
      status: "deferred_issue_execution", payload: { queuedCommentInterrupt: { actorId: "operator" } } }).returning();
    await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, runtimeMode: "legacy", status: "cancelled",
      finishedAt: new Date(), resultJson: { queuedCommentInterruptQueueId: marker(wake.id) } });
    return { companyId, wakeId: wake.id };
  }
  async function register() {
    coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => { errors.push(error); } });
    const resume = vi.fn(async () => {});
    await registerDeferredReceiptWork(db, coordinator, { resume, settleTaskChat: vi.fn(), createNativeBatch: () => vi.fn(),
      schedulingSuppressed: async () => false }, () => true).ready;
    return resume;
  }

  it("resumes a fresh interrupt queue at once when its cancelled legacy run carries the queue marker", async () => {
    const { companyId, wakeId } = await interruptedQueue(id => id);
    const resume = await register();
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ companyId, requestId: wakeId }));
  });
  it("keeps a fresh interrupt queue delayed when the cancelled legacy run marks another queue", async () => {
    const { wakeId } = await interruptedQueue(() => randomUUID());
    const resume = await register();
    expect(resume).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: wakeId }));
  });
});

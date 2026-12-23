import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "@paperclipai/db";
import { createGrokRoutineDispatcher } from "../services/grok-bot/dispatcher.js";
import { createDeliveryWorkCoordinator, DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { grokRoutineFixture } from "./helpers/grok-routine-fixture.js";

let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_GROK_DISPATCH_SCHEDULING_TEST_DATABASE_URL");
  if (!externalUrl) temporary = await startEmbeddedPostgresTestDatabase("paperclip-grok-dispatch-scheduling-");
  db = createDb(externalUrl ?? temporary!.connectionString);
  vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
  await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableNativeRunner: true, enableGrokBot: true });
}, 120_000);

afterAll(async () => {
  try {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("Grok dispatch scheduling", () => {
  it("sends a committed work wake while shared delivery sweeps are occupied", async () => {
    const f = await grokRoutineFixture(db);
    const { work } = await f.admitWork("offered");
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
      maxConcurrentRuns: DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS, onError });
    const deliver = vi.fn<typeof f.delivery>().mockResolvedValue({ delivery: "accepted", httpStatus: 200 });
    const dispatcher = createGrokRoutineDispatcher(db, () => true, deliver).start(coordinator);
    await dispatcher.ready;
    const background = [DELIVERY_QUEUES.mcpClientMirror, DELIVERY_QUEUES.mcpIngressHandoffs,
      DELIVERY_QUEUES.mcpRevocationIndex, DELIVERY_QUEUES.agentLifecycle].map(queue => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      coordinator.register(queue, { retryMs: 1000, async run() {
        started.resolve();
        await release.promise;
      }, hasPending: async () => false });
      return { started, release };
    });
    try {
      await Promise.all(background.map(({ started }) => started.promise));
      const ordinary = vi.fn().mockResolvedValue(undefined);
      const ordinaryWorker = coordinator.register(DELIVERY_QUEUES.scheduledBoardPosts, {
        retryMs: 1000, run: ordinary, hasPending: async () => false,
      });
      const wake = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id,
        bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
      expect(wake).toMatchObject({ status: "prepared", sentAt: null });
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.anything(), wake.payload), { timeout: 1500 });
      expect(ordinary).not.toHaveBeenCalled();
      background[0]!.release.resolve();
      await ordinaryWorker.ready;
      expect(ordinary).toHaveBeenCalledOnce();
      await vi.waitFor(async () => {
        const state = await f.service.state(f.company.id, f.agent.id, f.pairing.bindingId);
        expect(state).toMatchObject({ lastExchange: { id: wake.id, status: "accepted" } });
      }, { timeout: 1500 });
      expect(deliver.mock.calls.filter(([, payload]) => payload.correlationId === wake.id)).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      for (const { release } of background) release.resolve();
      await coordinator.stop();
    }
  });

  it.each(["standby", "drain"])("holds Grok work during %s and resumes its prepared wake", async (phase) => {
    const f = await grokRoutineFixture(db);
    const { work } = await f.admitWork("offered");
    const wake = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id,
      bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    const onError = vi.fn();
    let open = false;
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => open,
      canReconcile: () => phase === "drain", maxConcurrentRuns: DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS, onError });
    const deliver = vi.fn<typeof f.delivery>().mockResolvedValue({ delivery: "accepted", httpStatus: 200 });
    try {
      const dispatcher = createGrokRoutineDispatcher(db, () => open, deliver).start(coordinator);
      await dispatcher.ready;
      const state = await f.service.state(f.company.id, f.agent.id, f.pairing.bindingId);
      expect(state).toMatchObject({ lastExchange: { id: wake.id, status: "prepared", sentAt: null } });
      expect(deliver).not.toHaveBeenCalled();
      open = true;
      dispatcher.wake();
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.anything(), wake.payload), { timeout: 1500 });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
  });
});

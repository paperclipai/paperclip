import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { createServer, request as httpRequest } from "node:http";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { installDatabaseWorkSignals } from "../../../packages/db/src/work-signals.js";
import { cloudRuntimeIdentityMiddleware } from "../middleware/cloud-runtime-identity.js";
import { cloudWarmStandbyMiddleware, cloudWarmStandbyServerOptions } from "../middleware/cloud-warm-standby.js";
import { healthRoutes } from "../routes/health.js";
import * as cloudRuntimeIdentity from "../services/cloud-runtime-identity.js";
import { isCloudBootstrapBackgroundHeld } from "../services/cloud-warm-standby.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { registerFastResponseWork } from "../services/fast-responses.js";
import { emailChannelService } from "../services/email-channels.js";
import { createPluginJobScheduler } from "../services/plugin-job-scheduler.js";
import { createPublicMcpEvents } from "../services/public-mcp/events.js";
import type { PublicMcpOAuth } from "../services/public-mcp/oauth.js";

const healthOptions = {
  deploymentMode: "authenticated" as const,
  deploymentExposure: "public" as const,
  authReady: true,
  companyDeletionEnabled: false,
  runtimeEnv: { PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "test-token" },
};
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("unclaimed Cloud background work", () => {
  it("keeps probes and tenant requests out of SQL and auth until claim", async () => {
    let standby = true;
    const execute = vi.fn().mockResolvedValue([]);
    const db = { execute } as unknown as Db;
    const health = healthRoutes(db, { ...healthOptions, isWarmStandby: () => standby });
    const app = express();
    const auth = vi.fn((_req, _res, next) => next());
    const ui = express.Router();
    ui.get("/", (_req, res) => res.type("html").send("ready"));
    ui.get("/assets/app.js", (_req, res) => res.type("js").send("ready"));
    app.use(cloudWarmStandbyMiddleware(() => standby, health, ui));
    app.use(auth);
    app.use("/api/health", health);
    app.get("/api/companies", (_req, res) => res.json([]));
    for (let i = 0; i < 3; i++) {
      const probe = await request(app).get("/api/health").set("authorization", "Bearer ignored-in-standby");
      expect(probe.status).toBe(200);
      expect(probe.body.warmStandby).toBe(true);
      expect(probe.body.serverInfo).toBeUndefined();
    }
    expect((await request(app).head("/api/health")).status).toBe(200);
    expect((await request(app).get("/api/companies")).status).toBe(503);
    expect((await request(app).post("/api/health/dev-server/restart")).status).toBe(503);
    for (const path of ["/", "/assets/app.js"]) {
      const page = await request(app).get(path)
        .set("authorization", "Bearer test-bearer")
        .set("x-paperclip-cloud-tenant-token", "test-tenant")
        .set("cookie", "paperclip.session_token=test-session");
      expect(page.status).toBe(200);
    }
    expect((await request(app).post("/mcp/gateways/gw_test")).status).toBe(503);
    expect((await request(app).get("/unknown-dynamic-handler")).status).toBe(503);
    expect(auth).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    standby = false;
    expect((await request(app).get("/api/companies")).status).toBe(200);
    const claimed = await request(app).get("/api/health");
    expect(claimed.status).toBe(200);
    expect(claimed.body.warmStandby).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
    execute.mockRejectedValueOnce(new Error("offline"));
    expect((await request(app).get("/api/health")).status).toBe(503);
  });

  it("rejects every WebSocket upgrade before auth and admits upgrades after claim", async () => {
    let standby = true;
    const app = express();
    const health = healthRoutes({} as Db, { ...healthOptions, isWarmStandby: () => standby });
    const authenticate = vi.fn();
    app.use(cloudWarmStandbyMiddleware(() => standby, health));
    const server = createServer(cloudWarmStandbyServerOptions(() => standby), app);
    server.on("upgrade", (_req, socket) => {
      authenticate();
      socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const upgrade = (path: string) => new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: "127.0.0.1", port: address.port, path,
        headers: { connection: "Upgrade", upgrade: "websocket", authorization: "Bearer test-bearer" },
      });
      req.on("response", (res) => { res.resume(); resolve(res.statusCode!); });
      req.on("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode!); });
      req.on("error", reject);
      req.end();
    });
    try {
      for (const path of ["/api/companies/company/events/ws", "/api/health", "/prp", "/"]) {
        expect(await upgrade(path)).toBe(503);
      }
      expect(authenticate).not.toHaveBeenCalled();
      standby = false;
      expect(await upgrade("/api/companies/company/events/ws")).toBe(101);
      expect(authenticate).toHaveBeenCalledOnce();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("MCP event work does not read the persisted setting until claim", async () => {
    vi.useFakeTimers();
    let standby = true;
    const isEnabled = vi.fn().mockResolvedValue(false);
    const db = installDatabaseWorkSignals({ execute: vi.fn(), transaction: vi.fn() }) as unknown as Db;
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => !standby, onError: vi.fn() });
    const events = createPublicMcpEvents(db, { isEnabled } as unknown as PublicMcpOAuth, vi.fn(), {
      isBackgroundWorkEnabled: () => !standby,
    });
    try {
      await events.start(coordinator).ready;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await events.tick();
      expect(isEnabled).not.toHaveBeenCalled();
      standby = false;
      await vi.advanceTimersByTimeAsync(2000);
      expect(isEnabled).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(isEnabled).toHaveBeenCalledOnce();
    } finally {
      await events.stop();
      await coordinator.stop();
    }
  });

  it("email and plugin timers leave SQL idle, then resume without restarting", async () => {
    vi.useFakeTimers();
    let enabled = false;
    const select = vi.fn(() => { throw new Error("SQL probe"); });
    const db = installDatabaseWorkSignals({ select, execute: vi.fn(), transaction: vi.fn() }) as unknown as Db;
    const email = emailChannelService(db, { heartbeat: { wakeup: vi.fn() }, isBackgroundWorkEnabled: () => enabled });
    const scheduler = createPluginJobScheduler({
      db,
      jobStore: {} as never,
      workerManager: {} as never,
      tickIntervalMs: 1000,
      isBackgroundWorkEnabled: () => enabled,
    });
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => enabled, onError: () => {} });
    try {
      email.start();
      await scheduler.start(coordinator);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(select).not.toHaveBeenCalled();
      enabled = true;
      await vi.advanceTimersByTimeAsync(1000);
      expect(select.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      await scheduler.stop();
      await coordinator.stop();
      await email.shutdown();
    }
  });

  it("holds background delivery work until the signed claim /api/health response finishes, and releases on 401", async () => {
    let httpStandby = true;
    const isBackgroundStandby = () => httpStandby || isCloudBootstrapBackgroundHeld();
    const applySpy = vi.spyOn(cloudRuntimeIdentity, "applyCloudRuntimeIdentityAssertion");
    applySpy.mockImplementationOnce(async () => {
      // Simulate identity commit flipping HTTP standby to false mid-request.
      httpStandby = false;
      return {
        stackId: "stack-test",
        claimId: "claim-test",
        previousOrigin: "https://pool-test.example",
        canonicalOrigin: "https://acme.example",
        stackSlug: "acme",
        appliedAt: new Date(),
      };
    });

    const db = installDatabaseWorkSignals({ execute: vi.fn().mockResolvedValue([]), transaction: vi.fn() }) as unknown as Db;
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => !isBackgroundStandby(),
      canReconcile: () => !isBackgroundStandby(),
      onError: vi.fn(),
    });
    const bgRuns = vi.fn().mockResolvedValue(undefined);
    const worker = coordinator.register(DELIVERY_QUEUES.agentLifecycle, {
      retryMs: 10,
      run: bgRuns,
      hasPending: async () => false,
    });

    let releaseAuth!: () => void;
    const authEntered = new Promise<void>((resolve) => {
      // Resolved when downstream middleware starts after identity commit.
      releaseAuth = resolve;
    });
    let allowHealthFinish!: () => void;
    const holdHealth = new Promise<void>((resolve) => {
      allowHealthFinish = resolve;
    });
    const health = healthRoutes(db, { ...healthOptions, isWarmStandby: () => httpStandby });
    const app = express();
    app.use(cloudRuntimeIdentityMiddleware(db));
    app.use(cloudWarmStandbyMiddleware(() => httpStandby, health));
    app.use(async (_req, _res, next) => {
      releaseAuth();
      await holdHealth;
      next();
    });
    app.use("/api/health", health);

    try {
      await worker.ready;
      expect(bgRuns).not.toHaveBeenCalled();

      // Supertest Test objects are lazy thenables; attach `.then()` to send
      // the request before awaiting downstream middleware entry.
      const claimReq = request(app)
        .get("/api/health")
        .set(cloudRuntimeIdentity.CLOUD_RUNTIME_IDENTITY_HEADER, "signed-claim-jws")
        .then((res) => res);

      await authEntered;
      // HTTP standby is already false so /api/health will run its live DB probe,
      // while background work stays held for the rest of this claim request.
      expect(httpStandby).toBe(false);
      expect(isCloudBootstrapBackgroundHeld()).toBe(true);

      // Give the 10ms delivery worker timer multiple chances to fire while held.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(bgRuns).not.toHaveBeenCalled();

      allowHealthFinish();
      const response = await claimReq;
      expect(response.status).toBe(200);
      expect(response.body.warmStandby).toBeUndefined();
      expect(isCloudBootstrapBackgroundHeld()).toBe(false);

      // Once the claim response finishes, background work resumes cleanly.
      const deadline = Date.now() + 500;
      while (bgRuns.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(bgRuns).toHaveBeenCalledOnce();

      // A rejected assertion (401) must also release the hold immediately.
      applySpy.mockRejectedValueOnce(new Error("bad signature"));
      const rejected = await request(app)
        .get("/api/health")
        .set(cloudRuntimeIdentity.CLOUD_RUNTIME_IDENTITY_HEADER, "bad-jws");
      expect(rejected.status).toBe(401);
      expect(isCloudBootstrapBackgroundHeld()).toBe(false);
    } finally {
      await coordinator.stop();
    }
  });

  it("bounds concurrent delivery sweeps across queues on burst wakeup and unblocks stopped queued workers", async () => {
    const db = installDatabaseWorkSignals({ execute: vi.fn(), transaction: vi.fn() }) as unknown as Db;
    let allowed = false;
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => allowed,
      canReconcile: () => allowed,
      maxConcurrentRuns: 2,
      onError: vi.fn(),
    });
    const queues = [
      DELIVERY_QUEUES.agentLifecycle,
      DELIVERY_QUEUES.mcpClientMirror,
      DELIVERY_QUEUES.mcpRevocationIndex,
      DELIVERY_QUEUES.mcpIngressHandoffs,
      DELIVERY_QUEUES.claimLeaseExpiry,
      DELIVERY_QUEUES.scheduledBoardPosts,
    ] as const;

    let active = 0;
    let peak = 0;
    const startedOrder: string[] = [];
    const resolvers = new Map<string, () => void>();
    const workers = queues.map((queue) => coordinator.register(queue, {
      retryMs: 20,
      run: () => new Promise<void>((resolve) => {
        active += 1;
        peak = Math.max(peak, active);
        startedOrder.push(queue);
        resolvers.set(queue, () => {
          active -= 1;
          resolve();
        });
      }),
      hasPending: async () => false,
    }));

    try {
      await Promise.all(workers.map((worker) => worker.ready));
      expect(startedOrder).toEqual([]);

      // Simulate standby exit releasing all 6 queues simultaneously.
      allowed = true;
      for (const worker of workers) worker.wake();

      const waitForStarts = async (expected: number) => {
        const deadline = Date.now() + 500;
        while (startedOrder.length < expected && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };

      await waitForStarts(2);
      // Give extra ticks to prove queued workers do not exceed maxConcurrentRuns.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(peak).toBe(2);
      expect(active).toBe(2);
      expect(startedOrder).toEqual([queues[0], queues[1]]);

      // A time-sensitive lease renewal marked bypassConcurrencyLimit runs
      // immediately even while all shared sweep slots are occupied.
      const leaseRun = vi.fn().mockResolvedValue(undefined);
      const leaseWorker = coordinator.register(DELIVERY_QUEUES.runStartHandover, {
        retryMs: 20,
        bypassConcurrencyLimit: true,
        run: leaseRun,
        hasPending: async () => false,
      });
      await leaseWorker.ready;
      expect(leaseRun).toHaveBeenCalledOnce();
      expect(active).toBe(2);

      // Stopping a queued worker removes it cleanly without running it.
      await workers[5]!.stop();

      // Finish the first two -> next two start in FIFO order.
      resolvers.get(queues[0])!();
      resolvers.get(queues[1])!();
      await waitForStarts(4);
      expect(peak).toBe(2);
      expect(startedOrder).toEqual([queues[0], queues[1], queues[2], queues[3]]);

      // Finish the remaining runs; stopped queue[5] never runs.
      resolvers.get(queues[2])!();
      resolvers.get(queues[3])!();
      await waitForStarts(5);
      expect(startedOrder).toEqual([queues[0], queues[1], queues[2], queues[3], queues[4]]);
      resolvers.get(queues[4])!();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(active).toBe(0);
      expect(peak).toBe(2);
    } finally {
      for (const resolve of resolvers.values()) resolve();
      await coordinator.stop();
    }
  });

  it("clamps fractional maxConcurrentRuns to at least one so workers never stall", async () => {
    const db = installDatabaseWorkSignals({ execute: vi.fn(), transaction: vi.fn() }) as unknown as Db;
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      maxConcurrentRuns: 0.5,
      onError: vi.fn(),
    });
    const ran = vi.fn().mockResolvedValue(undefined);
    try {
      const worker = coordinator.register(DELIVERY_QUEUES.agentLifecycle, {
        retryMs: 20,
        run: ran,
        hasPending: async () => false,
      });
      await worker.ready;
      expect(ran).toHaveBeenCalledOnce();
    } finally {
      await coordinator.stop();
    }
  });

  it("runs fastResponse worker without waiting for shared delivery concurrency slots", async () => {
    const db = installDatabaseWorkSignals({ execute: vi.fn(), transaction: vi.fn() }) as unknown as Db;
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      maxConcurrentRuns: 2,
      onError: vi.fn(),
    });
    const resolvers: Array<() => void> = [];
    let activeShared = 0;
    try {
      for (const queue of [DELIVERY_QUEUES.chatCompletion, DELIVERY_QUEUES.connection]) {
        coordinator.register(queue, {
          retryMs: 20,
          run: () =>
            new Promise<void>((resolve) => {
              activeShared += 1;
              resolvers.push(() => {
                activeShared -= 1;
                resolve();
              });
            }),
          hasPending: async () => false,
        });
      }

      const deadline = Date.now() + 2_000;
      while (activeShared < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(activeShared).toBe(2);

      const sweepPending = vi.fn().mockResolvedValue(undefined);
      const fastWorker = registerFastResponseWork(coordinator, {
        sweepPending,
        hasPending: async () => false,
      });

      const outcome = await Promise.race([
        fastWorker.ready.then(() => "ran" as const),
        new Promise<"starved">((resolve) => setTimeout(() => resolve("starved"), 150)),
      ]);
      expect(outcome).toBe("ran");
      expect(sweepPending).toHaveBeenCalledOnce();
      expect(activeShared).toBe(2);
    } finally {
      for (const resolve of resolvers) resolve();
      await coordinator.stop();
    }
  });
});

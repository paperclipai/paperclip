import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { registerCloudPluginNotifications } from "../services/cloud-plugin-notifications.js";
import { registerPluginAvailabilityDelivery } from "../services/plugin-availability-delivery.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import type { PluginWorkerHandle, PluginWorkerManager } from "../services/plugin-worker-manager.js";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { issues, authUsers, companies, createDb, pluginConfig, plugins, startEmbeddedPostgresTestDatabase, pluginAvailabilityNotifications } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { availablePluginNames, deliverAvailablePluginNotifications, type PluginNotice } from "../services/plugin-availability-notifications.js";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

it("delivers an opted-in request once when its plugin enters the catalog", async () => {
  const database = await startEmbeddedPostgresTestDatabase("plugin-notice-", { localOnly: true });
  const db = createDb(database.connectionString);
  try {
    const [company] = await db.insert(companies).values({ name: "Plugin QA" }).returning();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true };
      next();
    });
    app.use("/api", issueRoutes(db, createStorageService(createLocalDiskStorageProvider(tmpdir()))));
    app.use(errorHandler);
    const email = process.env.PLUGIN_REQUEST_TEST_EMAIL ?? "requester@example.test";
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", undefined);
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", undefined);
    vi.stubEnv("PAPERCLIP_NOTIFICATION_VERIFIED_USER_ID", undefined);
    vi.stubEnv("PAPERCLIP_NOTIFICATION_VERIFIED_EMAIL", undefined);
    await db.insert(authUsers).values({
      id: "local-board", name: "QA", email: "unverified@example.test", emailVerified: false,
      createdAt: new Date(), updatedAt: new Date(),
    });
    const pluginName = "Available Tomorrow QA";
    const body = { title: `Request plugin/tool: ${pluginName}`, status: "backlog", description: "Website: https://example.test", allowDuplicate: true };
    const path = `/api/companies/${company.id}/issues`;
    const optOut = await request(app).post(path).send(body).expect(201);
    expect(optOut.body).not.toHaveProperty("pluginAvailabilitySubscription");

    const optedIn = { ...body, idempotencyKey: crypto.randomUUID(), pluginAvailabilityNotification: { pluginName } };
    const noEmail = await request(app).post(path).send(optedIn).expect(201);
    expect(noEmail.body).toMatchObject({ description: body.description, pluginAvailabilitySubscription: "unavailable" });
    expect(await db.select().from(pluginAvailabilityNotifications)).toEqual([]);

    vi.stubEnv("PAPERCLIP_NOTIFICATION_VERIFIED_USER_ID", "local-board");
    vi.stubEnv("PAPERCLIP_NOTIFICATION_VERIFIED_EMAIL", email);
    const unavailableReplay = await request(app).post(path).send(optedIn).expect(200);
    expect(unavailableReplay.body).toMatchObject({ id: noEmail.body.id, pluginAvailabilitySubscription: "unavailable" });
    expect(await db.select().from(pluginAvailabilityNotifications)).toEqual([]);

    const subscription = { ...optedIn, idempotencyKey: crypto.randomUUID() };
    await request(app).post(path).send({
      ...subscription, pluginAvailabilityNotification: { pluginName, email: "another@example.test" },
    }).expect(400);
    const saved = await request(app).post(path).send(subscription).expect(201);
    expect(saved.body).toMatchObject({ description: body.description, pluginAvailabilitySubscription: "subscribed" });
    expect(JSON.stringify(saved.body)).not.toContain(email);
    await request(app).post(path).send({ ...subscription, idempotencyKey: crypto.randomUUID() }).expect(201);
    const replay = await request(app).post(path).send(subscription).expect(200);
    expect(replay.body).toMatchObject({ id: saved.body.id, pluginAvailabilitySubscription: "subscribed" });
    const inbox: PluginNotice[] = [];
    const check = () => deliverAvailablePluginNotifications(db, company.id, async notice => {
      const adapter = process.env.PLUGIN_REQUEST_TEST_CONSOLE_ADAPTER;
      if (adapter) {
        const message = execFileSync(adapter, { input: JSON.stringify(notice), encoding: "utf8", env: { PATH: process.env.PATH, CLOUD_HARNESS_CUSTOMER_EMAIL_MODE: "console" } });
        expect(message).toContain(`to=${email}`);
        expect(message).toContain(`${pluginName} is now available`);
      }
      inbox.push(notice);
    });
    await check();
    expect(inbox).toHaveLength(0);
    const visible = await availablePluginNames(db);
    expect(visible.has("mem0")).toBe(false);
    expect(visible.has("slackbot")).toBe(false);
    const pluginKey = "qa-available-tomorrow";
    const [plugin] = await db.insert(plugins).values({
      pluginKey, packageName: pluginKey, version: "1.0.0",
      manifestJson: {
        id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: pluginName,
        description: "Local notification fixture", author: "QA", categories: [],
        capabilities: ["agent.tools.register"], entrypoints: { worker: "worker.js" },
        tools: [{ name: "read", displayName: "Read", description: "Read a fixture", parametersSchema: { type: "object" } }],
      },
    }).returning();
    await db.update(plugins).set({ status: "ready" }).where(eq(plugins.id, plugin.id));
    const acceptedKeys: string[] = [];
    await expect(deliverAvailablePluginNotifications(db, company.id, async notice => {
      acceptedKeys.push(notice.issueId);
      throw new Error("Provider accepted the email but its acknowledgement was lost");
    })).rejects.toThrow();
    expect(acceptedKeys).toEqual([saved.body.id, saved.body.id]);
    await db.delete(issues).where(eq(issues.id, saved.body.id));
    await Promise.all([check(), check()]);
    await check();
    expect(inbox).toEqual([{ issueId: saved.body.id, email, pluginName }]);
    const rows = await db.select().from(pluginAvailabilityNotifications);
    expect(rows).toHaveLength(1);
    expect(rows[0].sentAt).toBeInstanceOf(Date);
  } finally {
    vi.unstubAllEnvs();
    await db.$client.end();
    await database.cleanup();
  }
}, 120_000);


it("discovers pending opt-ins in two companies on Cloud scheduler startup", async () => {
  const database = await startEmbeddedPostgresTestDatabase("plugin-notice-cloud-", { localOnly: true });
  const db = createDb(database.connectionString);
  const errors: unknown[] = [];
  const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
  try {
    const tenants = await db.insert(companies).values([
      { name: "First QA", issuePrefix: "FQA" }, { name: "Second QA", issuePrefix: "SQA" },
    ]).returning();
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      req.actor = { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true };
      next();
    });
    app.use("/api", issueRoutes(db, createStorageService(createLocalDiskStorageProvider(tmpdir()))));
    const email = "requester@example.test";
    await db.insert(authUsers).values({ id: "local-board", name: "QA", email, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    const ids: string[] = [];
    for (const company of tenants) {
      const url = `/api/companies/${company.id}/issues`;
      const body = { title: "Request plugin/tool: Slack", status: "backlog", allowDuplicate: true };
      await request(app).post(url).send(body).expect(201);
      const saved = await request(app).post(url).send({
        ...body, pluginAvailabilityNotification: { pluginName: "Slack" },
      }).expect(201);
      expect(saved.body.pluginAvailabilitySubscription).toBe("subscribed");
      expect(JSON.stringify(saved.body)).not.toContain(email);
      ids.push(saved.body.id);
    }
    const received: string[] = [];
    const worker = registerCloudPluginNotifications(db, coordinator, () => true, {
      PAPERCLIP_AUTH_SECRET: "fixture-secret", PAPERCLIP_PRIMARY_HOST: "alpha.paperclip.test",
      PAPERCLIP_CLOUD_API_ORIGIN: "https://harness.example.test", PAPERCLIP_MANAGED_CONFIG: "1",
    }, async (url, init) => {
      expect(String(url)).toBe("https://harness.example.test/v1/tenant/plugin-availability");
      const notice = JSON.parse(String(init?.body));
      expect(notice.email).toBe(email);
      received.push(notice.issueId);
      return new Response(null, { status: 202 });
    });
    expect(worker).toBeDefined();
    await worker!.ready;
    expect(errors).toEqual([]);
    expect(received.sort()).toEqual(ids.sort());
    expect(coordinator.nextWakeAt()).toBeNull();
    await worker!.stop();
    const rows = await db.select().from(pluginAvailabilityNotifications);
    expect(rows.every(row => row.sentAt instanceof Date)).toBe(true);
  } finally {
    await coordinator.stop();
    await db.$client.end();
    await database.cleanup();
  }
}, 120_000);

it("delivers two-notice batches via plugin (including host ctx.config.get) and fallback on a single-connection pool without deadlocking", async () => {
  const database = await startEmbeddedPostgresTestDatabase("plugin-notice-pool1-", { localOnly: true });
  const db = createDb(database.connectionString, { maxConnections: 1 });
  const errors: unknown[] = [];
  const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
  let hostServices: ReturnType<typeof buildHostServices> | undefined;
  try {
    const [pluginCompany, fallbackCompany] = await db.insert(companies).values([
      { name: "Plugin Batch QA", issuePrefix: "PBQ" },
      { name: "Fallback Batch QA", issuePrefix: "FBQ" },
    ]).returning();

    const pluginKey = "qa.pool-one-notifier";
    const [notifierPlugin] = await db.insert(plugins).values({
      pluginKey,
      packageName: pluginKey,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Pool One Notifier",
        description: "Test availability notifier plugin",
        author: "QA",
        categories: [],
        capabilities: ["plugin.availability.notify"],
        entrypoints: { worker: "worker.js" },
      },
    }).returning();

    // Configure notifier plugin ONLY for pluginCompany; fallbackCompany uses fallbackSend.
    await db.insert(pluginConfig).values({
      pluginId: notifierPlugin.id,
      companyId: pluginCompany.id,
      configJson: { deliveryOrigin: "https://notify.example.test" },
    });

    hostServices = buildHostServices(db, notifierPlugin.id, pluginKey, createPluginEventBus());

    const [pIssue1, pIssue2, fIssue1, fIssue2] = await db.insert(issues).values([
      { companyId: pluginCompany.id, title: "Request plugin/tool: Slack (1)" },
      { companyId: pluginCompany.id, title: "Request plugin/tool: Slack (2)" },
      { companyId: fallbackCompany.id, title: "Request plugin/tool: Slack (3)" },
      { companyId: fallbackCompany.id, title: "Request plugin/tool: Slack (4)" },
    ]).returning();

    await db.insert(pluginAvailabilityNotifications).values([
      {
        issueId: pIssue1.id,
        deliveryKey: pIssue1.id,
        companyId: pluginCompany.id,
        pluginName: "Slack",
        email: "plugin-first@example.test",
      },
      {
        issueId: pIssue2.id,
        deliveryKey: pIssue2.id,
        companyId: pluginCompany.id,
        pluginName: "Slack",
        email: "plugin-second@example.test",
      },
      {
        issueId: fIssue1.id,
        deliveryKey: fIssue1.id,
        companyId: fallbackCompany.id,
        pluginName: "Slack",
        email: "fallback-first@example.test",
      },
      {
        issueId: fIssue2.id,
        deliveryKey: fIssue2.id,
        companyId: fallbackCompany.id,
        pluginName: "Slack",
        email: "fallback-second@example.test",
      },
    ]);

    const pluginDelivered: Array<PluginNotice & { companyId: string }> = [];
    const readConfigs: Array<Record<string, unknown>> = [];
    const fallbackDelivered: PluginNotice[] = [];
    const workerManager: PluginWorkerManager = {
      startWorker: vi.fn(),
      stopWorker: vi.fn(),
      getWorker: (id: string) =>
        id === notifierPlugin.id
          ? ({ pluginId: id, supportedMethods: ["notifyPluginAvailability"] } as unknown as PluginWorkerHandle)
          : undefined,
      isRunning: (id: string) => id === notifierPlugin.id,
      setProactiveCompanyScopes: vi.fn(),
      stopAll: vi.fn(),
      diagnostics: vi.fn(() => []),
      call: vi.fn(async (_pluginId: string, method: string, params: unknown) => {
        expect(method).toBe("notifyPluginAvailability");
        const notice = params as PluginNotice & { companyId: string };
        // Exercise a real host ctx.config.get() query against the max=1 main pool
        // while the notice delivery locking transaction is open.
        const config = await hostServices!.config.get({ companyId: notice.companyId });
        readConfigs.push(config);
        pluginDelivered.push(notice);
        return { accepted: true };
      }) as unknown as PluginWorkerManager["call"],
      openLoginPtySession: vi.fn(),
      onConfigApplied: vi.fn(() => () => {}),
      onWorkerReady: vi.fn(() => () => {}),
    };

    const worker = registerPluginAvailabilityDelivery(db, coordinator, () => true, {
      pluginWorkerManager: workerManager,
      fallbackSend: async (notice) => {
        fallbackDelivered.push(notice);
      },
    });
    expect(worker).toBeDefined();

    // Fail fast if a mid-batch recheck or nested host RPC (e.g. ctx.config.get())
    // ever tries to borrow a second connection from the max=1 main pool.
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        worker!.ready,
        new Promise<never>((_, reject) => {
          deadlineTimer = setTimeout(
            () => reject(new Error("Timed out delivering two-notice batches on a max=1 connection pool")),
            10_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(deadlineTimer);
    }

    expect(errors).toEqual([]);
    expect(pluginDelivered.map(n => n.issueId).sort()).toEqual([pIssue1.id, pIssue2.id].sort());
    expect(pluginDelivered.every(n => n.companyId === pluginCompany.id)).toBe(true);
    expect(readConfigs).toEqual([
      { deliveryOrigin: "https://notify.example.test" },
      { deliveryOrigin: "https://notify.example.test" },
    ]);
    expect(fallbackDelivered.map(n => n.issueId).sort()).toEqual([fIssue1.id, fIssue2.id].sort());
    expect(coordinator.nextWakeAt()).toBeNull();
    await worker!.stop();

    const rows = await db.select().from(pluginAvailabilityNotifications);
    expect(rows).toHaveLength(4);
    expect(rows.every(row => row.sentAt instanceof Date)).toBe(true);
  } finally {
    hostServices?.dispose();
    await coordinator.stop();
    await db.$client.end();
    await database.cleanup();
  }
}, 120_000);

import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { companies, createDb, plugins, startEmbeddedPostgresTestDatabase, pluginAvailabilityNotifications } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { deliverAvailablePluginNotifications, type PluginNotice } from "../services/plugin-availability-notifications.js";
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
    const email = process.env.PLUGIN_REQUEST_TEST_EMAIL ?? "requester@example.test";
    const pluginName = "Available Tomorrow QA";
    const body = { title: `Request plugin/tool: ${pluginName}`, status: "backlog", description: "Website: https://example.test", allowDuplicate: true };
    const path = `/api/companies/${company.id}/issues`;
    await request(app).post(path).send(body).expect(201);
    const optedIn = { ...body, idempotencyKey: crypto.randomUUID(), pluginAvailabilityNotification: { pluginName, email } };
    const saved = await request(app).post(path).send(optedIn).expect(201);
    await request(app).post(path).send(optedIn).expect(200);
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
    await Promise.all([check(), check()]);
    await check();
    expect(inbox).toEqual([{ issueId: saved.body.id, email, pluginName }]);
    const rows = await db.select().from(pluginAvailabilityNotifications);
    expect(rows).toHaveLength(1);
    expect(rows[0].sentAt).toBeInstanceOf(Date);
  } finally {
    await db.$client.end();
    await database.cleanup();
  }
}, 120_000);

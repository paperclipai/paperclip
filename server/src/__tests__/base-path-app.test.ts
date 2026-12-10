import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { createDb } from "@paperclipai/db";
import { createApp } from "../app.js";
import { createPluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("createApp under a base path", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let directory: string;

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_BASE_PATH", "/_paperclip");
    database = await startEmbeddedPostgresTestDatabase("base-path-app-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(join(tmpdir(), "base-path-app-"));
    const uiDist = join(directory, "ui-dist");
    await mkdir(join(uiDist, "assets"), { recursive: true });
    await writeFile(join(uiDist, "index.html"), "<!doctype html><html><head></head><body></body></html>");
    await writeFile(join(uiDist, "site.webmanifest"), JSON.stringify({
      start_url: "/",
      scope: "/",
      icons: [{ src: "/android-chrome-192x192.png", sizes: "192x192" }],
    }));
    app = await createApp(db, {
      uiMode: "static", uiDistRoot: uiDist, serverPort: 0, bindHost: "127.0.0.1", allowedHostnames: ["127.0.0.1"],
      deploymentMode: "local_trusted", deploymentExposure: "private", authReady: true, companyDeletionEnabled: false,
      managedPluginAutoInstall: [], pluginWorkerManager: createPluginWorkerManager(), serverMetricsEnabled: false,
      storageService: createStorageService(createLocalDiskStorageProvider(join(directory, "storage"))),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    });
    await app.locals.bundledPluginsStartup;
  }, 90_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app?.locals.paperclipShutdown?.();
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("serves an API request sent under the base path", async () => {
    const res = await request(app).get("/_paperclip/api/health");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
  });

  it("serves the web manifest under the base path with its URLs rewritten", async () => {
    const res = await request(app).get("/_paperclip/site.webmanifest");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/manifest\+json/);
    const manifest = JSON.parse(res.text);
    expect(manifest.start_url).toBe("/_paperclip/");
    expect(manifest.scope).toBe("/_paperclip/");
    expect(manifest.icons[0].src).toBe("/_paperclip/android-chrome-192x192.png");
  });
});

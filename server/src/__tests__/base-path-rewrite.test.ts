import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb } from "@paperclipai/db";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createApp } from "../app.js";
import { basePathRewrite, stripBasePath, stripBasePathOnUpgrade } from "../middleware/base-path.js";
import { secretSensitiveRouteFamily } from "../middleware/http-log-policy.js";
import { createPluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("stripBasePath", () => {
  it("returns the URL unchanged at the site root", () => {
    expect(stripBasePath("/api/companies", "")).toBe("/api/companies");
  });

  it("removes the base path", () => {
    expect(stripBasePath("/_paperclip/api/companies", "/_paperclip")).toBe("/api/companies");
  });

  it("keeps the query string", () => {
    expect(stripBasePath("/_paperclip/api/x?a=1", "/_paperclip")).toBe("/api/x?a=1");
  });

  it("maps the bare base path to the root", () => {
    expect(stripBasePath("/_paperclip", "/_paperclip")).toBe("/");
  });

  it("maps the base path with a trailing slash to the root", () => {
    expect(stripBasePath("/_paperclip/", "/_paperclip")).toBe("/");
  });

  it("keeps a query string on the bare base path", () => {
    expect(stripBasePath("/_paperclip?a=1", "/_paperclip")).toBe("/?a=1");
  });

  it("rejects a sibling path that only starts with the same characters", () => {
    expect(stripBasePath("/_paperclipped/api/x", "/_paperclip")).toBeNull();
  });

  it("rejects a path outside the base path", () => {
    expect(stripBasePath("/api/companies", "/_paperclip")).toBeNull();
  });
});

describe("basePathRewrite", () => {
  function app(basePath: string) {
    const a = express();
    a.use(basePathRewrite(basePath));
    a.get("/api/companies", (req, res) => {
      res.json({ path: req.path, originalUrl: req.originalUrl, basePath: req.paperclipBasePath ?? "" });
    });
    return a;
  }

  it("lets every downstream check see a root-relative path", async () => {
    const res = await request(app("/_paperclip")).get("/_paperclip/api/companies");

    expect(res.status).toBe(200);
    expect(res.body.path).toBe("/api/companies");
    expect(res.body.originalUrl).toBe("/api/companies");
  });

  it("records the base path for code that must rebuild an external URL", async () => {
    const res = await request(app("/_paperclip")).get("/_paperclip/api/companies");

    expect(res.body.basePath).toBe("/_paperclip");
  });

  it("does not touch requests at the site root", async () => {
    const res = await request(app("")).get("/api/companies");

    expect(res.status).toBe(200);
    expect(res.body.originalUrl).toBe("/api/companies");
    expect(res.body.basePath).toBe("");
  });

  it("leaves a host-root request for a root-served route reachable", async () => {
    const a = express();
    a.use(basePathRewrite("/_paperclip"));
    a.get("/mcp/setup", (req, res) => res.json({ path: req.path }));
    a.get("/.well-known/oauth-authorization-server", (_req, res) => res.json({ ok: true }));

    expect((await request(a).get("/mcp/setup")).body.path).toBe("/mcp/setup");
    expect((await request(a).get("/.well-known/oauth-authorization-server")).status).toBe(200);
  });

  it("serves the same route under the base path and at the host root", async () => {
    const a = express();
    a.use(basePathRewrite("/_paperclip"));
    a.get("/mcp/setup", (req, res) => res.json({ path: req.path }));

    expect((await request(a).get("/_paperclip/mcp/setup")).body.path).toBe("/mcp/setup");
    expect((await request(a).get("/mcp/setup")).body.path).toBe("/mcp/setup");
  });
});

describe("stripBasePathOnUpgrade", () => {
  it("strips the base path before the socket handlers match the URL", () => {
    const server = createServer();
    stripBasePathOnUpgrade(server, "/_paperclip");

    const seen: string[] = [];
    server.on("upgrade", (req) => seen.push(req.url ?? ""));
    server.emit("upgrade", { url: "/_paperclip/api/live-events" }, null, null);

    expect(seen).toEqual(["/api/live-events"]);
  });

  it("leaves a URL outside the base path alone", () => {
    const server = createServer();
    stripBasePathOnUpgrade(server, "/_paperclip");

    const seen: string[] = [];
    server.on("upgrade", (req) => seen.push(req.url ?? ""));
    server.emit("upgrade", { url: "/api/live-events" }, null, null);

    expect(seen).toEqual(["/api/live-events"]);
  });

  it("registers nothing at the site root", () => {
    const server = createServer();
    stripBasePathOnUpgrade(server, "");

    expect(server.listenerCount("upgrade")).toBe(0);
  });
});

describe("secret-sensitive route policies under a base path", () => {
  function classify(basePath: string | null) {
    const a = express();
    if (basePath !== null) a.use(basePathRewrite(basePath));
    a.use((req, res) => {
      res.json({ family: secretSensitiveRouteFamily(req.method, req.originalUrl) });
    });
    return a;
  }

  it("still classifies a sensitive API route reached through the base path", async () => {
    const res = await request(classify("/_paperclip")).post("/_paperclip/api/instance/ephemeral-enrollment");

    expect(res.body.family).toBe("ephemeral_enrollment");
  });

  it("would miss the same route if the base path reached the policy unstripped", async () => {
    const res = await request(classify(null)).post("/_paperclip/api/instance/ephemeral-enrollment");

    expect(res.body.family).toBeNull();
  });

  it("classifies the route identically at the site root", async () => {
    const res = await request(classify("")).post("/api/instance/ephemeral-enrollment");

    expect(res.body.family).toBe("ephemeral_enrollment");
  });
});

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

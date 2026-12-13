import { request } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, expect, it, vi } from "vitest";
import { createPaperclipHttpServer } from "../http/server.js";
import { deploymentRedirect } from "../http/deployment-redirect.js";

// This test exercises the plugin upgrade path; Runner has its own suite.
vi.mock("../realtime/runner-prp-ws.js", () => ({ setupRunnerPrpWebSocketServer: vi.fn() }));

afterEach(() => vi.unstubAllEnvs());

it.each(["", "/paperclip"])("routes HTTP, redirects and WebSocket upgrades with prefix %j", async (prefix) => {
  vi.stubEnv("PAPERCLIP_BASE_PATH", prefix);
  const app = express();
  app.use(deploymentRedirect(prefix));
  app.get("/resource", (req, res) => res.json({ url: req.originalUrl }));
  app.get("/redirect", (_req, res) => res.redirect("/resource?q=1"));
  app.get("/api/plugins/sample/api/socket", (req, res) => res.end(req.originalUrl));

  const server = createPaperclipHttpServer(app, { apiUrl: "http://127.0.0.1" });
  expect(server.listeners("request")).toContain(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const response = await fetch(origin + prefix + "/resource?q=1");
    expect(await response.json()).toEqual({ url: "/resource?q=1" });

    const redirect = await fetch(origin + prefix + "/redirect", { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe(prefix + "/resource?q=1");

    const upgradedPath = await new Promise<string>((resolve, reject) => {
      const upgrade = request(origin + prefix + "/api/plugins/sample/api/socket?q=1", {
        headers: { Connection: "Upgrade", Upgrade: "websocket" },
      }, (result) => {
        result.setEncoding("utf8");
        let body = "";
        result.on("data", (chunk) => { body += chunk; });
        result.on("end", () => resolve(body));
        result.on("error", reject);
      });
      upgrade.setTimeout(2000, () => upgrade.destroy(new Error("WebSocket upgrade timed out")));
      upgrade.on("error", reject);
      upgrade.end();
    });
    expect(upgradedPath).toBe("/api/plugins/sample/api/socket?q=1");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

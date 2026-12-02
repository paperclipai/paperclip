import { createServer } from "node:http";

import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";

import { basePathRewrite, stripBasePath, stripBasePathOnUpgrade } from "../middleware/base-path.js";
import { secretSensitiveRouteFamily } from "../middleware/http-log-policy.js";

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

describe("upgrade listener order", () => {
  it("strips before any handler that matches the URL", () => {
    const server = createServer();
    stripBasePathOnUpgrade(server, "/_paperclip");

    let seenByLaterHandler = "";
    server.on("upgrade", (req) => { seenByLaterHandler = req.url ?? ""; });
    server.emit("upgrade", { url: "/_paperclip/api/plugins/x/api/y" }, null, null);

    expect(seenByLaterHandler).toBe("/api/plugins/x/api/y");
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

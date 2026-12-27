import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { applyTrustProxy } from "../middleware/trust-proxy.js";
import {
  apiDefaultSecurityHeadersMiddleware,
  applyBaselineSecurityHeaders,
  BASELINE_PERMISSIONS_POLICY,
} from "../middleware/security-headers.js";
import { badRequest } from "../errors.js";

function buildTestApp(options?: {
  trustProxy?: boolean;
  env?: NodeJS.ProcessEnv;
}) {
  const app = express();
  if (options?.trustProxy) {
    applyTrustProxy(app, true);
  }
  applyBaselineSecurityHeaders(app, { env: options?.env ?? {} });
  app.use("/api", apiDefaultSecurityHeadersMiddleware());

  app.get("/board", (_req, res) => {
    res.type("html").send("<!doctype html><html><body>Board</body></html>");
  });

  app.get("/deny-frame", (_req, res) => {
    res
      .set("X-Frame-Options", "DENY")
      .set("Referrer-Policy", "no-referrer")
      .type("html")
      .send("<!doctype html><html><body>Popup</body></html>");
  });

  app.get("/api/auth/profile", (_req, res) => {
    res.json({ id: "user-1", email: "user@example.com" });
  });

  app.get("/api/companies/co-1", (_req, res) => {
    res.json({ id: "co-1", name: "Acme" });
  });

  app.get("/api/avatars/immutable.png", (_req, res) => {
    res
      .set("Cache-Control", "public, max-age=31536000, immutable")
      .type("image/png")
      .send(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  app.get("/api/assets/etag", (_req, res) => {
    res
      .set("Cache-Control", "private, no-cache")
      .set("Content-Security-Policy", "sandbox; default-src 'none'")
      .type("application/octet-stream")
      .send(Buffer.from("bytes"));
  });

  app.get("/api/writehead-json", (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }));
  });

  app.get("/api/error-400", () => {
    throw badRequest("Invalid request parameter");
  });

  app.get("/api/error-500", () => {
    throw new Error("boom");
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API route not found" });
  });

  app.use(errorHandler);
  return app;
}

describe("baseline and API security headers", () => {
  it("replaces X-Powered-By with X-Paperclip-Response: tenant and stamps baseline headers", async () => {
    const app = buildTestApp();
    const res = await request(app).get("/board").expect(200);

    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-paperclip-response"]).toBe("tenant");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(res.headers["permissions-policy"]).toBe(BASELINE_PERMISSIONS_POLICY);
    expect(res.headers["strict-transport-security"]).toBeUndefined();
  });

  it("allows route-specific X-Frame-Options and Referrer-Policy overrides cleanly", async () => {
    const app = buildTestApp();
    const res = await request(app).get("/deny-frame").expect(200);

    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-paperclip-response"]).toBe("tenant");
  });

  it("emits Strict-Transport-Security only for trusted HTTPS requests or HTTPS PAPERCLIP_PUBLIC_URL", async () => {
    const untrustedApp = buildTestApp({ trustProxy: false, env: {} });
    const spoofed = await request(untrustedApp)
      .get("/board")
      .set("X-Forwarded-Proto", "https")
      .expect(200);
    expect(spoofed.headers["strict-transport-security"]).toBeUndefined();

    const trustedProxyApp = buildTestApp({ trustProxy: true, env: {} });
    const forwardedHttps = await request(trustedProxyApp)
      .get("/board")
      .set("X-Forwarded-Proto", "https")
      .expect(200);
    expect(forwardedHttps.headers["strict-transport-security"]).toBe(
      "max-age=31536000; includeSubDomains",
    );

    const publicHttpsApp = buildTestApp({
      trustProxy: false,
      env: { PAPERCLIP_PUBLIC_URL: "https://acme.paperclip.app" },
    });
    const publicUrlRes = await request(publicHttpsApp).get("/board").expect(200);
    expect(publicUrlRes.headers["strict-transport-security"]).toBe(
      "max-age=31536000; includeSubDomains",
    );
  });

  it("defaults /api/* responses and JSON errors to Cache-Control: private, no-store and locked-down JSON CSP", async () => {
    const app = buildTestApp();

    for (const [path, expectedStatus] of [
      ["/api/auth/profile", 200],
      ["/api/companies/co-1", 200],
      ["/api/writehead-json", 200],
      ["/api/error-400", 400],
      ["/api/error-500", 500],
      ["/api/unknown-endpoint", 404],
    ] as const) {
      const res = await request(app).get(path).expect(expectedStatus);
      expect(res.headers["x-powered-by"]).toBeUndefined();
      expect(res.headers["x-paperclip-response"]).toBe("tenant");
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.headers["content-security-policy"]).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
    }
  });

  it("preserves explicit Cache-Control and Content-Security-Policy headers on /api/* asset and avatar routes", async () => {
    const app = buildTestApp();

    const avatar = await request(app).get("/api/avatars/immutable.png").expect(200);
    expect(avatar.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(avatar.headers["content-security-policy"]).toBeUndefined();

    const asset = await request(app).get("/api/assets/etag").expect(200);
    expect(asset.headers["cache-control"]).toBe("private, no-cache");
    expect(asset.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
  });
});

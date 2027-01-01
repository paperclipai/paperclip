import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { HTTP_LOG_REDACT_PATHS, isCredentialHeaderName } from "../middleware/http-log-redaction.js";
import { createHttpLogger } from "../middleware/logger.js";

function captureLogs() {
  const chunks: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
  const app = express();
  app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
  return { app, chunks };
}

describe("HTTP logger credential header redaction", () => {
  it.each([
    "x-paperclip-tool-gateway-token",
    "x-paperclip-claim-token",
    "x-paperclip-signature",
    "x-paperclip-cloud-stack-signature",
    "x-openclaw-token",
    "x-openclaw-auth",
    "x-example-session",
    "x-example-secret",
    "x-example-api-key",
    "x-example-cookie",
    "x-operator-permit",
    "x-inspection-permit",
  ])("keeps %s values out of request logs", async (header) => {
    const canary = `header-value-canary-${header}`;
    const { app, chunks } = captureLogs();
    app.get("/api/tool-gateway/tools", (_req, res) => res.json({ ok: true }));
    await request(app).get("/api/tool-gateway/tools").set(header, canary);
    const output = chunks.join("");
    expect(output).not.toContain(canary);
    const log = JSON.parse(output.trim());
    expect(log.req.headers[header]).toBe("[Redacted]");
  });

  it("keeps credential-shaped response header values out of logs", async () => {
    const canary = "response-header-canary";
    const { app, chunks } = captureLogs();
    app.get("/api/companies", (_req, res) => {
      res.setHeader("x-example-session-token", canary);
      res.json({ ok: true });
    });
    await request(app).get("/api/companies");
    expect(chunks.join("")).toContain("/api/companies");
    expect(chunks.join("")).not.toContain(canary);
  });

  it("keeps ordinary diagnostic headers readable", async () => {
    const { app, chunks } = captureLogs();
    app.get("/api/companies", (_req, res) => res.json({ ok: true }));
    await request(app).get("/api/companies").set("user-agent", "diagnostic-agent").set("x-request-id", "req-123");
    const log = JSON.parse(chunks.join("").trim());
    expect(log.req.headers["user-agent"]).toBe("diagnostic-agent");
    expect(log.req.headers["x-request-id"]).toBe("req-123");
  });

  it.each([
    ["authorization", true],
    ["X-Paperclip-Claim-Token", true],
    ["x-operator-permit", true],
    ["X-Inspection-Permit", true],
    ["sec-websocket-key", true],
    ["permissions", false],
    ["content-type", false],
    ["accept", false],
    ["keep-alive", false],
    ["x-forwarded-for", false],
  ] as const)("classifies %s as credential=%s", (name, expected) => {
    expect(isCredentialHeaderName(name)).toBe(expected);
  });

  it.each([
    [200, "/api/customer-success/v1/read"],
    [403, "/api/customer-success/v1/read"],
    [503, "/api/customer-success/v1/read-v2"],
    [200, "/api/customer-success/v1/read-v3"],
    [401, "/api/customer-success/v1/run-liveness"],
    [403, "/api/%63ustomer-success/v1/read"],
  ] as const)(
    "omits request headers, response headers, and bodies on inspection route %i %s",
    async (status, path) => {
      const permitCanary = "eyJhbGciOiJFZERTQSJ9.permit-secret-canary.sig";
      const customHeaderCanary = "arbitrary-vendor-assertion-canary";
      const authCanary = "Bearer bearer-secret-canary";
      const bodyCanary = "search-pattern-body-canary";
      const respHeaderCanary = "resp-header-secret-canary";
      const { app, chunks } = captureLogs();
      app.use(express.json());
      app.use((_req, res) => {
        res.setHeader("x-vendor-response-debug", respHeaderCanary);
        if (status >= 500) {
          (res as { err?: Error }).err = new Error(`Failed with ${permitCanary}`);
        }
        res.status(status).json({ error: status >= 400 ? "denied" : undefined, ok: status < 400 });
      });

      const response = await request(app)
        .post(path)
        .set("x-operator-permit", permitCanary)
        .set("x-vendor-assertion", customHeaderCanary)
        .set("authorization", authCanary)
        .send({ operation: "runs.search", patterns: [bodyCanary] });

      expect(response.status).toBe(status);
      const output = chunks.join("");
      expect(output).not.toContain(permitCanary);
      expect(output).not.toContain(customHeaderCanary);
      expect(output).not.toContain(authCanary);
      expect(output).not.toContain(bodyCanary);
      expect(output).not.toContain(respHeaderCanary);

      const log = JSON.parse(output.trim());
      expect(log.req.headers).toBeUndefined();
      expect(log.res.headers).toBeUndefined();
      if (status >= 400) {
        expect(log.reqBody).toBe("[REDACTED]");
      }
    },
  );
});

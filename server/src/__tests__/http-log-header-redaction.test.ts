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
    ["sec-websocket-key", true],
    ["content-type", false],
    ["accept", false],
    ["keep-alive", false],
    ["x-forwarded-for", false],
  ] as const)("classifies %s as credential=%s", (name, expected) => {
    expect(isCredentialHeaderName(name)).toBe(expected);
  });
});

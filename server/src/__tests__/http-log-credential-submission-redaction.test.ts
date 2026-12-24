import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createHttpLogger } from "../middleware/logger.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { redactSensitive } from "../middleware/redact-sensitive.js";
import * as sentry from "../sentry.js";

const routes = [
  "/api/companies/company/tools/apps/connect",
  "/api/tool-connections/connection/reconnect",
  "/api/companies/company/tools/mcp/import-json",
];
const bodyCanary = "submitted-private-canary";
const errorCanary = "provider-private-canary";
const bodies = [
  { credentialValues: { "headers.custom": bodyCanary } },
  { mcpJson: `{"env":{"CUSTOM":"${bodyCanary}"}}` },
  { mcpJson: { env: { CUSTOM: bodyCanary } } },
];

afterEach(() => vi.restoreAllMocks());

describe("credential submission failure diagnostics", () => {
  it.each(routes)("keeps %s failures content-free", async path => {
    const capture = vi.spyOn(sentry, "captureException").mockReturnValue(undefined);
    for (const mode of ["client", "server", "response-error", "rejected"] as const) {
      for (const body of path.includes("import-json") ? bodies.slice(1) : bodies.slice(0, 1)) {
        const chunks: string[] = [];
        const stream = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk.toString()); done(); } });
        const app = express();
        app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
        app.use(express.json());
        app.post(path, (_req, res, next) => {
          if (mode === "response-error") {
            (res as typeof res & { err: Error }).err = new Error(errorCanary);
            res.status(400).end();
          } else if (mode === "rejected") {
            res.status(400).end();
          } else {
            next(new HttpError(mode === "server" ? 500 : 400, `${errorCanary} ${bodyCanary}`));
          }
        });
        app.use(errorHandler);
        const status = mode === "server" ? 500 : 400;
        expect((await request(app).post(path).send({ ...body, name: "safe-name" })).status).toBe(status);
        const output = chunks.join("");
        expect(output).not.toContain(bodyCanary);
        expect(output).not.toContain(errorCanary);
        const log = JSON.parse(output.trim());
        expect(log.req.url).toBe(path);
        expect(log.res.statusCode).toBe(status);
        expect(log.reqBody.name).toBe("safe-name");
        if (mode === "server" || mode === "response-error") expect(log.msg).toContain("request failed");
      }
    }
    expect(capture).toHaveBeenCalled();
    for (const [error] of capture.mock.calls) {
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(errorCanary);
      expect((error as Error).stack).not.toContain(bodyCanary);
      expect(JSON.stringify(error)).not.toContain(errorCanary);
    }
  });

  it("keeps invalid pasted JSON out of import failure logs", async () => {
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk.toString()); done(); } });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use(express.json());
    app.post(routes[2]!, (req, _res, next) => {
      try { JSON.parse(req.body.mcpJson); } catch (error) { next(new HttpError(400, String(error))); }
    });
    app.use(errorHandler);
    expect((await request(app).post(routes[2]!).send({ mcpJson: `${bodyCanary} invalid JSON` })).status).toBe(400);
    const output = chunks.join("");
    expect(output).not.toContain(bodyCanary);
    expect(JSON.parse(output.trim())).toMatchObject({ req: { url: routes[2] }, res: { statusCode: 400 }, reqBody: { mcpJson: "[REDACTED]" } });
  });

  it.each(bodies.slice(1))("redacts the entire mcpJson field: %j", body => {
    expect(redactSensitive({ ...body, name: "safe-name" })).toEqual({ mcpJson: "[REDACTED]", name: "safe-name" });
  });
});

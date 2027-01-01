import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import {
  createHttpLogger,
  recordVerifiedHttpCaller,
} from "../middleware/logger.js";

function captureLogs() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return { chunks, stream };
}

function failureLine(chunks: string[]) {
  const lines = chunks
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const line = lines.find((entry) => entry.res !== undefined);
  expect(line).toBeDefined();
  return line as Record<string, unknown>;
}

describe("HTTP failure log actor and refusal fields", () => {
  it("logs the verified caller and refusal reason on a 4xx line", async () => {
    const { chunks, stream } = captureLogs();
    const app = express();
    app.use(
      createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
    );
    app.post("/api/companies/:companyId/issues", (req, _res, next) => {
      recordVerifiedHttpCaller(req, {
        type: "agent",
        source: "agent_jwt",
        agentId: "agent-1",
        companyId: "company-1",
        runId: "run-1",
        userId: "user-1",
      });
      next(
        new HttpError(403, "Agent is not a member of this company", {
          code: "company_membership_required",
        }),
      );
    });
    app.use(errorHandler);

    const response = await request(app).post(
      "/api/companies/company-1/issues",
    );

    expect(response.status).toBe(403);
    const line = failureLine(chunks);
    expect(line.actor).toEqual({
      type: "agent",
      source: "agent_jwt",
      agentId: "agent-1",
      companyId: "company-1",
      runId: "run-1",
      userId: "user-1",
    });
    expect(line.refusal).toEqual({
      status: 403,
      code: "company_membership_required",
      message: "Agent is not a member of this company",
    });
  });

  it("keeps the refusal message off secret-sensitive routes", async () => {
    const canary = "secret-refusal-canary";
    const { chunks, stream } = captureLogs();
    const app = express();
    app.use(
      createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
    );
    app.post("/api/companies/:companyId/voice-sessions", (req, _res, next) => {
      recordVerifiedHttpCaller(req, {
        type: "board",
        source: "session",
        companyId: "company-1",
        userId: "user-1",
      });
      next(
        new HttpError(400, `Invalid voice session ${canary}`, {
          code: "invalid_voice_session",
        }),
      );
    });
    app.use(errorHandler);

    const response = await request(app).post(
      "/api/companies/company-1/voice-sessions",
    );

    expect(response.status).toBe(400);
    expect(chunks.join("")).not.toContain(canary);
    const line = failureLine(chunks);
    expect(line.refusal).toBeUndefined();
  });
  it("logs the verified board caller without session details", async () => {
    const { chunks, stream } = captureLogs();
    const app = express();
    app.use(
      createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
    );
    app.post("/api/companies/:companyId/goals", (req, _res, next) => {
      (req as any).actor = {
        type: "board",
        source: "session",
        userId: "user-9",
        sessionId: "session-canary",
        userEmail: "board-user@example.com",
        runId: "unverified-run-header",
      };
      recordVerifiedHttpCaller(req, { type: "board", source: "session", userId: "user-9" });
      next(
        new HttpError(403, "Board user is not a member of this company", {
          code: "company_membership_required",
        }),
      );
    });
    app.use(errorHandler);
    const response = await request(app).post(
      "/api/companies/company-1/goals",
    );
    expect(response.status).toBe(403);
    const line = failureLine(chunks);
    expect(line.actor).toEqual({
      type: "board",
      source: "session",
      userId: "user-9",
    });
    expect(chunks.join("")).not.toContain("session-canary");
    expect(chunks.join("")).not.toContain("board-user@example.com");
    expect(chunks.join("")).not.toContain("unverified-run-header");
  });

  it("does not name the operator when credentials were never verified", async () => {
    const { chunks, stream } = captureLogs();
    const app = express();
    app.use(
      createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
    );
    app.post("/api/companies/:companyId/goals", (req, _res, next) => {
      (req as any).actor = {
        type: "board",
        source: "local_implicit",
        userId: "local-board",
      };
      next(
        new HttpError(401, "Invalid credentials", {
          code: "invalid_credentials",
        }),
      );
    });
    app.use(errorHandler);

    const response = await request(app).post(
      "/api/companies/company-1/goals",
    );

    expect(response.status).toBe(401);
    const line = failureLine(chunks);
    expect(line.actor).toBeUndefined();
    expect(line.refusal).toEqual({
      status: 401,
      code: "invalid_credentials",
      message: "Invalid credentials",
    });
    expect(chunks.join("")).not.toContain("local-board");
  });

  it("redacts bearer tokens and caps refusal message length", async () => {
    const { chunks, stream } = captureLogs();
    const app = express();
    app.use(
      createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
    );
    app.post("/api/companies/:companyId/issues", (req, _res, next) => {
      recordVerifiedHttpCaller(req, {
        type: "agent",
        source: "agent_jwt",
        agentId: "agent-1",
        companyId: "company-1",
      });
      next(
        new HttpError(403, `Bearer secret-token-value ${"x".repeat(600)}`, {
          code: "forbidden",
        }),
      );
    });
    app.use(errorHandler);

    const response = await request(app).post(
      "/api/companies/company-1/issues",
    );

    expect(response.status).toBe(403);
    const line = failureLine(chunks);
    const refusal = line.refusal as { message: string };
    expect(refusal.message.startsWith("Bearer [REDACTED] ")).toBe(true);
    expect(refusal.message).not.toContain("secret-token-value");
    expect(refusal.message.length).toBeLessThanOrEqual(500);
  });
});

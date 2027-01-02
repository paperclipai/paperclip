import express from "express";
import request from "supertest";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";

const sinks = vi.hoisted(() => ({
  captureException: vi.fn(),
  trackErrorHandlerCrash: vi.fn(),
  telemetryClient: {},
}));
vi.mock("../error-reporter.js", () => ({ reportServerError: sinks.captureException }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => sinks.telemetryClient }));
vi.mock("@paperclipai/shared/telemetry", () => ({ trackErrorHandlerCrash: sinks.trackErrorHandlerCrash }));

const HEADER_CANARY = "private-header-canary";

function createApp(routeError?: Error) {
  const app = express();
  app.use(express.json());
  const handler = vi.fn((req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (routeError) return next(routeError);
    res.status(200).json({ received: req.body });
  });
  app.post("/api/echo", handler);
  const errorResponses: Array<express.Response & { err?: unknown; __errorContext?: unknown }> = [];
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    errorResponses.push(res);
    errorHandler(err, req, res, next);
  });
  return { app, handler, errorResponses };
}

function expectNoCrashReport(errorResponses: Array<{ err?: unknown; __errorContext?: unknown }>) {
  expect(sinks.captureException).not.toHaveBeenCalled();
  expect(sinks.trackErrorHandlerCrash).not.toHaveBeenCalled();
  expect(errorResponses).toHaveLength(1);
  expect(errorResponses[0].err).toBeUndefined();
  expect(errorResponses[0].__errorContext).toBeUndefined();
}

describe("unsupported request body encoding error handler", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns a constant 415 for an unknown Content-Encoding without reporting a crash", async () => {
    const { app, handler, errorResponses } = createApp();
    const response = await request(app)
      .post("/api/echo")
      .set("Content-Type", "application/json")
      .set("Content-Encoding", HEADER_CANARY)
      .send('{"body":"valid"}');

    expect(response.status).toBe(415);
    expect(response.body).toEqual({
      error: "Unsupported request body encoding",
      code: "request_body_encoding_unsupported",
    });
    expect(response.text).not.toContain(HEADER_CANARY);
    expect(handler).not.toHaveBeenCalled();
    expectNoCrashReport(errorResponses);
  });

  it("returns a constant 415 for an unsupported JSON charset without reporting a crash", async () => {
    const { app, handler, errorResponses } = createApp();
    const response = await request(app)
      .post("/api/echo")
      .set("Content-Type", `application/json; charset=${HEADER_CANARY}`)
      .send('{"body":"valid"}');

    expect(response.status).toBe(415);
    expect(response.body).toEqual({
      error: "Unsupported request body charset",
      code: "request_body_charset_unsupported",
    });
    expect(response.text).not.toContain(HEADER_CANARY);
    expect(handler).not.toHaveBeenCalled();
    expectNoCrashReport(errorResponses);
  });

  it("still parses gzip-encoded JSON bodies", async () => {
    const { app, handler } = createApp();
    const response = await request(app)
      .post("/api/echo")
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "gzip")
      .serialize((body: unknown) => body as string)
      .send(gzipSync('{"body":"valid"}'));

    expect(response.status).toBe(200);
    expect(response.body.received).toEqual({ body: "valid" });
    expect(handler).toHaveBeenCalledOnce();
    expect(sinks.captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong status", Object.assign(new Error("Unsupported encoding"), {
      status: 500, type: "encoding.unsupported",
    })],
    ["other 415 type", Object.assign(new Error("Unsupported thing"), {
      status: 415, type: "application.unsupported",
    })],
    ["no parser type", Object.assign(new Error("Unsupported encoding"), { status: 415 })],
  ])("still reports a route error with %s as a server error", async (_label, error) => {
    const { app, handler, errorResponses } = createApp(error);
    const response = await request(app).post("/api/echo").send({ body: "valid" });
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal server error" });
    expect(handler).toHaveBeenCalledOnce();
    expect(sinks.captureException).toHaveBeenCalledExactlyOnceWith(error);
    expect(errorResponses[0].err).toBe(error);
  });
});

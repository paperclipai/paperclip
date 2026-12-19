import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createHttpLogger } from "../middleware/logger.js";
import { isAuthenticationHttpRequest, isSecretSensitiveHttpRequest } from "../middleware/http-log-policy.js";

const canary = "synthetic-authentication-private-canary";

describe("authentication HTTP diagnostics", () => {
  it.each(["/api/auth", "/API/AUTH/reset-password/token", "https://board.example/api/auth/../other", "https://board.example/other/../api/auth/reset", "/api/auth/reset?session=token"])("classifies the complete auth namespace: %s", url => {
    expect(isAuthenticationHttpRequest(url)).toBe(true);
    expect(isSecretSensitiveHttpRequest("DELETE", url)).toBe(true);
  });
  it.each([undefined, "", "/api/authorizations", "/api/authentication", "/other?next=/api/auth"])("does not classify unrelated routes: %s", url => {
    expect(isAuthenticationHttpRequest(url)).toBe(false);
  });
  it.each([200, 400, 500].flatMap(status => ["post", "delete"].map(method => ({ status, method }))))("keeps only routing diagnostics on $method $status", async ({ status, method }) => {
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, cb) { chunks.push(String(chunk)); cb(); } });
    const app = express();
    app.use(createHttpLogger(pino({}, stream)));
    app.use(express.json());
    const router = express.Router();
    router.all("/auth/reset-password/:token", (req, res) => {
      (res as any).__errorContext = { error: { name: canary, message: canary, stack: canary }, reqBody: req.body, reqParams: req.params };
      if (status >= 400) (res as any).err = Object.assign(new Error(canary), { cause: canary, arbitrary: canary });
      res.setHeader("X-Provider-Diagnostic", canary);
      res.status(status).end();
    });
    app.use("/api", router);
    const call = method === "post" ? request(app).post(`/api/auth/reset-password/${canary}?unknown=${canary}`) : request(app).delete(`/api/auth/reset-password/${canary}?unknown=${canary}`);
    expect((await call.set("X-Unknown-Session", canary).send({ freeform: canary, nested: { arbitrary: canary } })).status).toBe(status);
    const output = chunks.join("");
    expect(output).not.toContain(canary);
    const record = JSON.parse(output.trim());
    expect(record.req).toEqual({ id: expect.any(Number), method: method.toUpperCase(), url: "/api/auth" });
    expect(record.res).toEqual({ statusCode: status });
    expect(record.msg).toContain(`${method.toUpperCase()} /api/auth ${status}`);
  });
  it("keeps parser rejection text and unparsed bodies private", async () => {
    const chunks: string[] = [];
    const app = express();
    app.use(createHttpLogger(pino({}, new Writable({ write(chunk, _encoding, cb) { chunks.push(String(chunk)); cb(); } }))));
    app.use(express.json());
    app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      (res as any).err = err;
      res.status(400).end();
    });
    expect((await request(app).post("/API/AUTH/sign-in").set("Content-Type", "application/json").send(`{"freeform":"${canary}"`)).status).toBe(400);
    expect(chunks.join("")).not.toContain(canary);
    expect(JSON.parse(chunks.join("").trim()).req.url).toBe("/api/auth");
  });
  it("retains ordinary route diagnostics", async () => {
    const chunks: string[] = [];
    const app = express();
    app.use(createHttpLogger(pino({}, new Writable({ write(chunk, _encoding, cb) { chunks.push(String(chunk)); cb(); } }))));
    app.post("/api/ordinary", (_req, res) => res.status(400).end());
    await request(app).post("/api/ordinary");
    expect(JSON.parse(chunks.join("").trim()).req.url).toBe("/api/ordinary");
  });
});

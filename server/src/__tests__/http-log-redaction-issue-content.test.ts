import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { HttpError } from "../errors.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createHttpLogger } from "../middleware/logger.js";

describe("HTTP logger issue-content redaction", () => {
  it.each([400, 403, 409, 422, 500])("keeps issue text out of %i logs", async status => {
    const canaries = ["issue-title-canary", "issue-description-canary", "comment-body-canary", "document-body-canary", "quoted-text-canary"];
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.post("/api/companies/:companyId/issues", (_req, res) => {
      res.status(status).json({ error: "Issue create failed" });
    });
    app.use((_req, _res, next) => next(new HttpError(status, "Issue write failed")));
    app.use(errorHandler);
    const requests = [
      ["post", "/api/companies/company-1/issues"],
      ["patch", "/api/issues/issue-1"],
      ["put", "/api/issues/issue-1/title"],
      ["post", "/api/issues/issue-1/comments"],
      ["put", "/api/issues/issue-1/documents/plan"],
      ["patch", "/api/issues/issue-1/queued-comments/comment-1"],
      ["post", "/api/issues/issue-1/documents/plan/annotations"],
      ["post", "/api/issues/issue-1/documents/plan/annotations/thread-1/comments"],
      ["post", "/API/Issues/issue-1/Comments/"],
    ] as const;
    for (const [method, path] of requests) {
      const response = await request(app)[method](path).send({
        title: canaries[0],
        description: canaries[1],
        body: canaries[2],
        document: { body: canaries[3] },
        selector: { quote: { exact: canaries[4] } },
      });
      expect(response.status).toBe(status);
    }
    const output = chunks.join("");
    for (const canary of canaries) expect(output).not.toContain(canary);
    const logs = chunks.flatMap(chunk => chunk.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)));
    expect(logs).toHaveLength(requests.length);
    for (const log of logs) expect(log.reqBody).toBe("[REDACTED]");
  });
});

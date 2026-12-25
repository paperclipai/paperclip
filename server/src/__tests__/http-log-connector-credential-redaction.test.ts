import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { unprocessable } from "../errors.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createHttpLogger } from "../middleware/logger.js";

describe("HTTP logger connector credential redaction", () => {
  it.each([
    ["inside the credentialValues envelope", {
      galleryKey: "tailscale",
      connectionMethodKey: "oauth_client",
      credentialValues: {
        "credentials.oauthClientId": "client-id-canary",
        "credentials.oauthClientSecret": "client-secret-canary",
      },
      configValues: { tailnet: "-" },
    }],
    ["as top-level dotted credential paths", {
      galleryKey: "tailscale",
      "credentials.oauthClientId": "client-id-canary",
      "credentials.oauthClientSecret": "client-secret-canary",
      configValues: { tailnet: "-" },
    }],
  ] as const)("keeps api_key connector credentials %s out of a rejected provider check's 422 log", async (_shape, body) => {
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.post("/api/companies/:companyId/tools/apps/connect", (_req, _res, next) => {
      next(unprocessable("Tailscale rejected the OAuth client", { code: "tailscale_auth_failed" }));
    });
    app.use(errorHandler);

    const response = await request(app).post("/api/companies/company-1/tools/apps/connect").send(body);

    expect(response.status).toBe(422);
    const output = chunks.join("");
    expect(output).not.toContain("canary");
    const logs = output.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(logs).toHaveLength(1);
    expect(logs[0].level).toBe(40);
    expect(logs[0].reqBody.galleryKey).toBe("tailscale");
    expect(logs[0].reqBody.configValues).toEqual({ tailnet: "-" });
    expect(logs[0].msg).toBe("POST /api/companies/company-1/tools/apps/connect 422");
  });
});

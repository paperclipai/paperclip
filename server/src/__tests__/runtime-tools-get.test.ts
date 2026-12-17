import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const { validate } = vi.hoisted(() => ({ validate: vi.fn() }));

vi.mock("../services/connection-intents.js", () => ({
  connectionIntentService: () => ({ validate }),
}));

import { errorHandler } from "../middleware/index.js";
import { createRuntimeToolsToken } from "../runtime-tools-token.js";
import { runtimeConnectionIntentRoutes } from "../routes/connection-intents.js";

afterEach(() => {
  vi.unstubAllEnvs();
  validate.mockReset();
});

describe("GET /mcp/runtime-tools", () => {
  it("returns 405 without validating the runtime token against the database", async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "runtime-tools-test-secret");
    const token = createRuntimeToolsToken({
      agentId: "agent-1",
      companyId: "company-1",
      runId: "run-1",
      responsibleUserId: "user-1",
    })!.token;
    const app = express();
    app.use(runtimeConnectionIntentRoutes({} as Db));
    app.use(errorHandler);

    const response = await request(app)
      .get("/mcp/runtime-tools")
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe("POST");
    expect(validate).not.toHaveBeenCalled();
  });
});

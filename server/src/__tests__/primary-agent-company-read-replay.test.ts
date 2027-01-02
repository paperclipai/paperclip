import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { primaryAgentRoutes } from "../routes/primary-agent.js";

const mocks = vi.hoisted(() => ({ findCompany: vi.fn(), get: vi.fn(), set: vi.fn(), decide: vi.fn() }));
vi.mock("../services/primary-agent.js", () => ({ primaryAgentService: () => ({ get: mocks.get, set: mocks.set }) }));
vi.mock("../services/access.js", () => ({ accessService: () => ({ decide: mocks.decide }) }));

const companyId = "22222222-2222-4222-8222-222222222222";
const url = `/api/companies/${companyId}/primary-agent/me`;
const actor: Express.Request["actor"] = {
  type: "board", source: "session", userId: "alice", companyIds: [companyId],
  memberships: [{ companyId, membershipRole: "viewer", status: "active" }],
};
const app = () => {
  const result = express(); result.use(express.json());
  result.use((req, _res, next) => { req.actor = actor; next(); });
  result.use("/api", primaryAgentRoutes({ query: { companies: { findFirst: mocks.findCompany } } } as never));
  result.use(errorHandler); return result;
};
const epipe = () => new Error("Failed query: select … from \"companies\" \"companies\" where \"companies\".\"id\" = $1 limit $2", {
  cause: Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" }),
});

describe("primary agent company existence check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findCompany.mockResolvedValue({ id: companyId });
    mocks.get.mockResolvedValue({ companyId, userId: "alice", primaryAgentId: null, initialized: false });
  });

  it("replays the read-only company lookup after a pooled socket drops", async () => {
    // Sentry PAPERCLIP-BACKEND-DD: postgres.js failed this lookup with `write EPIPE`.
    mocks.findCompany.mockRejectedValueOnce(epipe());
    const response = await request(app()).get(url).expect(200);
    expect(response.body).toMatchObject({ primaryAgentId: null });
    expect(mocks.findCompany).toHaveBeenCalledTimes(2);
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it("does not replay the lookup after a non-connection failure", async () => {
    mocks.findCompany.mockRejectedValueOnce(new Error("Failed query", { cause: Object.assign(new Error("syntax"), { code: "42601" }) }));
    await request(app()).get(url).expect(500);
    expect(mocks.findCompany).toHaveBeenCalledTimes(1);
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("still returns 404 for a missing company", async () => {
    mocks.findCompany.mockResolvedValue(undefined);
    await request(app()).get(url).expect(404);
    expect(mocks.get).not.toHaveBeenCalled();
  });
});

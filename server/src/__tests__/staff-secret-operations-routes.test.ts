import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
const mocks = vi.hoisted(() => ({ operate: vi.fn(), create: vi.fn() }));
vi.mock("../services/staff-secret-production.js", () => ({ productionStaffSecretOperations: mocks.create }));
import { staffSecretOperationRoutes } from "../routes/staff-secret-operations.js";
const companyId = randomUUID();
const policy = { companyId, approvalId: randomUUID(), decisionRevision: randomUUID(), operatorAgentId: randomUUID(),
  serviceId: "synthetic-service", alias: "access.SYNTHETIC_TOKEN", targets: { operator: randomUUID() },
  secretKeys: { operator: "synthetic-slot" } };
const principal = { type: "agent" as const, source: "agent_jwt" as const, agentId: policy.operatorAgentId,
  companyId, runId: randomUUID(), onBehalfOfUserId: randomUUID() };
function app(policies = [policy], authenticated = true) {
  const a = express(); a.use(express.json());
  // Authentication fixture: no request header or body populates this identity.
  a.use((req, _res, next) => { req.actor = authenticated ? principal : { type: "none", source: "none" }; next(); });
  a.use(staffSecretOperationRoutes({} as Db, policies));
  a.use((error: { status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status ?? 500).json({ error: error.message });
  });
  return a;
}
beforeEach(() => { vi.resetAllMocks(); mocks.create.mockReturnValue(mocks.operate); mocks.operate.mockResolvedValue({ operation: "audit", status: "absent" }); });
describe("production staff secret route", () => {
  it("uses only the authenticated actor and trusted company policy", async () => {
    const body = { operation: "audit", principal: { agentId: "forged" }, policy: { companyId: "forged" } };
    const response = await request(app()).post(`/companies/${companyId}/staff-secret-operations`)
      .set("X-Paperclip-Agent-Id", "forged").send(body);
    expect(response.status).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
    expect(mocks.create).toHaveBeenCalledWith({}, policy);
    expect(mocks.operate).toHaveBeenCalledWith(principal, companyId, body);
  });
  it("denies an unconfigured company without invoking the service", async () => {
    const response = await request(app()).post(`/companies/${randomUUID()}/staff-secret-operations`).send({});
    expect(response.status).toBe(403); expect(mocks.operate).not.toHaveBeenCalled();
  });
  it("has no standing grant by default", async () => {
    const response = await request(app([])).post(`/companies/${companyId}/staff-secret-operations`).send({});
    expect(response.status).toBe(403); expect(mocks.create).not.toHaveBeenCalled();
  });
  it("does not upgrade an unauthenticated caller from body or headers", async () => {
    mocks.operate.mockRejectedValue(forbidden("Scoped production secret operation denied"));
    const response = await request(app([policy], false)).post(`/companies/${companyId}/staff-secret-operations`)
      .set("X-Paperclip-Agent-Id", principal.agentId).send({ actor: principal });
    expect(response.status).toBe(403);
    expect(mocks.operate).toHaveBeenCalledWith({ type: "none", source: "none" }, companyId, { actor: principal });
  });
  it("rejects ambiguous trusted policy configuration", () => {
    expect(() => staffSecretOperationRoutes({} as Db, [policy, policy])).toThrow("Duplicate production secret policy for company");
  });
});

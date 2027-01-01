import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { costRoutes } from "../routes/costs.js";
import { errorHandler } from "../middleware/error-handler.js";
import { tooManyRequests } from "../errors.js";

const mocks = vi.hoisted(() => ({
  report: vi.fn(),
  refresh: vi.fn(),
  isCoolingDown: vi.fn(() => false),
  clearCooldown: vi.fn(),
  updatePrice: vi.fn(),
  merge: vi.fn(),
  decide: vi.fn(),
  canManage: vi.fn(async () => false),
  byProvider: vi.fn(),
  byBiller: vi.fn(),
  createCostEvent: vi.fn(),
}));
vi.mock("../services/subscription-report.js", () => ({ subscriptionCostReport: mocks.report }));
vi.mock("../services/subscription-refresh.js", () => ({
  refreshCompanySubscriptions: mocks.refresh,
  isCompanySubscriptionRefreshCoolingDown: mocks.isCoolingDown,
  clearSubscriptionRefreshCooldown: mocks.clearCooldown,
}));
vi.mock("../services/subscriptions.js", () => ({ subscriptionService: () => mocks }));
vi.mock("../routes/ai-connections.js", () => ({ canManageAiConnections: mocks.canManage }));
vi.mock("../services/index.js", () => ({
  heartbeatService: () => ({}),
  costService: () => ({
    byProvider: mocks.byProvider,
    byBiller: mocks.byBiller,
    createEvent: mocks.createCostEvent,
  }),
  financeService: () => ({}),
  budgetService: () => ({}),
  companyService: () => ({}), agentService: () => ({}), issueService: () => ({}), accessService: () => ({ decide: mocks.decide }),
}));
vi.mock("../services/accounting-integrity.js", () => ({ accountingIntegrityService: () => ({}) }));
vi.mock("../services/billing-reconciliation.js", () => ({ billingReconciliationService: () => ({}) }));

const companyId = "11111111-1111-4111-8111-111111111111";
const accountId = "22222222-2222-4222-8222-222222222222";
function app(type: "board" | "agent" = "board", role = "member", userId = "alice") {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.actor = type === "board" ? { type: "board", source: "session", userId, companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: role }] } as typeof req.actor : { type: "agent", agentId: "agent", companyId } as typeof req.actor; next(); });
  app.use("/api", costRoutes({} as Db)); app.use(errorHandler); return app;
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.canManage.mockResolvedValue(false);
  mocks.decide.mockResolvedValue({ allowed: true });
  mocks.report.mockResolvedValue({ accounts: [] });
  mocks.refresh.mockResolvedValue(undefined);
  mocks.isCoolingDown.mockReturnValue(false);
  mocks.updatePrice.mockResolvedValue({ id: accountId });
  mocks.byProvider.mockResolvedValue([{ provider: "openai", costCents: 100 }]);
  mocks.byBiller.mockResolvedValue([{ biller: "openai", costCents: 100 }]);
  mocks.createCostEvent.mockResolvedValue({ id: "evt-1" });
});
describe("subscription reporting authorization", () => {
  it("allows company cost reads but rejects agents, other companies and invalid dates", async () => {
    const path = `/api/companies/${companyId}/costs/subscriptions`;
    expect((await request(app()).get(path)).status).toBe(200);
    expect((await request(app("agent")).get(path)).status).toBe(403);
    expect((await request(app()).get("/api/companies/other/costs/subscriptions")).status).toBe(403);
    expect((await request(app()).get(`${path}?from=not-a-date`)).status).toBe(400);
    expect((await request(app()).get(`${path}?period=all`)).status).toBe(200);
    expect(mocks.report).toHaveBeenLastCalledWith(expect.anything(), companyId, expect.anything(), { allTime: true });
    mocks.decide.mockResolvedValue({ allowed: false });
    expect((await request(app()).get(path)).status).toBe(403);
  });
  it("returns immediately while authorized discovery runs and denies viewers", async () => {
    mocks.refresh.mockReturnValue(new Promise(() => {}));
    const path = `/api/companies/${companyId}/costs/subscriptions/refresh`;
    expect((await request(app()).post(path)).status).toBe(202);
    expect(mocks.refresh).toHaveBeenCalledWith(expect.anything(), companyId, "alice");
    expect((await request(app("board", "viewer")).post(path)).status).toBe(403);
  });
  it("validates edits and passes ownership and optimistic concurrency to the service", async () => {
    const path = `/api/companies/${companyId}/costs/subscriptions/${accountId}`;
    const data = { expectedRevision: 3, plan: "Pro", amountCents: "2000", currency: "USD", cadence: "month", status: "active" };
    expect((await request(app()).patch(path).send(data)).status).toBe(200);
    expect(mocks.updatePrice).toHaveBeenCalledWith(companyId, accountId, expect.objectContaining({ expectedRevision: 3, amountCents: "2000.0000000" }), { userId: "alice", canManage: false, readOnly: false });
    expect((await request(app()).patch(path).send({ ...data, amountCents: "-1" })).status).toBe(400);
    expect((await request(app()).patch(path).send({ ...data, ownerUserId: "bob" })).status).toBe(400);
    expect((await request(app("agent")).patch(path).send(data)).status).toBe(403);
    mocks.decide.mockResolvedValue({ allowed: false });
    expect((await request(app()).patch(path).send(data)).status).toBe(403);
    expect((await request(app()).post(`${path}/link`).send({ targetId: accountId, expectedRevision: 3, targetRevision: 3 })).status).toBe(403);
  });
  it("returns a retryable error instead of accepting discovery beyond capacity", async () => {
    mocks.refresh.mockImplementationOnce(() => { throw tooManyRequests("Subscription account checks are busy. Try again shortly."); });
    const response = await request(app()).post(`/api/companies/${companyId}/costs/subscriptions/refresh`);
    expect(response.status).toBe(429);
    expect(response.body.error).toContain("Try again shortly");
  });

  it("evaluates canManageAiConnections and company_scope:read in parallel on GET /costs/subscriptions", async () => {
    let releaseCanManage!: (val: boolean) => void;
    let releaseDecide!: (val: { allowed: boolean }) => void;
    const order: string[] = [];
    mocks.canManage.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { order.push("canManage:start"); releaseCanManage = resolve; }),
    );
    mocks.decide.mockImplementationOnce(
      () => new Promise<{ allowed: boolean }>((resolve) => { order.push("decide:start"); releaseDecide = resolve; }),
    );

    const pending = request(app()).get(`/api/companies/${companyId}/costs/subscriptions`).then((r) => r);
    await vi.waitFor(() => {
      expect(order).toEqual(["canManage:start", "decide:start"]);
    });
    releaseCanManage(true);
    releaseDecide({ allowed: true });
    const response = await pending;
    expect(response.status).toBe(200);
    expect(mocks.report).toHaveBeenCalledWith(
      expect.anything(),
      companyId,
      expect.objectContaining({ userId: "alice", canManage: true, readOnly: false }),
      undefined,
    );
  });

  it("returns 202 skipped when refresh is cooling down and bypasses cooldown when manual or force is set", async () => {
    const path = `/api/companies/${companyId}/costs/subscriptions/refresh`;
    mocks.isCoolingDown.mockReturnValue(true);

    const skipped = await request(app()).post(path).send({});
    expect(skipped.status).toBe(202);
    expect(skipped.body).toEqual({ status: "skipped" });
    expect(mocks.refresh).not.toHaveBeenCalled();

    const manual = await request(app()).post(path).send({ manual: true });
    expect(manual.status).toBe(202);
    expect(manual.body).toEqual({ status: "accepted" });
    expect(mocks.refresh).toHaveBeenCalledWith(expect.anything(), companyId, "alice", { force: true });
  });

  it("coalesces identical concurrent in-flight by-provider and by-biller bursts without caching completed responses", async () => {
    let releaseProvider!: (rows: unknown[]) => void;
    let releaseBiller!: (rows: unknown[]) => void;
    mocks.byProvider.mockImplementationOnce(
      () => new Promise((resolve) => { releaseProvider = resolve; }),
    );
    mocks.byBiller.mockImplementationOnce(
      () => new Promise((resolve) => { releaseBiller = resolve; }),
    );

    const server = app();
    const providerPath = `/api/companies/${companyId}/costs/by-provider?from=2026-10-01&to=2026-10-08`;
    const billerPath = `/api/companies/${companyId}/costs/by-biller?from=2026-10-01&to=2026-10-08`;

    const p1 = request(server).get(providerPath).then((r) => r);
    const p2 = request(server).get(providerPath).then((r) => r);
    const b1 = request(server).get(billerPath).then((r) => r);
    const b2 = request(server).get(billerPath).then((r) => r);

    await vi.waitFor(() => {
      expect(mocks.byProvider).toHaveBeenCalledTimes(1);
      expect(mocks.byBiller).toHaveBeenCalledTimes(1);
    });
    releaseProvider([{ provider: "openai", costCents: 42 }]);
    releaseBiller([{ biller: "openai", costCents: 42 }]);

    const [pr1, pr2, br1, br2] = await Promise.all([p1, p2, b1, b2]);
    expect(pr1.status).toBe(200);
    expect(pr2.status).toBe(200);
    expect(pr1.body).toEqual([{ provider: "openai", costCents: 42 }]);
    expect(pr2.body).toEqual([{ provider: "openai", costCents: 42 }]);
    expect(br1.status).toBe(200);
    expect(br2.status).toBe(200);
    expect(mocks.byProvider).toHaveBeenCalledTimes(1);
    expect(mocks.byBiller).toHaveBeenCalledTimes(1);

    // After completion, a subsequent read queries fresh data immediately (no stale micro-TTL)
    mocks.byProvider.mockResolvedValueOnce([{ provider: "openai", costCents: 43 }]);
    const pr3 = await request(server).get(providerPath);
    expect(pr3.status).toBe(200);
    expect(pr3.body).toEqual([{ provider: "openai", costCents: 43 }]);
    expect(mocks.byProvider).toHaveBeenCalledTimes(2);
  });

  it("coalesces identical concurrent in-flight GET /costs/subscriptions bursts without caching completed responses", async () => {
    let releaseReport!: (report: unknown) => void;
    mocks.report.mockImplementationOnce(
      () => new Promise((resolve) => { releaseReport = resolve; }),
    );

    const server = app();
    const path = `/api/companies/${companyId}/costs/subscriptions?from=2026-10-01&to=2026-10-08`;
    const r1 = request(server).get(path).then((r) => r);
    const r2 = request(server).get(path).then((r) => r);

    await vi.waitFor(() => {
      expect(mocks.report).toHaveBeenCalledTimes(1);
    });
    releaseReport({ accounts: [{ id: "sub-1" }] });

    const [res1, res2] = await Promise.all([r1, r2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.body).toEqual({ accounts: [{ id: "sub-1" }] });
    expect(res2.body).toEqual({ accounts: [{ id: "sub-1" }] });
    expect(mocks.report).toHaveBeenCalledTimes(1);

    mocks.report.mockResolvedValueOnce({ accounts: [{ id: "sub-2" }] });
    const res3 = await request(server).get(path);
    expect(res3.status).toBe(200);
    expect(res3.body).toEqual({ accounts: [{ id: "sub-2" }] });
    expect(mocks.report).toHaveBeenCalledTimes(2);
  });
});

import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { isSecretSensitiveHttpRequest, secretSensitiveRouteFamily } from "../middleware/http-log-policy.js";

const mocks = vi.hoisted(() => ({
  svc: { getByKey: vi.fn(), create: vi.fn(), rotate: vi.fn(), update: vi.fn(), createBinding: vi.fn() },
  provider: { healthCheck: vi.fn(), resolveVersion: vi.fn() },
}));
vi.mock("../services/secrets.js", () => ({ secretService: () => mocks.svc }));
vi.mock("../secrets/local-encrypted-provider.js", () => ({ localEncryptedProvider: mocks.provider }));
import { productionStaffSecretOperations, productionSecretRequestSchema } from "../services/staff-secret-production.js";
import { staffSecretOperationRoutes } from "../routes/staff-secret-operations.js";

const companyId = randomUUID(), operatorId = randomUUID(), targetId = randomUUID();
const issueId = randomUUID(), runId = randomUUID(), approvalId = randomUUID(), revision = randomUUID();
const actor = { type: "agent", source: "agent_jwt", agentId: operatorId, companyId, runId };
const body = () => ({ operationId: randomUUID(), issueId, approvalId, decisionRevision: revision,
  targetAgentId: targetId, alias: "access.SERVICE_TOKEN", operation: "audit", expectedVersion: 0,
  expectedBindingId: null });
const scope = () => ({ requesterUserId: "example-requester", operatorAgentId: operatorId, targetAgentId: targetId, issueId,
  serviceId: "example-service", secretKey: "example_staff_token", alias: "access.SERVICE_TOKEN",
  operations: ["create", "rotate", "recover", "bind", "disable", "unbind", "audit"],
  expiresAt: new Date(Date.now() + 60000).toISOString() });
const approval = () => ({ id: approvalId, type: "request_board_approval", status: "approved",
  decidedByUserId: "example-requester", payload: { proposalDocumentRevisionId: revision, staffSecretScope: scope() } });
const operator = () => ({ id: operatorId, status: "idle" });
const run = () => ({ id: runId, status: "running", responsibleUserId: "example-requester" });
const issue = () => ({ id: issueId, assigneeAgentId: operatorId, checkoutRunId: runId, status: "in_progress" });
const target = () => ({ id: targetId, status: "idle", adapterConfig: {} });
const ownedSecret = () => ({ id: randomUUID(), scope: "company", provider: "local_encrypted",
  name: "example_staff_token", status: "active", latestVersion: 1,
  providerMetadata: { productionSecretApprovalId: approvalId, productionSecretTarget: targetId,
    productionSecretService: "example-service" } });

// The DB double exercises transaction sequencing. Production SQL and provider
// integration remain covered by the existing secret service DB suites.
function database(rows: unknown[][]) {
  const writes: unknown[] = [];
  const result = { from: () => result, where: () => result, for: () => result, limit: () => result,
    then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => {
      const next = rows.shift();
      return next === undefined ? Promise.reject(new Error("Unexpected query")).then(resolve, reject)
        : Promise.resolve(next).then(resolve, reject);
    } };
  const tx = { execute: vi.fn(), select: () => result,
    insert: () => ({ values: async (value: unknown) => { writes.push(value); } }),
    update: () => ({ set: (value: unknown) => ({ where: async () => { writes.push(value); } }) }),
    delete: () => ({ where: async () => { writes.push({ deleted: true }); } }) };
  const db = { transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(tx)) } as unknown as Db;
  return { db, writes };
}
function setup(tail: unknown[][] = [[], []], overrides: { approval?: unknown; operator?: unknown; run?: unknown; issue?: unknown; target?: unknown } = {}) {
  const f = database([[overrides.approval ?? approval()], [overrides.operator ?? operator()],
    [overrides.run ?? run()], [overrides.issue ?? issue()], [overrides.target ?? target()], ...tail]);
  return { ...f, operate: productionStaffSecretOperations(f.db) };
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.svc.getByKey.mockResolvedValue(null);
  mocks.provider.healthCheck.mockResolvedValue({ status: "ok" });
  mocks.provider.resolveVersion.mockResolvedValue("synthetic-protected-value");
});

describe("scoped staff secret operations", () => {
  it("records metadata with the active run's requester, without reading material", async () => {
    const f = setup();
    const receipt = await f.operate(actor, companyId, body());
    expect(receipt).toMatchObject({ status: "absent", actorAgentId: operatorId, runId, issueId });
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]).toMatchObject({ responsibleUserId: "example-requester", action: "staff_secret.production_operation" });
    expect(mocks.provider.resolveVersion).not.toHaveBeenCalled();
  });
  it.each([
    { type: "board", source: "session" }, { source: "agent_key" }, { source: "mcp_oauth" },
    { companyId: randomUUID() }, { agentId: randomUUID() }, { runId: undefined },
    { keyScope: { kind: "task" } },
  ])("rejects a different actor or credential scope: %j", async (change) => {
    const f = setup();
    await expect(f.operate({ ...actor, ...change }, companyId, body())).rejects.toMatchObject({ status: 403 });
    expect(mocks.svc.getByKey).not.toHaveBeenCalled();
  });
  it("rejects cross-company route access", async () => {
    const f = setup();
    await expect(f.operate(actor, randomUUID(), body())).rejects.toMatchObject({ status: 403 });
  });
  it.each([
    { status: "pending" }, { decidedByUserId: null }, { type: "hire_agent" },
    { payload: {} }, { payload: { proposalDocumentRevisionId: randomUUID(), staffSecretScope: scope() } },
  ])("requires the approved board scope and revision: %j", async (change) => {
    const f = setup([], { approval: { ...approval(), ...change } });
    await expect(f.operate(actor, companyId, body())).rejects.toMatchObject({ status: 403 });
  });
  it.each([
    { operatorAgentId: randomUUID() }, { targetAgentId: randomUUID() }, { issueId: randomUUID() },
    { alias: "access.OTHER_TOKEN" }, { operations: ["create"] },
    { expiresAt: new Date(0).toISOString() },
  ])("checks each approved scope field before receipt replay: %j", async (change) => {
    const a = approval(); Object.assign(a.payload.staffSecretScope, change);
    const f = setup([[{ details: { result: "must not replay" } }]], { approval: a });
    await expect(f.operate(actor, companyId, body())).rejects.toMatchObject({ status: 403 });
    expect(mocks.svc.getByKey).not.toHaveBeenCalled();
  });
  it.each([
    { operator: { ...operator(), status: "paused" } },
    { run: { ...run(), status: "succeeded" } },
    { run: { ...run(), responsibleUserId: "another-requester" } },
    { issue: { ...issue(), assigneeAgentId: randomUUID() } },
    { issue: { ...issue(), checkoutRunId: randomUUID() } },
    { issue: { ...issue(), status: "done" } },
  ])("requires live task ownership before replay: %j", async (overrides) => {
    const f = setup([], overrides);
    await expect(f.operate(actor, companyId, body())).rejects.toMatchObject({ status: 403 });
  });
  it("rejects request-selected policy or plaintext", async () => {
    const f = setup();
    await expect(f.operate(actor, companyId, { ...body(), value: "canary", staffSecretScope: scope() })).rejects.toMatchObject({ status: 422 });
  });
  it("rejects changed requests under a reused operation ID", async () => {
    const f = setup([[{ actorId: operatorId, details: { requestHash: "other" } }]]);
    await expect(f.operate(actor, companyId, body())).rejects.toMatchObject({ status: 409 });
  });
  it("replays the same request only after current authorization", async () => {
    const b = body(), result = { operationId: b.operationId, status: "absent" };
    const requestHash = createHash("sha256").update(JSON.stringify(productionSecretRequestSchema.parse(b))).digest("hex");
    const f = setup([[{ actorId: operatorId, details: { requestHash, result } }]]);
    expect(await f.operate(actor, companyId, b)).toEqual(result);
    expect(mocks.svc.getByKey).not.toHaveBeenCalled();
    expect(f.writes).toHaveLength(0);
  });
  it("binds only the approved slot and preserves other configuration", async () => {
    const secret = ownedSecret(), bindingId = randomUUID();
    mocks.svc.getByKey.mockResolvedValue(secret);
    mocks.svc.createBinding.mockResolvedValue({ id: bindingId });
    const f = setup([[], []], { target: { ...target(), adapterConfig: { model: "example-model" } } });
    const receipt = await f.operate(actor, companyId, { ...body(), operation: "bind", expectedVersion: 1 });
    expect(receipt).toMatchObject({ bindingId });
    expect(f.writes).toContainEqual(expect.objectContaining({ adapterConfig: {
      model: "example-model", "access.SERVICE_TOKEN": { type: "secret_ref", secretId: secret.id, version: "latest" },
    } }));
  });
  it("does not take over another scope's secret", async () => {
    const secret = ownedSecret(); secret.providerMetadata.productionSecretApprovalId = randomUUID();
    mocks.svc.getByKey.mockResolvedValue(secret);
    const f = setup([[]]);
    await expect(f.operate(actor, companyId, body())).rejects.toMatchObject({ status: 409 });
  });
  it("rejects stale writes before provider access", async () => {
    mocks.svc.getByKey.mockResolvedValue(ownedSecret());
    const f = setup();
    await expect(f.operate(actor, companyId, { ...body(), operation: "disable" })).rejects.toMatchObject({ status: 409 });
    expect(mocks.svc.update).not.toHaveBeenCalled();
  });
  it("requires disable before unbind", async () => {
    mocks.svc.getByKey.mockResolvedValue(ownedSecret());
    const f = setup();
    await expect(f.operate(actor, companyId, { ...body(), operation: "unbind", expectedVersion: 1 })).rejects.toMatchObject({ status: 409 });
  });
  const source = () => ({ id: randomUUID(), kind: "secret", status: "pending", interactionId: null,
    proposedByAgentId: operatorId, originIssueId: issueId, originRunId: runId, proposedKey: "example_staff_token",
    proposedName: "example_staff_token", valueCiphertext: { synthetic: true }, expiresAt: new Date(Date.now() + 60000) });
  it.each([
    { proposedByAgentId: randomUUID() }, { originIssueId: randomUUID() }, { originRunId: randomUUID() },
    { proposedKey: "other" }, { proposedName: "other" }, { status: "approved" },
    { interactionId: randomUUID() }, { valueCiphertext: null }, { expiresAt: new Date(0) },
  ])("rejects an unrelated or unavailable protected proposal: %j", async (change) => {
    const p = { ...source(), ...change };
    const f = setup([[], [], [p]]);
    await expect(f.operate(actor, companyId, { ...body(), operation: "create",
      source: { kind: "proposal", proposalId: p.id } })).rejects.toMatchObject({ status: 403 });
    expect(mocks.provider.resolveVersion).not.toHaveBeenCalled();
  });
  it("consumes protected material and emits only metadata", async () => {
    const p = source(), secret = ownedSecret();
    mocks.svc.create.mockResolvedValue(secret);
    const f = setup([[], [], [p]]);
    const receipt = await f.operate(actor, companyId, { ...body(), operation: "create",
      source: { kind: "proposal", proposalId: p.id } });
    expect(mocks.svc.create).toHaveBeenCalledWith(companyId, expect.objectContaining({ value: "synthetic-protected-value" }), { agentId: operatorId });
    expect(f.writes).toContainEqual(expect.objectContaining({ valueCiphertext: null, status: "approved" }));
    expect(JSON.stringify([receipt, f.writes])).not.toContain("synthetic-protected-value");
  });
  it("revokes old versions on rotation and scrubs the proposal", async () => {
    const p = source(), secret = ownedSecret();
    mocks.svc.getByKey.mockResolvedValue(secret);
    mocks.svc.rotate.mockResolvedValue({ ...secret, latestVersion: 2 });
    const f = setup([[], [], [p], []]);
    const receipt = await f.operate(actor, companyId, { ...body(), operation: "rotate", expectedVersion: 1,
      source: { kind: "proposal", proposalId: p.id } });
    expect(receipt).toMatchObject({ latestVersion: 2 });
    expect(f.writes).toContainEqual(expect.objectContaining({ status: "disabled", revokedAt: expect.any(Date) }));
    expect(f.writes).toContainEqual(expect.objectContaining({ status: "approved", valueCiphertext: null }));
  });
  it("rejects recovery with previously issued material", async () => {
    const p = source(), secret = { ...ownedSecret(), status: "disabled" };
    mocks.svc.getByKey.mockResolvedValue(secret);
    const f = setup([[], [], [p], [{ id: randomUUID() }]]);
    await expect(f.operate(actor, companyId, { ...body(), operation: "recover", expectedVersion: 1,
      source: { kind: "proposal", proposalId: p.id } })).rejects.toMatchObject({ status: 409 });
    expect(mocks.svc.rotate).not.toHaveBeenCalled();
    expect(f.writes).toHaveLength(0);
  });
  it.each([new Error("canary-private-path"), new HttpError(409, "canary-provider-value")])("sanitizes dependency failures including HTTP conflicts", async (error) => {
    mocks.svc.getByKey.mockRejectedValue(error);
    const f = setup([[]]);
    await expect(f.operate(actor, companyId, body())).rejects.toMatchObject({ status: 503,
      message: "Protected production secret operation failed; reconcile the same operation identity" });
  });
  it.each(["POST", "GET", "DELETE", "PATCH"])("keeps route diagnostics private for malformed %s payloads", (method) => {
    const url = `/api/companies/${companyId}/staff-secret-operations`;
    expect(isSecretSensitiveHttpRequest(method, url)).toBe(true);
    expect(secretSensitiveRouteFamily(method, url)).toBe("staff_secret_operations");
  });
  it("serves the operation through the company route", async () => {
    const f = setup();
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor as typeof req.actor; next(); });
    app.use("/api", staffSecretOperationRoutes(f.db));
    app.use((err: HttpError, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(err.status ?? 500).json({ error: err.message }); });
    const response = await request(app).post(`/api/companies/${companyId}/staff-secret-operations`).send(body());
    expect(response.status).toBe(200);
    expect(response.body.status).toBe("absent");
    const denied = await request(app).post(`/api/companies/${randomUUID()}/staff-secret-operations`).send(body());
    expect(denied.status).toBe(403);
  });
});

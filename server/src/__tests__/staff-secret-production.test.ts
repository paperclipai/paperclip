import { createHash, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
const mocks = vi.hoisted(() => ({
  svc: { getByKey: vi.fn(), create: vi.fn(), rotate: vi.fn(), update: vi.fn(), createBinding: vi.fn() },
  provider: { healthCheck: vi.fn(), resolveVersion: vi.fn() },
}));
vi.mock("@paperclipai/db", () => ({ activityLog: {}, agents: {}, approvals: {}, companyMemberships: {}, companySecretBindings: {},
  companySecretProposals: {}, companySecretVersions: {}, heartbeatRuns: {}, issues: {} }));
vi.mock("../services/secrets.js", () => ({ secretService: () => mocks.svc }));
vi.mock("../secrets/local-encrypted-provider.js", () => ({ localEncryptedProvider: mocks.provider }));
import { productionStaffSecretOperations, productionSecretRequestSchema, type ProductionSecretPolicy } from "../services/staff-secret-production.js";

const policy: ProductionSecretPolicy = {
  companyId: randomUUID(), approvalId: randomUUID(), decisionRevision: randomUUID(), operatorAgentId: randomUUID(),
  serviceId: "synthetic-service", alias: "access.SYNTHETIC_TOKEN", targets: { operator: randomUUID() },
  secretKeys: { operator: "synthetic_operator_secret" },
};
const issueId = randomUUID(), runId = randomUUID(), requester = randomUUID();
const actor = { type: "agent", source: "agent_jwt", companyId: policy.companyId, agentId: policy.operatorAgentId, runId, onBehalfOfUserId: requester };
const request = { operationId: randomUUID(), issueId, approvalId: policy.approvalId, operation: "audit", credentialRole: "operator",
  targetAgentId: policy.targets.operator, alias: policy.alias, expectedVersion: 0, expectedBindingId: null };
const target = { id: policy.targets.operator, status: "idle", adapterConfig: { unrelated: "retained" } };
const approval = { status: "approved", decidedByUserId: randomUUID(), payload: {
  proposalDocumentRevisionId: policy.decisionRevision, implementerAgentId: policy.operatorAgentId,
} };
const admission = () => [[approval], [{ status: "idle" }], [{ status: "running", nativeIssueId: issueId, responsibleUserId: requester }],
  [{ assigneeAgentId: actor.agentId, checkoutRunId: runId, responsibleUserId: requester, status: "in_progress" }], [{ status: "active" }], [target]];
function database(rows: unknown[][]) {
  const tx = {
    execute: vi.fn(),
    select: vi.fn(() => {
      const result = rows.shift();
      if (!result) throw new Error("Unexpected database read");
      const q = { from: () => q, where: () => q, for: () => Promise.resolve(result), limit: () => Promise.resolve(result) };
      return q;
    }),
    update: vi.fn(() => ({ set: (value: unknown) => { updates.push(value); return { where: vi.fn() }; } })),
    insert: vi.fn(() => ({ values: (value: unknown) => { receipts.push(value); } })),
    delete: vi.fn(() => ({ where: vi.fn() })),
  };
  const updates: unknown[] = [], receipts: unknown[] = [];
  const db = { transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(tx)) };
  return { db: db as unknown as Db, tx, updates, receipts };
}
function secret(status = "active", latestVersion = 1) {
  return { id: randomUUID(), scope: "company", name: policy.secretKeys.operator, provider: "local_encrypted", status, latestVersion,
    providerMetadata: { productionSecretApprovalId: policy.approvalId, productionSecretTarget: policy.targets.operator,
      productionSecretService: policy.serviceId } };
}
function proposal() {
  return { id: randomUUID(), kind: "secret", status: "pending", interactionId: null, proposedByAgentId: actor.agentId,
    originIssueId: issueId, proposedKey: policy.secretKeys.operator, proposedName: policy.secretKeys.operator,
    valueCiphertext: { ciphertext: "synthetic-encrypted" }, expiresAt: new Date(Date.now() + 60_000) };
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.svc.getByKey.mockResolvedValue(null);
  mocks.provider.healthCheck.mockResolvedValue({ status: "ok" }); mocks.provider.resolveVersion.mockResolvedValue("synthetic-fresh-material");
});
describe("scoped production secret operations", () => {
  it.each([
    { ...actor, type: "board" }, { ...actor, source: "api_key" }, { ...actor, companyId: randomUUID() },
    { ...actor, agentId: randomUUID() }, { ...actor, runId: undefined }, { ...actor, keyScope: { kind: "low_trust" } },
  ])("denies an unauthenticated or out-of-scope actor %# before persistence", async (badActor) => {
    const d = database([]);
    await expect(productionStaffSecretOperations(d.db, policy)(badActor, policy.companyId, request)).rejects.toMatchObject({ status: 403 });
    expect(d.tx.select).not.toHaveBeenCalled();
  });
  it("denies unknown roles, targets and payload overrides", async () => {
    const d = database([]), apply = productionStaffSecretOperations(d.db, policy);
    for (const change of [{ credentialRole: "__proto__" }, { targetAgentId: randomUUID() }, { alias: "access.OTHER" }, { callerPolicy: policy }]) {
      await expect(apply(actor, policy.companyId, { ...request, ...change })).rejects.toMatchObject({ status: expect.any(Number) });
    }
    expect(d.tx.select).not.toHaveBeenCalled();
  });
  it("validates and snapshots the trusted policy", () => {
    const d = database([]);
    expect(() => productionStaffSecretOperations(d.db, { ...policy, secretKeys: {} })).toThrow();
    expect(() => productionStaffSecretOperations(d.db, { ...policy, targets: {} })).toThrow();
  });
  it("returns an audited metadata-only result for an absent slot", async () => {
    const d = database([...admission(), [], []]);
    const result = await productionStaffSecretOperations(d.db, policy)(actor, policy.companyId, request);
    expect(result).toMatchObject({ status: "absent", latestVersion: 0, secretId: null });
    expect(d.receipts).toHaveLength(1); expect(mocks.provider.resolveVersion).not.toHaveBeenCalled();
    expect(JSON.stringify(d.receipts).includes("synthetic-encrypted")).toBe(false);
  });
  it("checks current approval and active ownership before replay", async () => {
    const rows = admission(); rows[0] = [{ ...approval, payload: { ...approval.payload, proposalDocumentRevisionId: randomUUID() } }];
    const d = database(rows);
    await expect(productionStaffSecretOperations(d.db, policy)(actor, policy.companyId, request)).rejects.toMatchObject({ status: 403 });
    expect(d.tx.select).toHaveBeenCalledTimes(1);
    const revoked = admission(); revoked[2] = [{ status: "cancelled" }];
    const e = database(revoked);
    await expect(productionStaffSecretOperations(e.db, policy)(actor, policy.companyId, request)).rejects.toMatchObject({ status: 403 });
    expect(e.receipts).toHaveLength(0);
  });
  it.each(["foreign-task", "missing-requester", "changed-requester", "revoked-membership", "stale-jwt-requester"])("denies %s proof before replay or secret reads", async (kind) => {
    const rows = admission();
    let principal = actor;
    if (kind === "foreign-task") rows[2] = [{ status: "running", nativeIssueId: randomUUID(), responsibleUserId: requester }];
    if (kind === "missing-requester") rows[2] = [{ status: "running", nativeIssueId: issueId, responsibleUserId: null }];
    if (kind === "changed-requester") rows[3] = [{ assigneeAgentId: actor.agentId, checkoutRunId: runId, status: "in_progress", responsibleUserId: randomUUID() }];
    if (kind === "revoked-membership") rows[4] = [];
    if (kind === "stale-jwt-requester") principal = { ...actor, onBehalfOfUserId: randomUUID() };
    const d = database(rows);
    await expect(productionStaffSecretOperations(d.db, policy)(principal, policy.companyId, request)).rejects.toMatchObject({ status: 403 });
    expect(mocks.svc.getByKey).not.toHaveBeenCalled(); expect(d.receipts).toHaveLength(0);
  });
  it("replays only an exact same-actor request after reauthorization", async () => {
    const parsed = productionSecretRequestSchema(policy).parse(request);
    const requestHash = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
    const prior = { actorId: actor.agentId, details: { requestHash, result: { marker: "metadata-only" } } };
    const d = database([...admission(), [prior]]);
    expect(await productionStaffSecretOperations(d.db, policy)(actor, policy.companyId, request)).toEqual(prior.details.result);
    const e = database([...admission(), [{ ...prior, actorId: randomUUID() }]]);
    await expect(productionStaffSecretOperations(e.db, policy)(actor, policy.companyId, request)).rejects.toMatchObject({ status: 409 });
  });
  it("creates from an own encrypted proposal, revokes old versions and scrubs the proposal", async () => {
    const source = proposal(), created = secret();
    mocks.svc.create.mockResolvedValue(created);
    const d = database([...admission(), [], [], [source]]);
    const result = await productionStaffSecretOperations(d.db, policy)(actor, policy.companyId,
      { ...request, operation: "create", source: { kind: "proposal", proposalId: source.id } });
    expect(result).toMatchObject({ secretId: created.id, latestVersion: 1 });
    expect(d.updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "disabled", revokedAt: expect.any(Date) }),
      expect.objectContaining({ status: "approved", valueCiphertext: null, ciphertextScrubbedAt: expect.any(Date) }),
    ]));
    expect(JSON.stringify(result).includes("synthetic-fresh-material")).toBe(false);
    expect(JSON.stringify(d.receipts).includes("synthetic-fresh-material")).toBe(false);
  });
  it("rejects foreign proposal material before resolution", async () => {
    const source = { ...proposal(), proposedByAgentId: randomUUID() };
    const d = database([...admission(), [], [], [source]]);
    await expect(productionStaffSecretOperations(d.db, policy)(actor, policy.companyId,
      { ...request, operation: "create", source: { kind: "proposal", proposalId: source.id } })).rejects.toMatchObject({ status: 403 });
    expect(mocks.provider.resolveVersion).not.toHaveBeenCalled();
  });
  it("rejects stale revisions and previously issued material", async () => {
    const old = secret(); mocks.svc.getByKey.mockResolvedValue(old);
    const d = database([...admission(), [], []]);
    await expect(productionStaffSecretOperations(d.db, policy)(actor, policy.companyId,
      { ...request, operation: "disable" })).rejects.toMatchObject({ status: 409 });
    const source = proposal(), e = database([...admission(), [], [], [source], [{ id: randomUUID() }]]);
    await expect(productionStaffSecretOperations(e.db, policy)(actor, policy.companyId,
      { ...request, operation: "rotate", expectedVersion: 1, source: { kind: "proposal", proposalId: source.id } })).rejects.toMatchObject({ status: 409 });
    expect(mocks.svc.rotate).not.toHaveBeenCalled();
  });
  it("binds only the admitted slot and preserves unrelated adapter configuration", async () => {
    const old = secret(); mocks.svc.getByKey.mockResolvedValue(old); mocks.svc.createBinding.mockResolvedValue({ id: randomUUID() });
    const d = database([...admission(), [], []]);
    await productionStaffSecretOperations(d.db, policy)(actor, policy.companyId, { ...request, operation: "bind", expectedVersion: 1 });
    expect(d.updates).toEqual([expect.objectContaining({ adapterConfig: { unrelated: "retained", [policy.alias]: {
      type: "secret_ref", secretId: old.id, version: "latest",
    } } })]);
  });
  it("recovery issues a fresh version instead of reactivating an old token", async () => {
    const old = secret("disabled"), fresh = { ...old, status: "active", latestVersion: 2 }, source = proposal();
    mocks.svc.getByKey.mockResolvedValue(old); mocks.svc.rotate.mockResolvedValue(fresh);
    const d = database([...admission(), [], [], [source], []]);
    const result = await productionStaffSecretOperations(d.db, policy)(actor, policy.companyId, {
      ...request, operation: "recover", expectedVersion: 1, source: { kind: "proposal", proposalId: source.id },
    });
    expect(result).toMatchObject({ latestVersion: 2, status: "active" });
    expect(mocks.svc.rotate).toHaveBeenCalledWith(old.id, { value: "synthetic-fresh-material", expectedLatestVersion: 1 }, { agentId: actor.agentId });
  });
  it("suppresses provider and database diagnostic material", async () => {
    const source = proposal(), d = database([...admission(), [], [], [source]]);
    mocks.provider.resolveVersion.mockRejectedValue(new Error("synthetic-private-diagnostic"));
    await expect(productionStaffSecretOperations(d.db, policy)(actor, policy.companyId, {
      ...request, operation: "create", source: { kind: "proposal", proposalId: source.id },
    })).rejects.toMatchObject({ status: 503, message: "Protected production secret operation failed; reconcile the same operation identity" });
    expect(d.receipts).toHaveLength(0); expect(mocks.svc.create).not.toHaveBeenCalled();
  });
});

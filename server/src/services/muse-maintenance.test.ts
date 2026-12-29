import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { startMuseMaintenance } from "./muse-maintenance.js";

const mocks = vi.hoisted(() => ({
  pending: vi.fn(), verify: vi.fn(), enabled: vi.fn(), inspect: vi.fn(), receiverStart: vi.fn(),
}));
vi.mock("../services/muse-runner-broker.js", () => ({ museRunnerBroker: () => ({ verify: mocks.verify,
  endQualification: vi.fn(), revokeOAuthGrant: vi.fn(), reconcileTerminalAssignments: vi.fn() }) }));
vi.mock("./muse-receiver.js", () => ({ museReceiver: () => ({ start: mocks.receiverStart, stop: vi.fn() }) }));
vi.mock("./muse-identity.js", () => ({ museIdentity: () => ({ enabled: mocks.enabled }), inspectMuseConnectionCredential: mocks.inspect }));
vi.mock("../modules/external-agents/index.js", () => ({ pendingMuseContactVerifications: mocks.pending,
  parseMuseVerificationHint: vi.fn(), pendingMuseTerminalBindings: vi.fn().mockResolvedValue([]) }));
vi.mock("../modules/agent-lifecycle/index.js", () => ({ canConfigureAgentConnection: () => true }));
vi.mock("../middleware/logger.js", () => ({ logger: { warn: vi.fn() } }));

function testDatabase(): Db {
  const chain = {
    from: vi.fn(), where: vi.fn(), orderBy: vi.fn(), limit: vi.fn().mockResolvedValue([]),
  };
  chain.from.mockReturnValue(chain); chain.where.mockReturnValue(chain); chain.orderBy.mockReturnValue(chain);
  return {
    select: vi.fn(() => chain),
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) })),
  } as unknown as Db;
}

function candidate() {
  return { binding: { id: "binding-1", generation: 3, companyId: "company-1", agentId: "agent-1", operatorId: "user-1", revision: 7,
    pairedAt: new Date(), receiverContactAt: new Date(), qualificationExpiresAt: null, revokedAt: null, grantId: null },
    agent: { status: "active", lifecycleState: "ready" } };
}

type MaintenanceTask = { run: (signal: AbortSignal) => Promise<unknown>; nextRunAt?: () => number | null };

async function workerFor(db: Db) {
  let task: MaintenanceTask | undefined;
  const coordinator = { register: vi.fn((_queue: string, value: MaintenanceTask) => {
    task = value; return { ready: Promise.resolve() };
  }) };
  const maintenance = startMuseMaintenance(db, coordinator as never);
  await maintenance.ready;
  return { task: task!, maintenance };
}

describe("Muse contact verification maintenance", () => {
  it("treats a stale 409 as settled when the exact binding generation is no longer pending", async () => {
    vi.clearAllMocks();
    mocks.enabled.mockResolvedValue(true);
    mocks.inspect.mockResolvedValue({ state: "active" });
    mocks.receiverStart.mockReturnValue(undefined);
    mocks.verify.mockRejectedValue(conflict("Pair Muse and detect the receiver before verifying."));
    mocks.pending.mockImplementation(async (_db, scope) => scope ? [] : [candidate()]);
    const db = testDatabase();
    const { task } = await workerFor(db);

    await expect(task.run(new AbortController().signal)).resolves.toBeUndefined();
    expect(mocks.verify).toHaveBeenCalledWith("company-1", "agent-1", {
      bindingId: "binding-1", generation: 3, expectedRevision: 7,
    });
    expect(mocks.pending).toHaveBeenCalledWith(db, {
      companyId: "company-1", bindingId: "binding-1", generation: 3,
    });
  });

  it("keeps retrying a 409 when that exact binding generation still needs verification", async () => {
    vi.clearAllMocks();
    mocks.enabled.mockResolvedValue(true);
    mocks.inspect.mockResolvedValue({ state: "active" });
    mocks.receiverStart.mockReturnValue(undefined);
    mocks.verify.mockRejectedValue(conflict("Pair Muse and detect the receiver before verifying."));
    mocks.pending.mockResolvedValue([candidate()]);
    const { task } = await workerFor(testDatabase());

    await expect(task.run(new AbortController().signal)).rejects.toThrow("Muse maintenance has unfinished recovery");
    expect(mocks.pending).toHaveBeenCalledTimes(2);
    expect(task.nextRunAt?.()).not.toBeNull();
  });
});

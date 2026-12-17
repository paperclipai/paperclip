import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  issues,
  issueAttachments,
  recordAttachments,
  recordDatabasePermissions,
  runnerApiResponseReservations,
} from "@paperclipai/db";

const mockDecide = vi.hoisted(() => vi.fn());
const mockCanActorReadHeartbeatRun = vi.hoisted(() => vi.fn());
const mockResolveRecordServiceActor = vi.hoisted(() => vi.fn());
const mockEvaluateEffectivePermissions = vi.hoisted(() => vi.fn());

vi.mock("../services/authorization.js", () => ({
  authorizationService: () => ({
    decide: mockDecide,
  }),
}));

vi.mock("../services/heartbeat-run-privacy.js", () => ({
  canActorReadHeartbeatRun: mockCanActorReadHeartbeatRun,
}));

vi.mock("../services/records/common.js", () => ({
  evaluateEffectivePermissions: mockEvaluateEffectivePermissions,
  resolveRecordServiceActorFromAuthorizationActor: mockResolveRecordServiceActor,
  toAuthorizationActorForRecords: vi.fn((actor: unknown) => actor),
}));

import { canActorReadAssetContent } from "../services/asset-content-access.js";

function createBarrier(expectedCount: number) {
  let arrived = 0;
  let maxConcurrent = 0;
  let inFlight = 0;
  const waiters: Array<() => void> = [];

  return {
    get maxConcurrent() {
      return maxConcurrent;
    },
    async enter<T>(value: T): Promise<T> {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      arrived += 1;
      if (arrived >= expectedCount) {
        for (const release of waiters.splice(0)) release();
      } else {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(
              new Error(
                `Expected ${expectedCount} concurrent calls, but only ${arrived} arrived (sequential await detected)`,
              ),
            );
          }, 100);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      inFlight -= 1;
      return value;
    },
  };
}

function createFakeDb(resolver: (table: unknown) => Promise<unknown[]>) {
  const select = vi.fn(() => {
    let table: unknown = null;
    const chain: Record<string, unknown> = {
      from(t: unknown) {
        table = t;
        return chain;
      },
      leftJoin() {
        return chain;
      },
      where() {
        return chain;
      },
      limit() {
        return chain;
      },
      then(onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        return resolver(table).then(onFulfilled, onRejected);
      },
    };
    return chain;
  });
  return { select } as any;
}

const ISSUE_A = "11111111-1111-4111-8111-111111111111";
const ISSUE_B = "22222222-2222-4222-8222-222222222222";
const ISSUE_C = "33333333-3333-4333-8333-333333333333";

const boardActor = {
  type: "board" as const,
  userId: "user-1",
  companyIds: ["company-1"],
  source: "session" as const,
  isInstanceAdmin: false,
};

describe("canActorReadAssetContent concurrency and ACL parity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDecide.mockResolvedValue({ allowed: true });
    mockCanActorReadHeartbeatRun.mockResolvedValue(true);
    mockResolveRecordServiceActor.mockResolvedValue({
      actorType: "user",
      actorId: "user-1",
      userId: "user-1",
      agentId: null,
    });
    mockEvaluateEffectivePermissions.mockReturnValue({ read: true });
  });

  it("parallelizes independent DB lookups and deduplicates + parallelizes issue:read access.decide checks", async () => {
    const dbBarrier = createBarrier(4);
    const decideBarrier = createBarrier(3);

    const db = createFakeDb(async (table) => {
      if (table === issues) return dbBarrier.enter([{ id: ISSUE_A }]);
      if (table === runnerApiResponseReservations) return dbBarrier.enter([]);
      if (table === issueAttachments) {
        // ISSUE_A duplicates sourceIssueId; ISSUE_B and ISSUE_C are distinct attachments.
        return dbBarrier.enter([{ issueId: ISSUE_A }, { issueId: ISSUE_B }, { issueId: ISSUE_C }]);
      }
      if (table === recordAttachments) return dbBarrier.enter([]);
      return [];
    });

    mockDecide.mockImplementation(async (input: { action: string }) => {
      if (input.action === "company_scope:read") return { allowed: true };
      if (input.action === "issue:read") return decideBarrier.enter({ allowed: true });
      return { allowed: true };
    });

    const allowed = await canActorReadAssetContent(db, boardActor, {
      id: "asset-1",
      companyId: "company-1",
      objectKey: `company-1/assets/issues/${ISSUE_A}/screenshot.png`,
      createdByAgentId: null,
      createdByUserId: "user-1",
    });

    expect(allowed).toBe(true);
    expect(dbBarrier.maxConcurrent).toBe(4);
    expect(decideBarrier.maxConcurrent).toBe(3);
    // 1 company_scope:read + 3 deduplicated issue:read calls (ISSUE_A not checked twice).
    expect(mockDecide).toHaveBeenCalledTimes(4);
  });

  it("fails closed on cross-company agent or denied board company_scope:read without running DB lookups", async () => {
    const db = createFakeDb(async () => []);

    const crossCompanyAgent = await canActorReadAssetContent(
      db,
      { type: "agent", companyId: "company-2", agentId: "agent-1" },
      {
        id: "asset-1",
        companyId: "company-1",
        objectKey: "company-1/assets/general/pic.png",
        createdByAgentId: null,
        createdByUserId: "user-1",
      },
    );
    expect(crossCompanyAgent).toBe(false);
    expect(db.select).not.toHaveBeenCalled();

    mockDecide.mockResolvedValueOnce({ allowed: false });
    const deniedBoard = await canActorReadAssetContent(db, boardActor, {
      id: "asset-1",
      companyId: "company-1",
      objectKey: "company-1/assets/general/pic.png",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(deniedBoard).toBe(false);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("denies when any attached issue fails issue:read, when namespace is cases, or when record permissions deny", async () => {
    const dbDeniedIssue = createFakeDb(async (table) => {
      if (table === issueAttachments) return [{ issueId: ISSUE_A }, { issueId: ISSUE_B }];
      return [];
    });
    mockDecide.mockImplementation(async (input: { action: string; resource?: { issueId?: string } }) => {
      if (input.action === "company_scope:read") return { allowed: true };
      return { allowed: input.resource?.issueId !== ISSUE_B };
    });

    const deniedAttachment = await canActorReadAssetContent(dbDeniedIssue, boardActor, {
      id: "asset-2",
      companyId: "company-1",
      objectKey: "company-1/assets/general/pic.png",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(deniedAttachment).toBe(false);

    const dbCases = createFakeDb(async () => []);
    const deniedCase = await canActorReadAssetContent(dbCases, boardActor, {
      id: "asset-3",
      companyId: "company-1",
      objectKey: "company-1/assets/cases/case-1/doc.png",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(deniedCase).toBe(false);
    expect(dbCases.select).not.toHaveBeenCalled();

    const dbRecord = createFakeDb(async (table) => {
      if (table === recordAttachments) return [{ database: { id: "db-1" } }];
      if (table === recordDatabasePermissions) return [];
      return [];
    });
    mockEvaluateEffectivePermissions.mockReturnValueOnce({ read: false });
    const deniedRecord = await canActorReadAssetContent(dbRecord, boardActor, {
      id: "asset-4",
      companyId: "company-1",
      objectKey: "company-1/assets/records/rec-1/img.png",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(deniedRecord).toBe(false);
  });

  it("parallelizes heartbeat-run privacy checks for owned captures and denies on privacy failure, missing run, or wrong owner", async () => {
    const run1 = { id: "run-1", agentId: "agent-1", responsibleUserId: "user-1" };
    const run2 = { id: "run-2", agentId: "agent-2", responsibleUserId: "user-1" };

    // 1. Owned captures run canActorReadHeartbeatRun concurrently and allow when all pass.
    const captureBarrier = createBarrier(2);
    mockCanActorReadHeartbeatRun.mockImplementation(async () => captureBarrier.enter(true));
    const dbOwned = createFakeDb(async (table) => {
      if (table === runnerApiResponseReservations) return [{ run: run1 }, { run: run2 }];
      return [];
    });
    const allowed = await canActorReadAssetContent(dbOwned, boardActor, {
      id: "asset-cap-ok",
      companyId: "company-1",
      objectKey: "company-1/assets/runner-api/capture.json",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(allowed).toBe(true);
    expect(captureBarrier.maxConcurrent).toBe(2);
    expect(mockCanActorReadHeartbeatRun).toHaveBeenCalledTimes(2);

    // 2. Owned capture whose heartbeat-run privacy check returns false denies access.
    mockCanActorReadHeartbeatRun.mockReset();
    mockCanActorReadHeartbeatRun.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const deniedPrivacy = await canActorReadAssetContent(dbOwned, boardActor, {
      id: "asset-cap-deny",
      companyId: "company-1",
      objectKey: "company-1/assets/runner-api/capture.json",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(deniedPrivacy).toBe(false);

    // 3. Missing joined run fails closed without calling canActorReadHeartbeatRun.
    mockCanActorReadHeartbeatRun.mockReset();
    const dbMissingRun = createFakeDb(async (table) => {
      if (table === runnerApiResponseReservations) return [{ run: null }];
      return [];
    });
    const deniedMissing = await canActorReadAssetContent(dbMissingRun, boardActor, {
      id: "asset-cap-missing",
      companyId: "company-1",
      objectKey: "company-1/assets/runner-api/capture.json",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(deniedMissing).toBe(false);
    expect(mockCanActorReadHeartbeatRun).not.toHaveBeenCalled();

    // 4. Wrong owner (different responsibleUserId for non-admin board actor) fails closed.
    const dbWrongOwner = createFakeDb(async (table) => {
      if (table === runnerApiResponseReservations) {
        return [{ run: { id: "run-other", agentId: "agent-1", responsibleUserId: "user-other" } }];
      }
      return [];
    });
    const deniedOwner = await canActorReadAssetContent(dbWrongOwner, boardActor, {
      id: "asset-cap-owner",
      companyId: "company-1",
      objectKey: "company-1/assets/runner-api/capture.json",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(deniedOwner).toBe(false);
    expect(mockCanActorReadHeartbeatRun).not.toHaveBeenCalled();
  });
});

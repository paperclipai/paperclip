import { describe, expect, it, vi } from "vitest";
import type { ChatEndpoint } from "@paperclipai/shared";
import type { Db } from "@paperclipai/db";

const activityMocks = vi.hoisted(() => ({
  logActivity: vi.fn(async (_db, _input, postCommitPublications?: unknown[]) => {
    const publication = { companyId: "company-1", payload: { action: "chat.setup_completed" }, pluginEvent: null };
    postCommitPublications?.push(publication);
    return { id: "activity-1" };
  }),
  publishActivity: vi.fn(),
}));

const notificationMocks = vi.hoisted(() => ({
  notifyChatEndpointWork: vi.fn(async () => {}),
  notifyChatConnectionHealth: vi.fn(async () => {}),
}));

vi.mock("../activity-log.js", () => ({
  logActivity: activityMocks.logActivity,
  publishActivity: activityMocks.publishActivity,
}));

vi.mock("../chat-work-notifications.js", () => ({
  notifyChatEndpointWork: notificationMocks.notifyChatEndpointWork,
}));

vi.mock("./connection-health-notifications.js", () => ({
  notifyChatConnectionHealth: notificationMocks.notifyChatConnectionHealth,
}));

import { createSetupProbes } from "./setup-probes.js";

function makeRecord() {
  return {
    endpoint: {
      id: "endpoint-1",
      companyId: "company-1",
      connectionId: "connection-1",
      provider: "slack" as const,
      status: "verifying" as const,
      providerAccountId: "T123",
      assignedAgentId: "agent-1",
      activatedAt: null,
      setup: {
        step: "test" as const,
        testStartedAt: "2026-12-05T16:33:32.685Z",
        webhookVerifiedAt: "2026-12-05T16:33:29.888Z",
        runtimeGeneration: 2,
      },
    },
  };
}

function makeFakeDb(
  onEndpointUpdate: (attempt: number) => Promise<Array<{ id: string }>>,
  onCommit?: (attempt: number) => Promise<void>,
) {
  let attempt = 0;
  return {
    transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      attempt += 1;
      const currentAttempt = attempt;
      let updateCall = 0;
      const tx = {
        select: () => ({
          from: () => ({
            where: () => ({
              for: () => Promise.resolve([{ id: "endpoint-1" }]),
              limit: () => Promise.resolve([{ principalId: "principal-1" }]),
            }),
          }),
        }),
        update: () => {
          updateCall += 1;
          const callIndex = updateCall;
          return {
            set: () => ({
              where: () => {
                if (callIndex === 1) {
                  return { returning: () => onEndpointUpdate(currentAttempt) };
                }
                return Promise.resolve([]);
              },
            }),
          };
        },
      };
      const result = await callback(tx);
      await onCommit?.(currentAttempt);
      return result;
    }),
  } as unknown as Db;
}

describe("createSetupProbes.test (finishSlackSetup)", () => {
  it("retries a transient PostgreSQL 40P01 deadlock during activation and publishes activity once after commit", async () => {
    vi.clearAllMocks();
    const record = makeRecord();
    const publishedDuringCommit: number[] = [];
    const db = makeFakeDb(
      async (attempt) => {
        if (attempt === 1) {
          throw Object.assign(new Error("Failed query: update chat_endpoints"), {
            cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }),
          });
        }
        return [{ id: "endpoint-1" }];
      },
      async (attempt) => {
        // Record whether publishActivity was prematurely invoked before commit settles.
        publishedDuringCommit.push(activityMocks.publishActivity.mock.calls.length);
        if (attempt === 2) {
          // Simulate a serialization/deadlock failure at COMMIT after logActivity already ran.
          throw Object.assign(new Error("could not serialize access"), {
            cause: Object.assign(new Error("serialization failure"), { code: "40001" }),
          });
        }
      },
    );
    const assertOwned = vi.fn(async () => {});
    const probes = createSetupProbes(db, {
      endpointRecord: vi.fn(async () => record as never),
      withCredentialMutationLease: (async (_endpoint: unknown, mutation: (lease: { assertOwned: () => Promise<void> }) => Promise<unknown>) => mutation({ assertOwned })) as never,
      fetchImpl: fetch,
      findAuthorizedIdentityLink: vi.fn(async () => ({ id: "link-1" })),
      runtimeGeneration: (setup) => Number((setup as { runtimeGeneration?: number }).runtimeGeneration ?? 0),
      lockCurrentPrincipalAuthorization: vi.fn(async () => ({ allowed: true })),
      get: vi.fn(async () => ({ id: "endpoint-1", status: "active" }) as unknown as ChatEndpoint),
    });

    const result = await probes.test("endpoint-1", { optionalSlackTestForUser: "user-1" });

    expect(result).toMatchObject({ id: "endpoint-1", status: "active" });
    expect((db.transaction as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(3);
    // Attempt 1 failed before logActivity; attempts 2 and 3 ran logActivity,
    // but attempt 2 rolled back at commit and must not have published anything.
    expect(activityMocks.logActivity).toHaveBeenCalledTimes(2);
    expect(publishedDuringCommit).toEqual([0, 0]);
    expect(activityMocks.publishActivity).toHaveBeenCalledTimes(1);
  });

  it("does not retry non-transient errors", async () => {
    vi.clearAllMocks();
    const record = makeRecord();
    const db = makeFakeDb(async () => {
      throw Object.assign(new Error("syntax error"), { cause: { code: "42601" } });
    });
    const probes = createSetupProbes(db, {
      endpointRecord: vi.fn(async () => record as never),
      withCredentialMutationLease: (async (_endpoint: unknown, mutation: (lease: { assertOwned: () => Promise<void> }) => Promise<unknown>) => mutation({ assertOwned: vi.fn(async () => {}) })) as never,
      fetchImpl: fetch,
      findAuthorizedIdentityLink: vi.fn(async () => ({ id: "link-1" })),
      runtimeGeneration: (setup) => Number((setup as { runtimeGeneration?: number }).runtimeGeneration ?? 0),
      lockCurrentPrincipalAuthorization: vi.fn(async () => ({ allowed: true })),
      get: vi.fn(async () => ({ id: "endpoint-1", status: "active" }) as unknown as ChatEndpoint),
    });

    await expect(probes.test("endpoint-1", { optionalSlackTestForUser: "user-1" })).rejects.toThrow("syntax error");
    expect((db.transaction as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect(activityMocks.publishActivity).not.toHaveBeenCalled();
  });
});

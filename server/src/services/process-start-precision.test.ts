import type { Db } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentExecutionStopBlocker } from "./agent-execution-stop.js";
import { getConversationOwnershipBlocker } from "./conversation-continuation.js";
import { readProcessStartedAt } from "./hot-restart.js";

vi.mock("./hot-restart.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./hot-restart.js")>(),
  readProcessStartedAt: vi.fn(),
}));

const run = {
  id: "run",
  agentId: "agent",
  status: "succeeded",
  processPid: 42,
  processGroupId: null,
  processStartedAt: new Date("2040-06-04T12:00:07.999Z"),
  resultJson: null,
  controllerLeaseExpiresAt: null,
};

function mockLiveProcess(observed: string | null) {
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    expect(pid).toBe(run.processPid);
    expect(signal).toBe(0);
    return true;
  });
  vi.mocked(readProcessStartedAt).mockResolvedValue(observed);
}

function stopDb(rows: unknown[][]) {
  const from = () => ({ where: () => rows.shift() });
  return {
    select: () => ({ from }),
    update: () => ({
      set: () => ({ where: () => ({ returning: () => [{ runId: run.id }] }) }),
    }),
  } as unknown as Db;
}

function continuationDb() {
  return {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => ({ as: () => ({ present: null }) }) }),
        leftJoinLateral: () => ({
          where: () => [{ ...run, issueId: "issue", claimedAdapterType: "codex_local", activeLease: false }],
        }),
      }),
    }),
  } as unknown as Db;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readProcessStartedAt).mockReset();
});

describe("start time evidence in stop and continuation", () => {
  const cases = [
    ["a sub-second difference", "2040-06-04T12:00:07.000Z", true],
    ["a full-second difference", "2040-06-04T12:00:06.999Z", false],
    ["an unavailable observation", null, true],
    ["an invalid observation", "unknown", true],
  ] as const;

  it.each(cases)("uses %s as stop evidence", async (_name, observed, held) => {
    mockLiveProcess(observed);
    const blocker = await agentExecutionStopBlocker(stopDb([[run], [], [], []]), [run.agentId]);
    expect(blocker).toBe(held ? "run_process_alive" : null);
  });

  it.each(cases)("uses %s as continuation evidence", async (_name, observed, held) => {
    mockLiveProcess(observed);
    const continuation = await getConversationOwnershipBlocker(continuationDb(), "company", "issue");
    if (held) expect(continuation).toMatchObject({ cause: "execution_owner_active", runId: run.id });
    else expect(continuation).toBeNull();
  });

  it("keeps a cancelled run's coordinator when the start difference is ambiguous", async () => {
    mockLiveProcess("2040-06-04T12:00:07.000Z");
    const coordinator = {
      runId: run.id,
      leaseOwner: "owner",
      leaseExpiresAt: new Date(0),
      controllerPid: run.processPid,
      controllerProcessStartedAt: run.processStartedAt,
    };
    const db = stopDb([[{ ...run, status: "cancelled" }], [], [], [coordinator]]);
    expect(await agentExecutionStopBlocker(db, [run.agentId])).toBe("native_controller_alive");
  });
});

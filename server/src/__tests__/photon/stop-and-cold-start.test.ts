import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { linearControlCommand } from "../../services/chat-channels/inbound/surfaces.js";
import { hasActivePhotonConversationWork } from "../../services/chat-channels/imessage-photon/runtime-callbacks.js";
import { stopActiveConversationWork } from "../../services/chat-channels/imessage-photon/stop.js";

function makeSequentialSelectDb(results: Array<Array<{ id: string }>>) {
  let index = 0;
  return {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: async () => results[index++] ?? [],
          }),
        }),
      }),
    }),
  } as unknown as Db;
}

describe("iMessage Photon /stop interrupt and cold-start typing", () => {
  it("parses /stop alongside /status, /new, and /close in linearControlCommand", () => {
    expect(linearControlCommand("/stop")).toBe("stop");
    expect(linearControlCommand("  /STOP@Codie  ")).toBe("stop");
    expect(linearControlCommand("/status")).toBe("status");
    expect(linearControlCommand("/new")).toBe("new");
    expect(linearControlCommand("/close")).toBe("close");
    expect(linearControlCommand("/stop now")).toBeNull();
  });

  it("cancels active runs via heartbeat.cancelRun and cancels queued wakeups in stopActiveConversationWork", async () => {
    const cancelRun = vi.fn().mockResolvedValue(undefined);
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => [{ id: "run-1" }, { id: "run-2" }],
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ id: "wake-1" }],
          }),
        }),
      }),
    } as unknown as Db;

    const result = await stopActiveConversationWork(fakeDb, {
      companyId: "co-1",
      issueId: "iss-1",
      assignedAgentId: "agent-1",
      reason: "Stopped from iMessage",
      heartbeat: { cancelRun },
    });

    expect(cancelRun).toHaveBeenCalledTimes(2);
    expect(cancelRun).toHaveBeenNthCalledWith(1, "run-1", "Stopped from iMessage", {
      errorCode: "cancelled",
    });
    expect(cancelRun).toHaveBeenNthCalledWith(2, "run-2", "Stopped from iMessage", {
      errorCode: "cancelled",
    });
    expect(result).toEqual({ stoppedRuns: 2, cancelledWakeups: 1 });
  });

  it("keeps Photon typing active during cold-start wakeups and pending inbound_wakeup actions", async () => {
    const baseInput = {
      companyId: "co-1",
      endpointId: "ep-1",
      assignedAgentId: "agent-1",
      externalThreadId: "imessage-photon:line:d:chat",
    };

    expect(
      await hasActivePhotonConversationWork(
        makeSequentialSelectDb([[{ id: "run-1" }]]),
        baseInput,
      ),
    ).toBe(true);

    expect(
      await hasActivePhotonConversationWork(
        makeSequentialSelectDb([[], [{ id: "wake-1" }]]),
        baseInput,
      ),
    ).toBe(true);

    expect(
      await hasActivePhotonConversationWork(
        makeSequentialSelectDb([[], [], [{ id: "action-1" }]]),
        baseInput,
      ),
    ).toBe(true);

    expect(
      await hasActivePhotonConversationWork(
        makeSequentialSelectDb([[], [], []]),
        baseInput,
      ),
    ).toBe(false);
  });
});

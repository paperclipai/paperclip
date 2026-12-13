import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { linearControlCommand } from "../../services/chat-channels/inbound/surfaces.js";
import { hasActivePhotonConversationWork } from "../../services/chat-channels/imessage-photon/runtime-callbacks.js";
import { stopActiveConversationWork } from "../../services/chat-channels/inbound/stop.js";
import { telegramInboundControls } from "../../services/chat-channels/telegram/commands.js";
import { formatPhotonPlainText } from "../../services/photon/adapter.js";
import { buildPaperclipTaskMarkdown } from "../../services/heartbeat/task-markdown.js";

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

function makeStopDb(input: {
  issue?: Record<string, unknown> | null;
  privacyAllowed?: boolean;
  inboundCancelled?: Array<{ id: string }>;
  wakeupsCancelled?: Array<{ id: string }>;
  activeRuns?: Array<{ id: string }>;
}) {
  let selectIndex = 0;
  let updateIndex = 0;
  const selectResults = [
    [{ id: "conv-1", issueId: "iss-1" }],
    input.issue === null
      ? []
      : [
          input.issue ?? {
            id: "iss-1",
            companyId: "co-1",
            visibility: "company",
            createdByUserId: "user-1",
            assigneeUserId: null,
          },
        ],
    input.privacyAllowed === false ? [] : [{ id: "iss-1" }],
    input.activeRuns ?? [],
  ];
  const updateResults = [
    input.inboundCancelled ?? [],
    input.wakeupsCancelled ?? [],
  ];
  const tx = {
    select: () => ({
      from: () => ({
        where: () => {
          const rows = selectResults[selectIndex++] ?? [];
          return {
            for: async () => rows,
            limit: async () => rows,
            then: (resolve: (v: unknown) => unknown) => Promise.resolve(resolve(rows)),
          };
        },
      }),
    }),
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () => updateResults[updateIndex++] ?? [],
        }),
      }),
    }),
  };
  return {
    transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
  } as unknown as Db;
}

const baseEndpoint = {
  id: "ep-1",
  companyId: "co-1",
  assignedAgentId: "agent-1",
  provider: "imessage-photon",
} as never;

describe("iMessage Photon /stop interrupt and cold-start typing", () => {
  it("parses /stop in linearControlCommand and telegramInboundControls without triggering unknown guidance", () => {
    expect(linearControlCommand("/stop")).toBe("stop");
    expect(linearControlCommand("  /STOP@Codie  ")).toBe("stop");
    expect(linearControlCommand("/status")).toBe("status");
    expect(linearControlCommand("/new")).toBe("new");
    expect(linearControlCommand("/close")).toBe("close");
    expect(linearControlCommand("/stop now")).toBeNull();

    expect(telegramInboundControls("/stop", "direct_message")).toEqual({
      controlCommand: "stop",
      guidanceCommand: null,
      isForumTopic: false,
      bypassesControlChronology: true,
    });
  });

  it("denies /stop for unlinked guests without cancelling any work", async () => {
    const cancelRun = vi.fn().mockResolvedValue(undefined);
    const db = makeStopDb({
      inboundCancelled: [{ id: "act-1" }],
      wakeupsCancelled: [{ id: "wake-1" }],
      activeRuns: [{ id: "run-1" }],
    });

    const result = await stopActiveConversationWork(db, {
      endpoint: baseEndpoint,
      conversationId: "conv-1",
      issueId: "iss-1",
      principalId: "pr-guest",
      lockCurrentPrincipalAuthorization: async () => ({
        allowed: true,
        userId: null,
      }),
      heartbeat: { cancelRun },
    });

    expect(result).toEqual({
      authorized: false,
      stoppedRuns: 0,
      cancelledWakeups: 0,
      cancelledInboundActions: 0,
    });
    expect(cancelRun).not.toHaveBeenCalled();
  });

  it("denies /stop for a linked user who cannot access a private task", async () => {
    const cancelRun = vi.fn().mockResolvedValue(undefined);
    const db = makeStopDb({
      issue: {
        id: "iss-1",
        companyId: "co-1",
        visibility: "private",
        createdByUserId: "user-owner",
        assigneeUserId: null,
      },
      privacyAllowed: false,
      activeRuns: [{ id: "run-1" }],
    });

    const result = await stopActiveConversationWork(db, {
      endpoint: baseEndpoint,
      conversationId: "conv-1",
      issueId: "iss-1",
      principalId: "pr-other",
      lockCurrentPrincipalAuthorization: async () => ({
        allowed: true,
        userId: "user-other",
      }),
      heartbeat: { cancelRun },
    });

    expect(result).toEqual({
      authorized: false,
      stoppedRuns: 0,
      cancelledWakeups: 0,
      cancelledInboundActions: 0,
    });
    expect(cancelRun).not.toHaveBeenCalled();
  });

  it("cancels inbound_wakeup actions, queued/deferred wakeups, and active runs for an authorized user", async () => {
    const cancelRun = vi.fn().mockResolvedValue(undefined);
    const db = makeStopDb({
      inboundCancelled: [{ id: "act-1" }],
      wakeupsCancelled: [{ id: "wake-1" }, { id: "wake-2" }],
      activeRuns: [{ id: "run-1" }, { id: "run-2" }],
    });

    const result = await stopActiveConversationWork(db, {
      endpoint: baseEndpoint,
      conversationId: "conv-1",
      issueId: "iss-1",
      principalId: "pr-1",
      reason: "Stopped from iMessage",
      lockCurrentPrincipalAuthorization: async () => ({
        allowed: true,
        userId: "user-1",
      }),
      heartbeat: { cancelRun },
    });

    expect(cancelRun).toHaveBeenCalledTimes(2);
    expect(cancelRun).toHaveBeenNthCalledWith(1, "run-1", "Stopped from iMessage", {
      errorCode: "cancelled",
    });
    expect(cancelRun).toHaveBeenNthCalledWith(2, "run-2", "Stopped from iMessage", {
      errorCode: "cancelled",
    });
    expect(result).toEqual({
      authorized: true,
      stoppedRuns: 2,
      cancelledWakeups: 2,
      cancelledInboundActions: 1,
    });
  });

  it("keeps Photon typing active during cold-start wakeups and preparing/issued inbound_wakeup actions", async () => {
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

  it("formats Markdown into clean Apple Messages plain text and injects iMessage plain-text agent guidance", () => {
    const sample = [
      "You have **219 open GitHub PRs**, with 121 in `paperclipai/paperclip`.",
      "",
      "- **Checks:** 123 passing, 52 failing.",
      "- **Recent blockers:** [ngrok #24762](https://github.com/paperclipai/paperclip/pull/24762) has failing checks.",
      "",
      "[View all your open PRs](https://github.com/pulls)",
    ].join("\n");

    const plain = formatPhotonPlainText(sample);
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("`");
    expect(plain).not.toContain("](");
    expect(plain).toContain("You have 219 open GitHub PRs, with 121 in paperclipai/paperclip.");
    expect(plain).toContain("• Checks: 123 passing, 52 failing.");
    expect(plain).toContain("ngrok #24762 (https://github.com/paperclipai/paperclip/pull/24762)");
    expect(plain).toContain("View all your open PRs (https://github.com/pulls)");
    expect(formatPhotonPlainText("snake_case_name and https://example.com/a_b_c")).toBe(
      "snake_case_name and https://example.com/a_b_c",
    );
    expect(formatPhotonPlainText("Call `__init__` and `*args` safely.")).toBe(
      "Call __init__ and *args safely.",
    );

    const taskMd = buildPaperclipTaskMarkdown({
      issue: {
        id: "iss-1",
        identifier: "PAP-1",
        title: "Check PRs",
      },
      externalChatProvider: "imessage-photon",
    });
    expect(taskMd).toContain("iMessage formatting:");
    expect(taskMd).toContain("does not render Markdown");
  });
});

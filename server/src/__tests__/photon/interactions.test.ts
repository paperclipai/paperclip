import { describe, expect, it, vi } from "vitest";
import type {
  AskUserQuestionsInteraction,
  ConnectionIntentInteraction,
  RequestCheckboxConfirmationInteraction,
  SuggestTasksInteraction,
} from "@paperclipai/shared";
import {
  nativePhotonInteraction,
  parsePhotonCheckboxAnswer,
  parsePhotonConnectionIntentAnswer,
  parsePhotonQuestionAnswer,
  parsePhotonSuggestTasksAnswer,
  PhotonAnswerValidationError,
  publishPhotonPrompt,
} from "../../services/photon/interactions.js";
import { PhotonError } from "../../services/photon/cloud.js";
import { PhotonReceiver } from "../../services/photon/receiver.js";
import { photonFixture } from "./fixture.js";

function baseInteraction(kind: string) {
  return {
    id: "int-1",
    companyId: "co-1",
    issueId: "iss-1",
    status: "pending" as const,
    createdByAgentId: "agent-1",
    createdByUserId: null,
    createdAt: new Date("2026-12-12T00:00:00Z"),
    updatedAt: new Date("2026-12-12T00:00:00Z"),
    kind,
  };
}

describe("iMessage Photon Q01-Q11 interactions", () => {
  it("recognizes Q08 checklist, Q10 suggest_tasks, and Q11 connection_intent as native Photon interactions", () => {
    const checklist = {
      ...baseInteraction("request_checkbox_confirmation"),
      payload: {
        version: 1,
        prompt: "Select release environments",
        options: [{ id: "staging", label: "Staging" }],
      },
    } as RequestCheckboxConfirmationInteraction;
    const tasks = {
      ...baseInteraction("suggest_tasks"),
      payload: {
        version: 1,
        tasks: [{ clientKey: "t1", title: "Publish guide" }],
      },
    } as SuggestTasksInteraction;
    const conn = {
      ...baseInteraction("connection_intent"),
      payload: {
        version: 1,
        serviceSlug: "notion",
        serviceName: "Notion",
        requestingAgentId: "agent-1",
        requestingAgentName: "PhotonBot",
        phase: "pending",
      },
    } as unknown as ConnectionIntentInteraction;

    expect(nativePhotonInteraction(checklist)).toBe(true);
    expect(nativePhotonInteraction(tasks)).toBe(true);
    expect(nativePhotonInteraction(conn)).toBe(true);
  });

  it("omits free-text placeholder options from numbered choices and renders descriptions, recommended labels, and custom-text hints", async () => {
    const f = photonFixture();
    const sentTexts: string[] = [];
    (f.adapter.client.messages as unknown as { sendText: ReturnType<typeof vi.fn> }).sendText =
      vi.fn(async (_chatGuid: string, text: string) => {
        sentTexts.push(text);
        return { guid: `msg-${sentTexts.length}`, chatGuids: ["iMessage;-;+15555550101"] };
      });
    const threadId = f.adapter.encodeThreadId({
      lineId: "line",
      chatGuid: "iMessage;-;+15555550101",
      isGroup: false,
    });
    const binding = {
      version: 1 as const,
      reference: "ref12345678",
      interactionId: "int-1",
      publicationId: "pub-1",
      sessionGeneration: 1,
      expiresAt: "2099-01-01T00:00:00Z",
    };

    const interaction = {
      ...baseInteraction("ask_user_questions"),
      payload: {
        version: 1,
        questions: [
          {
            id: "db",
            prompt: "Which database should we use?",
            selectionMode: "single",
            allowOther: true,
            required: true,
            options: [
              { id: "pg", label: "Postgres", description: "Best default for transactional data" },
              { id: "sqlite", label: "SQLite", description: "Lightweight local file" },
            ],
          },
          {
            id: "headline",
            prompt: "What headline would you like?",
            selectionMode: "single",
            allowOther: true,
            required: true,
            options: [{ id: "paperclip_text_answer", label: "Type an answer", freeText: true }],
          },
        ],
        questionSet: {
          schema: "paperclip.question_set.v1",
          questions: [
            {
              id: "db",
              prompt: "Which database should we use?",
              answerMode: "single_select",
              allowOther: true,
              options: [
                { id: "pg", label: "Postgres", description: "Best default for transactional data", recommended: true },
                { id: "sqlite", label: "SQLite", description: "Lightweight local file" },
              ],
            },
            { id: "headline", prompt: "What headline would you like?", answerMode: "text" },
          ],
        },
      },
    } as unknown as AskUserQuestionsInteraction;

    await publishPhotonPrompt({
      adapter: f.adapter,
      threadId,
      binding,
      interaction,
      questionIndex: 0,
      assertCurrent: async () => {},
    });
    await publishPhotonPrompt({
      adapter: f.adapter,
      threadId,
      binding,
      interaction,
      questionIndex: 1,
      assertCurrent: async () => {},
    });

    expect(sentTexts[0]).toContain("1. Postgres (recommended) — Best default for transactional data");
    expect(sentTexts[0]).toContain("2. SQLite — Lightweight local file");
    expect(sentTexts[0]).toContain("Or reply with your own custom answer.");
    expect(sentTexts[1]).toContain("What headline would you like?");
    expect(sentTexts[1]).not.toContain("1. Type an answer");
    expect(sentTexts[1]).toContain("<your answer>");

    expect(parsePhotonQuestionAnswer(interaction, 1, "Ship it in 2026")).toEqual({
      questionId: "headline",
      optionIds: ["paperclip_text_answer"],
      otherText: "Ship it in 2026",
    });
    expect(parsePhotonQuestionAnswer(interaction, 1, "42")).toEqual({
      questionId: "headline",
      optionIds: ["paperclip_text_answer"],
      otherText: "42",
    });

    const mixedOrder = {
      ...baseInteraction("ask_user_questions"),
      payload: {
        version: 1,
        questions: [
          {
            id: "mixed",
            prompt: "Pick one",
            selectionMode: "single",
            allowOther: true,
            required: true,
            options: [
              { id: "custom", label: "Custom", freeText: true },
              { id: "a", label: "Alpha" },
              { id: "b", label: "Beta" },
            ],
          },
        ],
      },
    } as unknown as AskUserQuestionsInteraction;
    expect(parsePhotonQuestionAnswer(mixedOrder, 0, "2")).toEqual({
      questionId: "mixed",
      optionIds: ["a"],
    });
    expect(() => parsePhotonQuestionAnswer(mixedOrder, 0, "1")).toThrow(
      PhotonAnswerValidationError,
    );
  });

  it("parses and validates Q08 checkbox confirmations, Q10 suggested tasks, and Q11 connection declines", () => {
    const checklist = {
      ...baseInteraction("request_checkbox_confirmation"),
      payload: {
        version: 1,
        prompt: "Select release environments",
        minSelected: 1,
        maxSelected: 2,
        defaultSelectedOptionIds: ["staging"],
        options: [
          { id: "staging", label: "Staging" },
          { id: "canary", label: "Canary" },
          { id: "prod", label: "Production" },
        ],
      },
    } as RequestCheckboxConfirmationInteraction;

    expect(parsePhotonCheckboxAnswer(checklist, "1, 2")).toEqual({
      decision: "accept",
      selectedOptionIds: ["staging", "canary"],
    });
    expect(() => parsePhotonCheckboxAnswer(checklist, "1, 2, 3")).toThrow(
      PhotonAnswerValidationError,
    );
    expect(parsePhotonCheckboxAnswer(checklist, "Reject Hold off")).toEqual({
      decision: "reject",
      reason: "Hold off",
    });

    const tasks = {
      ...baseInteraction("suggest_tasks"),
      payload: {
        version: 1,
        tasks: [
          { clientKey: "guide", title: "Publish operator guide" },
          { clientKey: "demo", title: "Record walkthrough" },
        ],
      },
    } as SuggestTasksInteraction;

    expect(parsePhotonSuggestTasksAnswer(tasks, "1")).toEqual({
      decision: "accept",
      selectedClientKeys: ["guide"],
    });
    expect(parsePhotonSuggestTasksAnswer(tasks, "Accept")).toEqual({
      decision: "accept",
      selectedClientKeys: ["guide", "demo"],
    });
    expect(parsePhotonSuggestTasksAnswer(tasks, "Dismiss Not needed")).toEqual({
      decision: "reject",
      reason: "Not needed",
    });

    expect(parsePhotonConnectionIntentAnswer("Not now")).toEqual({
      decision: "reject",
    });
    expect(() => parsePhotonConnectionIntentAnswer("Accept")).toThrow(
      PhotonAnswerValidationError,
    );
  });

  it("keeps PhotonReceiver alive and retries cleanly when admit throws transient attachment_not_ready", async () => {
    vi.useFakeTimers();
    try {
      const f = photonFixture();
      let attempts = 0;
      const failure = vi.fn().mockResolvedValue({ kind: "recorded" });
      const committed: number[] = [];
      const makeStream = (events: unknown[]) => ({
        async *[Symbol.asyncIterator]() {
          for (const ev of events) yield ev;
        },
        close: async () => {},
      });
      const idleStream = () => {
        let done!: () => void;
        const gate = new Promise<void>((resolve) => {
          done = resolve;
        });
        return {
          async *[Symbol.asyncIterator]() {
            await gate;
          },
          close: async () => {
            done();
          },
        };
      };
      const fakeClient = {
        close: async () => {},
        messages: { subscribeEvents: idleStream },
        chats: { subscribeEvents: idleStream },
        groups: { subscribeEvents: idleStream },
        polls: { subscribeEvents: idleStream },
        events: {
          catchUp: () =>
            makeStream([
              {
                type: "message.received",
                sequence: 42,
                chatGuid: "iMessage;-;+15555550101",
                isFromMe: false,
                occurredAt: new Date(),
              },
              { type: "catchup.complete", headSequence: 42 },
            ]),
        },
      };

      const receiver = new PhotonReceiver({
        client: fakeClient as never,
        state: f.state,
        lineId: "line",
        intakeAfter: 0,
        allocation: "shared",
        assertOwned: async () => {},
        admit: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw new PhotonError(
              "attachment_not_ready",
              "Waiting for Photon prompt publication",
            );
          }
        },
        failure,
        commitCheckpoint: async (seq) => {
          committed.push(seq);
        },
      });

      receiver.start();
      await vi.advanceTimersByTimeAsync(100);
      expect(attempts).toBe(1);
      expect(failure).not.toHaveBeenCalled();
      expect(committed).toEqual([]);

      await vi.advanceTimersByTimeAsync(2_100);
      expect(attempts).toBe(2);
      expect(failure).not.toHaveBeenCalled();
      expect(committed).toEqual([42]);

      await receiver.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

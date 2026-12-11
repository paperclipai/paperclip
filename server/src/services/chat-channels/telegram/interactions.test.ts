import { describe, expect, it } from "vitest";
import type {
  AskUserQuestionsInteraction,
  SafeChatPublicationPayload,
} from "@paperclipai/shared";
import {
  TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
  createChatQuestionOptionActionToken,
  telegramCallbackDataByteLength,
} from "../../chat-interaction-publications.js";
import {
  TELEGRAM_INLINE_PAGE_SIZE,
  nativeTelegramTextQuestion,
  telegramPublicationCard,
  telegramReplyToMessageId,
  telegramTextQuestionInstructions,
  validateTelegramQuestionTextAnswer,
} from "./interactions.js";

function collectButtons(card: ReturnType<typeof telegramPublicationCard>) {
  const buttons: Array<{ id?: string; label: string; value?: string; url?: string }> = [];
  for (const child of card?.children ?? []) {
    if (child && typeof child === "object" && "type" in child && child.type === "actions") {
      const elements = (child as { children?: unknown[] }).children ?? [];
      for (const el of elements) {
        if (el && typeof el === "object") {
          buttons.push(el as { id?: string; label: string; value?: string; url?: string });
        }
      }
    }
  }
  return buttons;
}

function makeTextInteraction(overrides?: Partial<AskUserQuestionsInteraction["payload"]>): AskUserQuestionsInteraction {
  return {
    id: "interaction-1",
    companyId: "company-1",
    issueId: "issue-1",
    kind: "ask_user_questions",
    status: "pending",
    title: "Provide deployment details",
    summary: null,
    continuationPolicy: "wake_assignee",
    resolverPolicy: "human_only",
    requestedResolverPolicy: "human_only",
    effectiveResolverPolicy: "human_only",
    resolverPolicyProvenance: "explicit",
    effectiveResolverPolicySource: "requested",
    legacyResolverPolicyAliases: { requested: null, effective: null },
    createdByAgentId: "agent-1",
    createdByUserId: null,
    sourceCommentId: null,
    sourceRunId: null,
    resolvedByUserId: null,
    resolvedByAgentId: null,
    resolvedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    result: null,
    payload: {
      version: 1,
      title: "Provide deployment details",
      questions: [
        {
          id: "q1",
          prompt: "Enter the target port",
          selectionMode: "single",
          allowOther: true,
          required: true,
          options: [],
        },
      ],
      questionSet: {
        schema: "paperclip.question_set.v1",
        questions: [
          {
            id: "q1",
            prompt: "Enter the target port",
            required: true,
            answerMode: "text",
            initialText: "8443",
            textValidation: {
              inputType: "integer",
              minimum: 1,
              maximum: 65535,
            },
          },
        ],
      },
      ...overrides,
    },
  };
}

describe("Telegram Q01-Q11 interaction rendering and validation", () => {
  it("recognizes Q01/Q06 free-text questions and formats instructions", () => {
    const interaction = makeTextInteraction();
    const question = nativeTelegramTextQuestion(interaction);
    expect(question?.id).toBe("q1");
    const instructions = telegramTextQuestionInstructions(interaction, question!);
    expect(instructions).toContain("8443");
    expect(instructions).toContain("whole number");
    expect(instructions).toContain("between 1 and 65535");
    expect(instructions).toContain("Reply directly to this message in Telegram");
  });

  it("validates Q01/Q06 text replies against integer, range, length, and pattern constraints", () => {
    const intInteraction = makeTextInteraction();
    const intQuestion = intInteraction.payload.questions[0]!;
    expect(validateTelegramQuestionTextAnswer(intInteraction, intQuestion, "")).toEqual({
      ok: false,
      error: "An answer is required.",
    });
    expect(validateTelegramQuestionTextAnswer(intInteraction, intQuestion, "abc")).toEqual({
      ok: false,
      error: "Answer must be a whole number.",
    });
    expect(validateTelegramQuestionTextAnswer(intInteraction, intQuestion, "44.5")).toEqual({
      ok: false,
      error: "Answer must be a whole number.",
    });
    expect(validateTelegramQuestionTextAnswer(intInteraction, intQuestion, "70000")).toEqual({
      ok: false,
      error: "Answer must be at most 65535.",
    });
    expect(validateTelegramQuestionTextAnswer(intInteraction, intQuestion, " 8443 ")).toEqual({
      ok: true,
      value: "8443",
    });

    const patternInteraction = makeTextInteraction({
      questionSet: {
        schema: "paperclip.question_set.v1",
        questions: [
          {
            id: "q1",
            prompt: "Enter release tag",
            required: true,
            answerMode: "text",
            textValidation: {
              inputType: "text",
              minLength: 4,
              maxLength: 12,
              pattern: "^v\\d+\\.\\d+$",
            },
          },
        ],
      },
    });
    const patternQuestion = patternInteraction.payload.questions[0]!;
    expect(validateTelegramQuestionTextAnswer(patternInteraction, patternQuestion, "v1").ok).toBe(false);
    expect(validateTelegramQuestionTextAnswer(patternInteraction, patternQuestion, "bad-tag").ok).toBe(false);
    expect(validateTelegramQuestionTextAnswer(patternInteraction, patternQuestion, "v2.14")).toEqual({
      ok: true,
      value: "v2.14",
    });
  });

  it("renders Q03 paginated single-select cards within Telegram's 64-byte callback_data limit", () => {
    const options = Array.from({ length: 14 }, (_, index) => ({
      actionId: createChatQuestionOptionActionToken(),
      label: `Option ${index + 1}`,
    }));
    const prevActionId = createChatQuestionOptionActionToken();
    const nextActionId = createChatQuestionOptionActionToken();
    const payload: SafeChatPublicationPayload = {
      text: "Choose a region",
      interactionId: "interaction-q03",
      card: {
        schema: "paperclip.chat.card.v1",
        kind: "question",
        title: "Choose a region",
        body: "Select your primary deployment region.",
        actions: [{ type: "link", label: "Open in Paperclip", url: "https://paperclip.example/tasks/1" }],
        selection: {
          actionId: "pcs:interaction-q03",
          label: "Choose an answer",
          prevActionId,
          nextActionId,
          options,
        },
      },
    };

    const page0 = telegramPublicationCard(payload, { page: 0 });
    const buttonsPage0 = collectButtons(page0);
    const callbackButtons0 = buttonsPage0.filter((button) => button.id);
    expect(callbackButtons0).toHaveLength(TELEGRAM_INLINE_PAGE_SIZE + 1); // 6 options + Next
    expect(callbackButtons0.some((button) => button.id === nextActionId)).toBe(true);
    expect(callbackButtons0.some((button) => button.id === prevActionId)).toBe(false);
    for (const button of callbackButtons0) {
      expect(button.value).toBeUndefined();
      expect(telegramCallbackDataByteLength(button.id!)).toBeLessThanOrEqual(
        TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
      );
    }

    const page2 = telegramPublicationCard(payload, { page: 2 });
    const buttonsPage2 = collectButtons(page2);
    expect(buttonsPage2.filter((button) => button.id && button.id !== prevActionId)).toHaveLength(2);
    expect(buttonsPage2.some((button) => button.id === prevActionId)).toBe(true);
    expect(buttonsPage2.some((button) => button.id === nextActionId)).toBe(false);
  });

  it("renders Q04/Q08/Q10 stateful multi-select toggles with checkboxes and submit button", () => {
    const optA = createChatQuestionOptionActionToken();
    const optB = createChatQuestionOptionActionToken();
    const submitId = createChatQuestionOptionActionToken();
    const rejectId = createChatQuestionOptionActionToken();
    const payload: SafeChatPublicationPayload = {
      text: "Verify release checklist",
      interactionId: "interaction-q08",
      card: {
        schema: "paperclip.chat.card.v1",
        kind: "confirmation",
        title: "Verify release checklist",
        actions: [{ type: "callback", actionId: rejectId, label: "Reject", style: "danger" }],
        selection: {
          actionId: submitId,
          label: "Select checks",
          multiple: true,
          submitLabel: "Save checks",
          options: [
            { actionId: optA, label: "Tests green", selected: true },
            { actionId: optB, label: "Changelog updated", selected: false },
          ],
        },
      },
    };

    const initialButtons = collectButtons(telegramPublicationCard(payload));
    expect(initialButtons.find((b) => b.id === optA)?.label).toBe("☑ Tests green");
    expect(initialButtons.find((b) => b.id === optB)?.label).toBe("☐ Changelog updated");
    expect(initialButtons.find((b) => b.id === submitId)?.label).toBe("Save checks");
    expect(initialButtons.find((b) => b.id === rejectId)?.label).toBe("Reject");

    const toggledButtons = collectButtons(
      telegramPublicationCard(payload, { page: 0, selectedActionIds: [optA, optB] }),
    );
    expect(toggledButtons.find((b) => b.id === optB)?.label).toBe("☑ Changelog updated");
  });

  it("extracts chat-qualified reply_to_message IDs safely", () => {
    expect(
      telegramReplyToMessageId({
        chat: { id: -100123456 },
        reply_to_message: { message_id: 42 },
      }),
    ).toBe("-100123456:42");
    expect(telegramReplyToMessageId({ chat: { id: 99 } })).toBeNull();
  });
});

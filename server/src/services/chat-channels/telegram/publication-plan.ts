import type { chatActions } from "@paperclipai/db";
import type {
  AskUserQuestionsQuestion,
  IssueThreadInteraction,
  SafeExternalChatCardAction,
} from "@paperclipai/shared";
import {
  TELEGRAM_UNPAGINATED_MAX_OPTIONS,
  buildTelegramInteractionActionRows,
  nativeTelegramTextQuestion,
  telegramTextQuestionInstructions,
} from "./interaction-cards.js";

export const TELEGRAM_CALLBACK_DATA_LIMIT_BYTES = 64;

export function telegramChatSdkCallbackData(
  actionId: string,
  value?: string,
): string {
  return `chat:${JSON.stringify({
    a: actionId,
    ...(typeof value === "string" ? { v: value } : {}),
  })}`;
}

export function telegramCallbackDataByteLength(
  actionId: string,
  value?: string,
): number {
  return Buffer.byteLength(
    telegramChatSdkCallbackData(actionId, value),
    "utf8",
  );
}

export interface TelegramInteractionPublicationPlan {
  readonly textQuestion: AskUserQuestionsQuestion | null;
  readonly inlineSelectionThreshold: number;
  readonly customAnswerActionId: string | null;
  formatBody: (baseBody: string) => string;
  planPaginationTokens: (
    selectionOptionCount: number,
  ) => { prevActionId: string; nextActionId: string } | null;
  assertActionDataLimits: (actionIds: readonly string[]) => void;
  extraCallbackActions: (input: {
    inlineSelection: boolean;
    taskUrl: string | null;
  }) => SafeExternalChatCardAction[];
  buildActionRows: (input: {
    companyId: string;
    endpointId: string;
    conversationId: string;
    publicationId: string;
    interactionId: string;
    expiresAt: string;
    paginationTokens: { prevActionId: string; nextActionId: string } | null;
    multiToggleTokens: string[];
  }) => Array<typeof chatActions.$inferInsert>;
}

/**
 * Encapsulates Telegram-specific interaction publication planning (reply-based
 * text questions, inline pagination, 64-byte callback_data guard, custom
 * "Other…" prompt actions, and stateful card action rows) so the shared
 * publication pipeline remains provider-neutral.
 */
export function planTelegramInteractionPublication(input: {
  interaction: IssueThreadInteraction;
  supportsActions: boolean;
  customQuestion: AskUserQuestionsQuestion | null;
  createActionToken: () => string;
}): TelegramInteractionPublicationPlan {
  const { interaction, supportsActions, customQuestion, createActionToken } = input;
  const textQuestion =
    interaction.kind === "ask_user_questions"
      ? nativeTelegramTextQuestion(interaction)
      : null;
  const customAnswerActionId =
    customQuestion && supportsActions ? createActionToken() : null;

  return {
    textQuestion,
    inlineSelectionThreshold: TELEGRAM_UNPAGINATED_MAX_OPTIONS,
    customAnswerActionId,
    formatBody: (baseBody) =>
      textQuestion && interaction.kind === "ask_user_questions"
        ? [baseBody, telegramTextQuestionInstructions(interaction, textQuestion)]
            .filter(Boolean)
            .join("\n\n")
        : baseBody,
    planPaginationTokens: (selectionOptionCount) =>
      selectionOptionCount > TELEGRAM_UNPAGINATED_MAX_OPTIONS
        ? {
            prevActionId: createActionToken(),
            nextActionId: createActionToken(),
          }
        : null,
    assertActionDataLimits: (actionIds) => {
      if (
        actionIds.some(
          (actionId) =>
            telegramCallbackDataByteLength(actionId) >
            TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
        )
      ) {
        throw new Error("Generated Telegram question action exceeds 64 bytes");
      }
    },
    extraCallbackActions: ({ inlineSelection, taskUrl }) => [
      ...(customAnswerActionId
        ? [
            {
              type: "callback" as const,
              actionId: customAnswerActionId,
              label: "Other…",
              style: "default" as const,
            },
          ]
        : []),
      ...((inlineSelection || customAnswerActionId) && taskUrl
        ? [
            {
              type: "link" as const,
              label: "Open in Paperclip",
              url: taskUrl,
            },
          ]
        : []),
    ],
    buildActionRows: ({
      companyId,
      endpointId,
      conversationId,
      publicationId,
      interactionId,
      expiresAt,
      paginationTokens,
      multiToggleTokens,
    }) =>
      buildTelegramInteractionActionRows({
        companyId,
        endpointId,
        conversationId,
        publicationId,
        interactionId,
        expiresAt,
        paginationTokens,
        customAnswer:
          customAnswerActionId && customQuestion
            ? { actionId: customAnswerActionId, questionId: customQuestion.id }
            : null,
        multiToggleTokens,
        textQuestionId: textQuestion?.id ?? null,
      }),
  };
}

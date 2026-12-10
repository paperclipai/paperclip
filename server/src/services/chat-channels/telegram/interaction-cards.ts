import { Actions, Button, Card, CardText, LinkButton, type CardElement } from "chat";
import type { chatActions } from "@paperclipai/db";
import type {
  AskUserQuestionsInteraction,
  AskUserQuestionsQuestion,
  IssueThreadInteraction,
  SafeChatPublicationPayload,
} from "@paperclipai/shared";

export const TELEGRAM_INLINE_PAGE_SIZE = 6;
export const TELEGRAM_UNPAGINATED_MAX_OPTIONS = 8;

export interface TelegramCardState {
  page: number;
  selectedActionIds?: string[];
}

export function nativeTelegramTextQuestion(
  interaction: IssueThreadInteraction,
): AskUserQuestionsQuestion | null {
  if (interaction.kind !== "ask_user_questions") return null;
  if (interaction.payload.questions.length !== 1) return null;
  const question = interaction.payload.questions[0];
  if (!question) return null;
  const nonFreeTextOptions = question.options.filter((option) => !option.freeText);
  return nonFreeTextOptions.length === 0 ? question : null;
}

export function telegramTextQuestionInstructions(
  interaction: AskUserQuestionsInteraction,
  question: AskUserQuestionsQuestion,
): string {
  const source = interaction.payload.questionSet?.questions.find(
    (item) => item.id === question.id,
  );
  const parts: string[] = [];
  if (source?.initialText?.trim()) {
    parts.push(`Suggested starting text: ${source.initialText.trim()}`);
  }
  const validation = source?.textValidation;
  if (validation) {
    const hints: string[] = [];
    if (validation.inputType === "integer") hints.push("whole number");
    else if (validation.inputType === "number") hints.push("number");
    if (validation.minimum !== undefined && validation.maximum !== undefined) {
      hints.push(`between ${validation.minimum} and ${validation.maximum}`);
    } else if (validation.minimum !== undefined) {
      hints.push(`at least ${validation.minimum}`);
    } else if (validation.maximum !== undefined) {
      hints.push(`at most ${validation.maximum}`);
    }
    if (validation.minLength !== undefined && validation.maxLength !== undefined) {
      hints.push(`${validation.minLength}–${validation.maxLength} characters`);
    } else if (validation.minLength !== undefined) {
      hints.push(`at least ${validation.minLength} characters`);
    } else if (validation.maxLength !== undefined) {
      hints.push(`at most ${validation.maxLength} characters`);
    }
    if (validation.pattern) {
      hints.push(`matching pattern ${validation.pattern}`);
    }
    if (hints.length) {
      parts.push(`Format: ${hints.join(", ")}.`);
    }
  }
  parts.push("Reply directly to this message in Telegram to answer.");
  return parts.join("\n\n");
}

export function validateTelegramQuestionTextAnswer(
  interaction: AskUserQuestionsInteraction,
  question: AskUserQuestionsQuestion,
  rawText: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const value = rawText.trim();
  const source = interaction.payload.questionSet?.questions.find(
    (item) => item.id === question.id,
  );
  const required = source?.required ?? question.required !== false;
  if (!value) {
    if (required) {
      return { ok: false, error: "An answer is required." };
    }
    return { ok: true, value: "" };
  }
  const validation = source?.textValidation;
  if (!validation) return { ok: true, value };
  if (validation.minLength !== undefined && value.length < validation.minLength) {
    return {
      ok: false,
      error: `Answer must be at least ${validation.minLength} characters.`,
    };
  }
  if (validation.maxLength !== undefined && value.length > validation.maxLength) {
    return {
      ok: false,
      error: `Answer must be at most ${validation.maxLength} characters.`,
    };
  }
  if (validation.inputType === "number" || validation.inputType === "integer") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      return {
        ok: false,
        error:
          validation.inputType === "integer"
            ? "Answer must be a whole number."
            : "Answer must be a valid number.",
      };
    }
    if (validation.inputType === "integer" && !Number.isInteger(parsed)) {
      return { ok: false, error: "Answer must be a whole number." };
    }
    if (validation.minimum !== undefined && parsed < validation.minimum) {
      return {
        ok: false,
        error: `Answer must be at least ${validation.minimum}.`,
      };
    }
    if (validation.maximum !== undefined && parsed > validation.maximum) {
      return {
        ok: false,
        error: `Answer must be at most ${validation.maximum}.`,
      };
    }
  }
  if (validation.pattern) {
    try {
      const regex = new RegExp(validation.pattern);
      if (!regex.test(value)) {
        return {
          ok: false,
          error: `Answer does not match the required format (${validation.pattern}).`,
        };
      }
    } catch {
      // Invalid regex from source: fail open to server-side canonical check.
    }
  }
  return { ok: true, value };
}

/**
 * Telegram groups and DMs render one shared inline-keyboard message per
 * publication, so pagination and toggle selections belong to the publication
 * itself (matching what is visibly checked on the shared card).
 */
export function telegramCardStateKey(publicationId: string): string {
  return `telegram:card-state:${publicationId}`;
}

export function buildTelegramInteractionActionRows(input: {
  companyId: string;
  endpointId: string;
  conversationId: string;
  publicationId: string;
  interactionId: string;
  expiresAt: string;
  paginationTokens: { prevActionId: string; nextActionId: string } | null;
  customAnswer: { actionId: string; questionId: string } | null;
  multiToggleTokens: string[];
  textQuestionId: string | null;
}): Array<typeof chatActions.$inferInsert> {
  const rows: Array<typeof chatActions.$inferInsert> = [];
  if (input.paginationTokens) {
    rows.push(
      {
        companyId: input.companyId,
        endpointId: input.endpointId,
        conversationId: input.conversationId,
        kind: "telegram_card_control",
        providerActionId: input.paginationTokens.prevActionId,
        payload: {
          version: 1,
          control: "page_prev",
          publicationId: input.publicationId,
          interactionId: input.interactionId,
          expiresAt: input.expiresAt,
        },
        status: "issued",
      },
      {
        companyId: input.companyId,
        endpointId: input.endpointId,
        conversationId: input.conversationId,
        kind: "telegram_card_control",
        providerActionId: input.paginationTokens.nextActionId,
        payload: {
          version: 1,
          control: "page_next",
          publicationId: input.publicationId,
          interactionId: input.interactionId,
          expiresAt: input.expiresAt,
        },
        status: "issued",
      },
    );
  }
  if (input.customAnswer) {
    rows.push({
      companyId: input.companyId,
      endpointId: input.endpointId,
      conversationId: input.conversationId,
      kind: "telegram_card_control",
      providerActionId: input.customAnswer.actionId,
      payload: {
        version: 1,
        control: "custom_answer",
        publicationId: input.publicationId,
        interactionId: input.interactionId,
        questionId: input.customAnswer.questionId,
        expiresAt: input.expiresAt,
      },
      status: "issued",
    });
  }
  for (const toggleToken of input.multiToggleTokens) {
    rows.push({
      companyId: input.companyId,
      endpointId: input.endpointId,
      conversationId: input.conversationId,
      kind: "telegram_card_control",
      providerActionId: toggleToken,
      payload: {
        version: 1,
        control: "toggle",
        publicationId: input.publicationId,
        interactionId: input.interactionId,
        optionToken: toggleToken,
        expiresAt: input.expiresAt,
      },
      status: "issued",
    });
  }
  if (input.textQuestionId) {
    rows.push({
      companyId: input.companyId,
      endpointId: input.endpointId,
      conversationId: input.conversationId,
      kind: "telegram_reply_question",
      providerActionId: `telegram_reply:${input.publicationId}`,
      payload: {
        version: 1,
        publicationId: input.publicationId,
        interactionId: input.interactionId,
        questionId: input.textQuestionId,
        mode: "text",
        expiresAt: input.expiresAt,
      },
      status: "issued",
    });
  }
  return rows;
}

export function defaultSelectionTokens(
  selection: NonNullable<NonNullable<SafeChatPublicationPayload["card"]>["selection"]>,
): string[] {
  return selection.options
    .filter((option) => option.selected === true)
    .map((option) => option.actionId);
}

/**
 * Renders a Paperclip SafeChatPublicationPayload as a Telegram CardElement
 * whose inline-keyboard buttons strictly obey Telegram's 64-byte callback_data
 * limit (opaque `pcq:` action IDs with `value: undefined`).
 */
export function telegramPublicationCard(
  payload: SafeChatPublicationPayload,
  state?: TelegramCardState,
): CardElement | null {
  const card = payload.card;
  if (!card) return null;
  const children: CardElement["children"] = [];
  if (card.body) children.push(CardText(card.body));

  const selection = card.selection;
  const footerActions = (card.actions ?? []).map((action) =>
    action.type === "callback"
      ? Button({
          id: action.actionId,
          label: action.label,
          style: action.style ?? "default",
          value: undefined,
        })
      : LinkButton({ label: action.label, url: action.url }),
  );

  if (selection) {
    const paginated =
      selection.options.length > TELEGRAM_UNPAGINATED_MAX_OPTIONS &&
      Boolean(selection.prevActionId && selection.nextActionId);
    const pageSize = paginated
      ? TELEGRAM_INLINE_PAGE_SIZE
      : selection.options.length;
    const pageCount = Math.max(1, Math.ceil(selection.options.length / pageSize));
    const page = Math.max(0, Math.min(state?.page ?? 0, pageCount - 1));
    const slice = selection.options.slice(
      page * pageSize,
      (page + 1) * pageSize,
    );
    const selectedSet = new Set(
      state?.selectedActionIds ?? defaultSelectionTokens(selection),
    );

    if (paginated) {
      children.push(
        CardText(
          `Page ${page + 1} of ${pageCount} (${selection.options.length} options)`,
        ),
      );
    }

    for (const option of slice) {
      const prefix = selection.multiple
        ? selectedSet.has(option.actionId)
          ? "☑ "
          : "☐ "
        : "";
      children.push(
        Actions([
          Button({
            id: option.actionId,
            label: `${prefix}${option.label}`.slice(0, 80),
            style: "default",
            value: undefined,
          }),
        ]),
      );
    }

    if (paginated && selection.prevActionId && selection.nextActionId) {
      const navButtons = [];
      if (page > 0) {
        navButtons.push(
          Button({
            id: selection.prevActionId,
            label: `← Previous (${page}/${pageCount})`,
            style: "default",
            value: undefined,
          }),
        );
      }
      if (page < pageCount - 1) {
        navButtons.push(
          Button({
            id: selection.nextActionId,
            label: `Next (${page + 2}/${pageCount}) →`,
            style: "default",
            value: undefined,
          }),
        );
      }
      if (navButtons.length) children.push(Actions(navButtons));
    }

    const submitRow = [];
    if (selection.multiple) {
      submitRow.push(
        Button({
          id: selection.actionId,
          label: selection.submitLabel ?? "Submit",
          style: "primary",
          value: undefined,
        }),
      );
    }
    submitRow.push(...footerActions);
    if (submitRow.length) children.push(Actions(submitRow));
  } else if (footerActions.length) {
    children.push(Actions(footerActions));
  }

  return Card({ title: card.title, children });
}

export function telegramReplyToMessageId(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const message = raw as {
    chat?: { id?: unknown };
    reply_to_message?: { message_id?: unknown };
  };
  const chatId = message.chat?.id;
  const replyId = message.reply_to_message?.message_id;
  if (
    typeof replyId !== "number" ||
    !Number.isSafeInteger(replyId) ||
    replyId <= 0
  ) {
    return null;
  }
  const normalizedChatId =
    typeof chatId === "number" && Number.isSafeInteger(chatId)
      ? String(chatId)
      : typeof chatId === "string" && /^-?\d+$/.test(chatId)
        ? chatId
        : null;
  return normalizedChatId ? `${normalizedChatId}:${replyId}` : null;
}

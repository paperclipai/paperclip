import type { AskUserQuestionsInteraction } from "@paperclipai/shared";
import { CardText, Modal, type ModalElement, type ModalResponse } from "chat";
import type { ChatQuestionFormSubmitTokenPayload } from "../../chat-question-forms.js";

export const TEAMS_QUESTION_FORM_DENIAL_CLOSE_ID = "pcfd:close";
export const TEAMS_QUESTION_FORM_DENIAL_MESSAGE =
  "This form is no longer authorized. Close it and open the linked Paperclip task.";

const DEFAULT_MAX_NATIVE_TEXT_LENGTH = 3_000;

export function isTeamsQuestionFormDenialCloseCallbackId(
  value: unknown,
): value is typeof TEAMS_QUESTION_FORM_DENIAL_CLOSE_ID {
  return value === TEAMS_QUESTION_FORM_DENIAL_CLOSE_ID;
}

/**
 * `@chat-adapter/teams` renders `{ action: "errors" }` as a dead-end card
 * displaying raw field IDs (`**pcff:...**: <msg>`) with zero inputs and zero
 * submit button. Always use `{ action: "update", modal }` for known Teams
 * modals so users see clean guidance without opaque field-ID leakage, or
 * `{ action: "clear" }` to close an unknown/untrusted dialog silently.
 */
export function teamsQuestionFormDenialResponse(
  payload?: ChatQuestionFormSubmitTokenPayload | null,
  message = TEAMS_QUESTION_FORM_DENIAL_MESSAGE,
): ModalResponse {
  if (!payload?.fields.length) {
    return { action: "clear" };
  }
  return {
    action: "update",
    modal: Modal({
      callbackId: TEAMS_QUESTION_FORM_DENIAL_CLOSE_ID,
      title: "Form unavailable",
      submitLabel: "Close",
      closeLabel: "Close",
      privateMetadata: TEAMS_QUESTION_FORM_DENIAL_CLOSE_ID,
      children: [CardText(message)],
    }),
  };
}

/**
 * Rebuilds a Teams task-module dialog (`task: { type: "continue" }` via
 * `{ action: "update", modal }`) preserving every submitted user draft
 * (`initialValue` on `text_input`, `initialOption` on `select` &
 * `radio_select`), showing clear field-level validation messages with zero
 * `pcff:` ID leakage, and preserving the original `callbackId`.
 */
export function rebuildTeamsModalWithFieldErrors(args: {
  modal: ModalElement;
  values: Record<string, string>;
  fieldErrors: Record<string, string>;
  maxTextLength?: number;
}): ModalResponse {
  const maxTextLength = args.maxTextLength ?? DEFAULT_MAX_NATIVE_TEXT_LENGTH;
  const children: ModalElement["children"] = [
    {
      type: "text",
      content: "Please check the answers below and submit again.",
    },
  ];

  for (const child of args.modal.children) {
    if (
      child.type !== "text_input" &&
      child.type !== "select" &&
      child.type !== "radio_select"
    ) {
      children.push(child);
      continue;
    }

    const error = args.fieldErrors[child.id];
    if (error) {
      children.push({
        type: "text",
        content: `${child.label}: ${error}`,
      });
    }

    const value = args.values[child.id];
    if (child.type === "text_input") {
      // Keep over-field-limit drafts editable, but never reflect unbounded
      // provider text. If the global native-form ceiling trims it, say so.
      const initialValue = value?.slice(0, maxTextLength);
      if (value && value.length > maxTextLength) {
        children.push({
          type: "text",
          content: `${child.label}: This draft was shortened to ${maxTextLength} characters.`,
        });
      }
      children.push({
        ...child,
        ...(initialValue !== undefined ? { initialValue } : {}),
      });
    } else {
      const option = child.options.find(
        (candidate) => candidate.value === value,
      );
      children.push({
        ...child,
        ...(option ? { initialOption: option.value } : {}),
      });
    }
  }

  return {
    action: "update",
    modal: {
      ...args.modal,
      children,
    },
  };
}

export function teamsQuestionFormFieldErrorsResponse(args: {
  buildModal: (
    interaction: AskUserQuestionsInteraction,
    callbackId: string,
    payload: ChatQuestionFormSubmitTokenPayload,
  ) => ModalElement | null;
  callbackId: string;
  fieldErrors: Record<string, string>;
  interaction: AskUserQuestionsInteraction;
  maxTextLength?: number;
  payload: ChatQuestionFormSubmitTokenPayload;
  values: Record<string, string>;
}): ModalResponse {
  const modal = args.buildModal(args.interaction, args.callbackId, args.payload);
  if (!modal) {
    return teamsQuestionFormDenialResponse(args.payload);
  }
  return rebuildTeamsModalWithFieldErrors({
    modal,
    values: args.values,
    fieldErrors: args.fieldErrors,
    maxTextLength: args.maxTextLength,
  });
}

/**
 * Converts a canonical `422 invalid_question_response` error (such as regex
 * `textValidation.pattern` evaluation in the bounded worker) into a Teams
 * `{ action: "update", modal }` response that retains every user draft value.
 */
export function teamsQuestionFormValidationError(args: {
  buildModal: (
    interaction: AskUserQuestionsInteraction,
    callbackId: string,
    payload: ChatQuestionFormSubmitTokenPayload,
  ) => ModalElement | null;
  callbackId: string;
  error: unknown;
  interaction: AskUserQuestionsInteraction;
  payload: ChatQuestionFormSubmitTokenPayload;
  values: Record<string, string>;
}): ModalResponse | null {
  if (!args.error || typeof args.error !== "object") return null;
  const failure = args.error as {
    status?: unknown;
    details?: { code?: unknown };
  };
  if (
    failure.status !== 422 ||
    failure.details?.code !== "invalid_question_response"
  ) {
    return null;
  }
  const message = args.error instanceof Error ? args.error.message : "";
  const field =
    args.payload.fields.find(
      (item) =>
        message ===
        `Question ${item.questionId} does not match the required format`,
    ) ?? args.payload.fields[0];
  if (!field) return null;

  const fieldError = message.includes("does not match the required format")
    ? "Use the required format shown above."
    : "The answer could not be validated. Please try again.";

  return teamsQuestionFormFieldErrorsResponse({
    buildModal: args.buildModal,
    callbackId: args.callbackId,
    fieldErrors: { [field.fieldId]: fieldError },
    interaction: args.interaction,
    payload: args.payload,
    values: args.values,
  });
}

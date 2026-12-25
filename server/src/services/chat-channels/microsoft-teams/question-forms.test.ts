import { describe, expect, it } from "vitest";
import type {
  AskUserQuestionsInteraction,
  RequestItemVerdictsInteraction,
} from "@paperclipai/shared";
import { unprocessable } from "../../../errors.js";
import { chatInteractionForm } from "../../chat-interaction-forms.js";
import {
  buildChatQuestionFormModal,
  chatQuestionFormActionRecords,
  chatQuestionFormDenialResponse,
  chatQuestionFormValidationResponse,
  createChatQuestionFormDraft,
  parseChatQuestionFormSubmitTokenPayload,
} from "../../chat-question-forms.js";
import {
  isTeamsQuestionFormDenialCloseCallbackId,
  TEAMS_QUESTION_FORM_DENIAL_CLOSE_ID,
  TEAMS_QUESTION_FORM_DENIAL_MESSAGE,
  teamsQuestionFormDenialResponse,
  teamsQuestionFormFieldErrorsResponse,
  teamsQuestionFormValidationError,
} from "./question-forms.js";

const BASE_INTERACTION_FIELDS = {
  companyId: "company-1",
  issueId: "issue-1",
  status: "pending" as const,
  continuationPolicy: "wake_assignee" as const,
  resolverPolicy: "anyone" as const,
  requestedResolverPolicy: "anyone" as const,
  effectiveResolverPolicy: "anyone" as const,
  resolverPolicyProvenance: "explicit" as const,
  effectiveResolverPolicySource: "requested" as const,
  legacyResolverPolicyAliases: {
    requested: "board_or_agents" as const,
    effective: "board_or_agents" as const,
  },
  createdByAgentId: "agent-1",
  createdByUserId: null,
  addresseeUserId: null,
  sourceCommentId: null,
  sourceRunId: null,
  resolvedByUserId: null,
  resolvedByAgentId: null,
  resolvedAt: null,
  createdAt: new Date("2026-12-23T00:00:00.000Z"),
  updatedAt: new Date("2026-12-23T00:00:00.000Z"),
};

function makeTextValidationInteraction(): AskUserQuestionsInteraction {
  return {
    ...BASE_INTERACTION_FIELDS,
    id: "interaction-q06",
    kind: "ask_user_questions",
    title: "Release version",
    summary: "Provide the exact release tag and replica count.",
    payload: {
      version: 1,
      title: "Release version",
      questions: [
        {
          id: "version",
          prompt: "Release tag",
          helpText: "Use semantic versioning (vX.Y.Z).",
          required: true,
          selectionMode: "single",
          allowOther: true,
          options: [{ id: "text", label: "Release tag", freeText: true }],
        },
        {
          id: "replicas",
          prompt: "Replica count",
          helpText: "Whole number from 2 to 10.",
          required: true,
          selectionMode: "single",
          allowOther: true,
          options: [{ id: "text", label: "Replica count", freeText: true }],
        },
      ],
      questionSet: {
        schema: "paperclip.question_set.v1",
        questions: [
          {
            id: "version",
            prompt: "Release tag",
            helpText: "Use semantic versioning (vX.Y.Z).",
            answerMode: "text",
            required: true,
            textValidation: {
              minLength: 6,
              maxLength: 20,
              pattern: "^v\\d+\\.\\d+\\.\\d+$",
            },
          },
          {
            id: "replicas",
            prompt: "Replica count",
            helpText: "Whole number from 2 to 10.",
            answerMode: "text",
            required: true,
            textValidation: {
              inputType: "integer",
              minimum: 2,
              maximum: 10,
            },
          },
        ],
      },
    },
    result: null,
  };
}

describe("Microsoft Teams task-module question forms", () => {
  it("never returns action:errors or leaks pcff field IDs on denial responses", () => {
    expect(teamsQuestionFormDenialResponse()).toEqual({ action: "clear" });
    expect(chatQuestionFormDenialResponse(undefined, "microsoft-teams")).toEqual({
      action: "clear",
    });

    const interaction = makeTextValidationInteraction();
    const draft = createChatQuestionFormDraft(interaction, {
      nativeProvider: "microsoft-teams",
    });
    expect(draft).not.toBeNull();
    const records = chatQuestionFormActionRecords(draft!, {
      companyId: "company-1",
      conversationId: "conv-1",
      endpointId: "ep-1",
      publicationId: "pub-1",
    });
    const submitPayload = parseChatQuestionFormSubmitTokenPayload(
      records[1]!.payload,
    )!;

    const denied = chatQuestionFormDenialResponse(
      submitPayload,
      "microsoft-teams",
    );
    expect(denied.action).toBe("update");
    if (denied.action !== "update") {
      throw new Error("Expected Teams denial to return action:update");
    }
    expect(
      isTeamsQuestionFormDenialCloseCallbackId(denied.modal.callbackId),
    ).toBe(true);
    expect(denied.modal.callbackId).toBe(TEAMS_QUESTION_FORM_DENIAL_CLOSE_ID);
    expect(denied.modal.title).toBe("Form unavailable");
    expect(denied.modal.submitLabel).toBe("Close");

    const serialized = JSON.stringify(denied.modal);
    expect(serialized).toContain(TEAMS_QUESTION_FORM_DENIAL_MESSAGE);
    expect(serialized).not.toContain("pcff:");
    expect(serialized).not.toContain("pcfs:");
  });

  it("rebuilds Teams text validation modals with preserved drafts, field errors, and callbackId (Q01 / Q06)", () => {
    const interaction = makeTextValidationInteraction();
    const draft = createChatQuestionFormDraft(interaction, {
      nativeProvider: "microsoft-teams",
    })!;
    const submitPayload = parseChatQuestionFormSubmitTokenPayload(
      chatQuestionFormActionRecords(draft, {
        companyId: "company-1",
        conversationId: "conv-1",
        endpointId: "ep-1",
        publicationId: "pub-1",
      })[1]!.payload,
    )!;

    const versionField = submitPayload.fields[0]!;
    const replicasField = submitPayload.fields[1]!;

    const lengthAndIntegerResponse = chatQuestionFormValidationResponse({
      provider: "microsoft-teams",
      callbackId: draft.submitActionId,
      interaction,
      payload: submitPayload,
      values: {
        [versionField.fieldId]: "v1",
        [replicasField.fieldId]: "19",
      },
    });

    expect(lengthAndIntegerResponse.action).toBe("update");
    if (lengthAndIntegerResponse.action !== "update") {
      throw new Error("Expected Teams validation to return action:update");
    }
    expect(lengthAndIntegerResponse.modal.callbackId).toBe(draft.submitActionId);
    const visibleTextBlocks = lengthAndIntegerResponse.modal.children
      .filter((item) => item.type === "text")
      .map((item) => item.content);
    expect(visibleTextBlocks.join("\n")).toContain(
      "Release tag: Enter at least 6 characters",
    );
    expect(visibleTextBlocks.join("\n")).toContain(
      "Replica count: Enter 10 or less",
    );
    expect(visibleTextBlocks.join("\n")).not.toContain("pcff:");
    expect(lengthAndIntegerResponse.modal.children).toContainEqual(
      expect.objectContaining({
        type: "text_input",
        id: versionField.fieldId,
        initialValue: "v1",
      }),
    );
    expect(lengthAndIntegerResponse.modal.children).toContainEqual(
      expect.objectContaining({
        type: "text_input",
        id: replicasField.fieldId,
        initialValue: "19",
      }),
    );

    const patternError = unprocessable(
      "Question version does not match the required format",
      { code: "invalid_question_response" },
    );
    const patternResponse = teamsQuestionFormValidationError({
      buildModal: buildChatQuestionFormModal,
      callbackId: draft.submitActionId,
      error: patternError,
      interaction,
      payload: submitPayload,
      values: {
        [versionField.fieldId]: "release-2.0.0",
        [replicasField.fieldId]: "4",
      },
    });
    expect(patternResponse?.action).toBe("update");
    if (patternResponse?.action !== "update") {
      throw new Error("Expected regex pattern failure to return action:update");
    }
    const patternTexts = patternResponse.modal.children
      .filter((item) => item.type === "text")
      .map((item) => item.content)
      .join("\n");
    expect(patternTexts).toContain(
      "Release tag: Use the required format shown above.",
    );
    expect(patternTexts).not.toContain("pcff:");
    expect(patternResponse.modal.children).toContainEqual(
      expect.objectContaining({
        type: "text_input",
        id: versionField.fieldId,
        initialValue: "release-2.0.0",
      }),
    );
    expect(patternResponse.modal.children).toContainEqual(
      expect.objectContaining({
        type: "text_input",
        id: replicasField.fieldId,
        initialValue: "4",
      }),
    );
  });

  it("preserves RadioSelect verdicts and conditional reason inputs on request_item_verdicts retries (Q09)", () => {
    const verdictInteraction: RequestItemVerdictsInteraction = {
      ...BASE_INTERACTION_FIELDS,
      id: "interaction-q09",
      kind: "request_item_verdicts",
      title: "Architecture decisions",
      summary: "Approve or reject each proposed change.",
      payload: {
        version: 1,
        prompt: "Review each rollout item",
        verdicts: ["approve", "reject"],
        requireReasonOn: ["reject"],
        items: [
          { id: "item-1", label: "Adaptive Card byte budget" },
          { id: "item-2", label: "Dialog draft retention" },
        ],
      },
      result: null,
    };

    const formInteraction = chatInteractionForm(
      verdictInteraction,
      "microsoft-teams",
    );
    expect(formInteraction).not.toBeNull();
    const draft = createChatQuestionFormDraft(formInteraction!, {
      nativeProvider: "microsoft-teams",
    })!;
    const submitPayload = parseChatQuestionFormSubmitTokenPayload(
      chatQuestionFormActionRecords(draft, {
        companyId: "company-1",
        conversationId: "conv-1",
        endpointId: "ep-1",
        publicationId: "pub-1",
      })[1]!.payload,
    )!;

    const item1VerdictField = submitPayload.fields.find(
      (f) => f.questionId === "verdict:item-1",
    )!;
    const item1ReasonField = submitPayload.fields.find(
      (f) => f.questionId === "reason:item-1",
    )!;
    const item2VerdictField = submitPayload.fields.find(
      (f) => f.questionId === "verdict:item-2",
    )!;
    const item2ReasonField = submitPayload.fields.find(
      (f) => f.questionId === "reason:item-2",
    )!;
    if (
      item1VerdictField.kind !== "single_select" ||
      item2VerdictField.kind !== "single_select"
    ) {
      throw new Error("Expected single_select verdict fields");
    }

    const approveToken = item1VerdictField.options.find(
      (opt) => opt.optionId === "approve",
    )!.value;
    const rejectToken = item2VerdictField.options.find(
      (opt) => opt.optionId === "reject",
    )!.value;

    const rebuilt = teamsQuestionFormFieldErrorsResponse({
      buildModal: buildChatQuestionFormModal,
      callbackId: draft.submitActionId,
      fieldErrors: {
        [item2ReasonField.fieldId]: "Explain why you chose reject.",
      },
      interaction: formInteraction!,
      payload: submitPayload,
      values: {
        [item1VerdictField.fieldId]: approveToken,
        [item1ReasonField.fieldId]: "Looks solid",
        [item2VerdictField.fieldId]: rejectToken,
        [item2ReasonField.fieldId]: "",
      },
    });

    expect(rebuilt.action).toBe("update");
    if (rebuilt.action !== "update") {
      throw new Error("Expected action:update");
    }
    expect(rebuilt.modal.children).toContainEqual(
      expect.objectContaining({
        type: "radio_select",
        id: item1VerdictField.fieldId,
        initialOption: approveToken,
      }),
    );
    expect(rebuilt.modal.children).toContainEqual(
      expect.objectContaining({
        type: "radio_select",
        id: item2VerdictField.fieldId,
        initialOption: rejectToken,
      }),
    );
    expect(rebuilt.modal.children).toContainEqual(
      expect.objectContaining({
        type: "text_input",
        id: item1ReasonField.fieldId,
        initialValue: "Looks solid",
      }),
    );
    const allTexts = rebuilt.modal.children
      .filter((item) => item.type === "text")
      .map((item) => item.content)
      .join("\n");
    expect(allTexts).toContain(
      "Reason: Dialog draft retention: Explain why you chose reject.",
    );
    expect(allTexts).not.toContain("pcff:");
  });
});

import { describe, expect, it } from "vitest";
import {
  questionSetToAskUserQuestionsPayload,
  type AskUserQuestionsAnswer,
} from "@paperclipai/shared";
import { firstQuestionAnswerText } from "../services/headless-interaction-answer.js";

const payload = questionSetToAskUserQuestionsPayload({
  schema: "paperclip.question_set.v1",
  questions: [
    {
      id: "targets",
      prompt: "Which targets?",
      answerMode: "multi_select",
      required: true,
      options: [
        { id: "staging", label: "Staging" },
        { id: "prod", label: "Production" },
      ],
      customAnswer: { enabled: true, label: "Another target" },
    },
    { id: "reason", prompt: "Why?", answerMode: "text", required: false },
  ],
});

function answerText(...answers: AskUserQuestionsAnswer[]) {
  return firstQuestionAnswerText(payload, { version: 1, answers });
}

describe("firstQuestionAnswerText", () => {
  it("returns the labels of the selected options in question order", () => {
    expect(answerText({ questionId: "targets", optionIds: ["prod", "staging"] })).toBe(
      "Staging, Production",
    );
  });

  it("joins the selected option and the typed text", () => {
    expect(
      answerText({ questionId: "targets", optionIds: ["staging"], otherText: "after 18:00" }),
    ).toBe("Staging, after 18:00");
  });

  it("uses the typed text in place of the label of a free-text option", () => {
    const optionIds = ["paperclip_custom_answer"];
    expect(answerText({ questionId: "targets", optionIds, otherText: "the EU region" })).toBe(
      "the EU region",
    );
    expect(answerText({ questionId: "targets", optionIds })).toBe("Another target");
  });

  it("returns null when the first question has no answer", () => {
    expect(answerText()).toBeNull();
    expect(answerText({ questionId: "reason", optionIds: [], otherText: "unrelated" })).toBeNull();
  });
});

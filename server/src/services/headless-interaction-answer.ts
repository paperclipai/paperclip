import type { AskUserQuestionsPayload, AskUserQuestionsResult } from "@paperclipai/shared";

export function firstQuestionAnswerText(
  payload: AskUserQuestionsPayload | null | undefined,
  result: AskUserQuestionsResult | null | undefined,
): string | null {
  const question = payload?.questions?.[0];
  const answer = result?.answers?.find((entry) => entry.questionId === question?.id);
  if (!question || !answer) return null;

  const labels = question.options
    .filter((option) => answer.optionIds.includes(option.id))
    .filter((option) => !option.freeText || !answer.otherText)
    .map((option) => option.label);
  return [...labels, answer.otherText].filter(Boolean).join(", ") || null;
}

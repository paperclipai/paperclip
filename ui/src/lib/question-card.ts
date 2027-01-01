import type { AskUserQuestionsInteraction } from "@/lib/issue-thread-interactions";
import type { PaperclipQuestionResponse, PaperclipQuestionSet } from "@paperclipai/adapter-utils";

export function isLegacyTextQuestion(
  question: AskUserQuestionsInteraction["payload"]["questions"][number],
): boolean {
  return (
    question.selectionMode === "single" &&
    question.options.length === 1 &&
    question.options[0]?.freeText === true
  );
}

export function questionSetForInteraction(
  interaction: AskUserQuestionsInteraction,
): PaperclipQuestionSet {
  if (interaction.payload.questionSet) return interaction.payload.questionSet;
  return {
    schema: "paperclip.question_set.v1",
    ...(interaction.title ? { title: interaction.title } : {}),
    ...(interaction.payload.submitLabel
      ? { submitLabel: interaction.payload.submitLabel }
      : {}),
    questions: interaction.payload.questions.map((question) => {
      const freeText = question.options.find(
        (option) => option.freeText === true,
      );
      if (isLegacyTextQuestion(question)) {
        return { id: question.id, prompt: question.prompt, helpText: question.helpText ?? undefined,
          required: question.required === true, answerMode: "text" as const };
      }
      return {
        id: question.id,
        prompt: question.prompt,
        ...(question.helpText ? { helpText: question.helpText } : {}),
        required: question.required === true,
        answerMode:
          question.selectionMode === "multi"
            ? ("multi_select" as const)
            : ("single_select" as const),
        options: question.options
          .filter((option) => option.freeText !== true)
          .map((option) => ({
            id: option.id,
            label: option.label,
            ...(option.description ? { description: option.description } : {}),
          })),
        ...(freeText
          ? {
              customAnswer: {
                enabled: true as const,
                label: freeText.label,
                ...(freeText.description
                  ? { placeholder: freeText.description }
                  : {}),
              },
            }
          : { customAnswer: { enabled: question.allowOther !== false } }),
      };
    }),
  };
}

export function questionResponseForInteraction(
  interaction: AskUserQuestionsInteraction,
  questionSet: PaperclipQuestionSet,
): PaperclipQuestionResponse | null {
  if (!interaction.result?.answers) return null;
  return {
    schema: "paperclip.question_response.v1",
    answers: Object.fromEntries(
      interaction.result.answers.map((answer) => {
        const question = questionSet.questions.find(
          (candidate) => candidate.id === answer.questionId,
        );
        return [
          answer.questionId,
          question?.answerMode === "text"
            ? { ...(answer.otherText ? { text: answer.otherText } : {}) }
            : {
                selectedOptionIds: answer.optionIds,
                ...(answer.otherText ? { customText: answer.otherText } : {}),
              },
        ];
      }),
    ),
  };
}

export function questionCardTitle(interaction: AskUserQuestionsInteraction): string {
  return (
    interaction.title?.trim() ||
    interaction.payload.questionSet?.title?.trim() ||
    interaction.payload.title?.trim() ||
    "Questions"
  );
}

export function questionCardDescription(
  interaction: AskUserQuestionsInteraction,
  questionSet: PaperclipQuestionSet,
): string | undefined {
  const setDescription = questionSet.description?.trim();
  if (setDescription) return questionSet.description;
  const rawSummary = interaction.summary;
  const summary = rawSummary?.trim();
  if (!rawSummary || !summary) return undefined;
  const title = questionCardTitle(interaction);
  if (summary === title) return undefined;
  if (
    questionSet.questions.some(
      (question) =>
        question.prompt.trim() === summary ||
        question.helpText?.trim() === summary,
    )
  ) {
    return undefined;
  }
  return rawSummary;
}

export function hasTextConstraints(question: PaperclipQuestionSet["questions"][number]): boolean {
  const rules = question.textValidation;
  return Boolean(rules && (rules.pattern || rules.minLength != null || rules.maxLength != null
    || rules.inputType === "number" || rules.inputType === "integer"));
}

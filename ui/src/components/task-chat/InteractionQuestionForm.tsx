import { onboardingWelcomeQuestionPayload, type AskUserQuestionsAnswer, type AskUserQuestionsInteraction } from "@paperclipai/shared";
import type { PaperclipQuestionResponse, PaperclipQuestionSet } from "@paperclipai/adapter-utils";
import { isOnboardingWelcomeChoice } from "@/lib/onboarding-chat";
import { QuestionForm, type QuestionFormProps } from "./QuestionForm";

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
          : question.allowOther !== false ? { customAnswer: { enabled: true as const } } : {}),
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

export function InteractionQuestionForm({
  interaction,
  onSubmitInteractionAnswers,
  onCancelInteraction,
  errorMessage,
  draftKey,
  onUploadImage,
  mentions,
  draftView,
  ...presentation
}: Pick<QuestionFormProps, "presentation" | "footerSlot" | "promptStated" | "draftView"> & {
  interaction: AskUserQuestionsInteraction;
  onSubmitInteractionAnswers?: (interaction: AskUserQuestionsInteraction, answers: AskUserQuestionsAnswer[]) => Promise<void> | void;
  onCancelInteraction?: (interaction: AskUserQuestionsInteraction) => Promise<void> | void;
  errorMessage: (error: unknown) => string;
  draftKey?: string;
  onUploadImage?: QuestionFormProps["imageUploadHandler"];
  mentions?: QuestionFormProps["mentions"];
}) {
  const questionSet = isOnboardingWelcomeChoice(interaction) ? onboardingWelcomeQuestionPayload().questionSet! : questionSetForInteraction(interaction);
  const [startingPoint, taskDescription] = questionSet.questions;
  const taskOption = isOnboardingWelcomeChoice(interaction)
    ? startingPoint?.options?.find(option => option.id === "do_task")
    : undefined;
  const inlineTask = startingPoint && taskOption && taskDescription?.id === "task_description";
  const formSet = inlineTask ? {
    ...questionSet,
    questions: [{
      ...startingPoint,
      options: startingPoint.options?.filter(option => option.id !== taskOption.id),
      customAnswer: { enabled: true as const, label: taskOption.label, placeholder: taskDescription.prompt },
    }],
  } : questionSet;
  const initialResponse = questionResponseForInteraction(
    interaction,
    questionSet,
  );
  return (
    <QuestionForm
      id={interaction.id}
      questionSet={formSet}
      initialResponse={initialResponse}
      {...presentation}
      draftView={draftView}
      draftKey={draftKey}
      disabled={!onSubmitInteractionAnswers}
      imageUploadHandler={onUploadImage}
      mentions={mentions}
      onSubmit={async (response) => {
        const answers: AskUserQuestionsAnswer[] = formSet.questions.flatMap(
          (question) => {
            const answer = response.answers[question.id];
            const otherText =
              question.answerMode === "text"
                ? (interaction.payload.questionSet ? answer?.text : answer?.text?.trim())
                : answer?.customText?.trim();
            if (inlineTask && otherText) {
              return [
                { questionId: question.id, optionIds: [taskOption.id] },
                { questionId: taskDescription.id, optionIds: [], otherText },
              ];
            }
            return {
              questionId: question.id,
              optionIds:
                question.answerMode === "text"
                  ? []
                  : (answer?.selectedOptionIds ?? []),
              ...(otherText || (question.answerMode === "text" && otherText !== undefined) ? { otherText } : {}),
            };
          },
        );
        try {
          await onSubmitInteractionAnswers?.(interaction, answers);
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") throw error;
          throw new Error(errorMessage(error));
        }
      }}
      onCancel={
        onCancelInteraction
          ? async () => {
              try {
                await onCancelInteraction(interaction);
              } catch (error) {
                if (error instanceof DOMException && error.name === "AbortError") throw error;
                throw new Error(errorMessage(error));
              }
            }
          : undefined
      }
    />
  );
}

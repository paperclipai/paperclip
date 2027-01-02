import { onboardingWelcomeQuestionPayload, type AskUserQuestionsAnswer, type AskUserQuestionsInteraction } from "@paperclipai/shared";
import { isOnboardingWelcomeChoice } from "@/lib/onboarding-chat";
import { QuestionForm, type QuestionFormProps } from "./QuestionForm";

import {
  questionCardDescription,
  questionResponseForInteraction,
  questionSetForInteraction,
} from "@/lib/question-card";

export { questionSetForInteraction } from "@/lib/question-card";

export function InteractionQuestionForm({
  interaction,
  onSubmitInteractionAnswers,
  onCancelInteraction,
  errorMessage,
  draftKey,
  onUploadImage,
  mentions,
  draftView,
  summaryStated = false,
  ...presentation
}: Pick<QuestionFormProps, "presentation" | "headerTitle" | "footerSlot" | "promptStated" | "draftView"> & {
  interaction: AskUserQuestionsInteraction;
  onSubmitInteractionAnswers?: (interaction: AskUserQuestionsInteraction, answers: AskUserQuestionsAnswer[]) => Promise<void> | void;
  onCancelInteraction?: (interaction: AskUserQuestionsInteraction) => Promise<void> | void;
  errorMessage: (error: unknown) => string;
  draftKey?: string;
  onUploadImage?: QuestionFormProps["imageUploadHandler"];
  mentions?: QuestionFormProps["mentions"];
  summaryStated?: boolean;
}) {
  const baseQuestionSet = isOnboardingWelcomeChoice(interaction) ? onboardingWelcomeQuestionPayload().questionSet! : questionSetForInteraction(interaction);
  const resolvedDescription = presentation.presentation === "decision" || summaryStated
    ? baseQuestionSet.description
    : questionCardDescription(interaction, baseQuestionSet);
  const questionSet = resolvedDescription && resolvedDescription !== baseQuestionSet.description
    ? { ...baseQuestionSet, description: resolvedDescription }
    : baseQuestionSet;
  const [startingPoint, taskDescription] = questionSet.questions;
  const taskOption = isOnboardingWelcomeChoice(interaction)
    ? startingPoint?.options?.find(option => option.id === "do_task")
    : undefined;
  const inlineTask = startingPoint && taskOption && taskDescription?.id === "task_description";
  const formSet = inlineTask ? { ...questionSet, questions: [startingPoint] } : questionSet;
  const initialResponse = questionResponseForInteraction(
    interaction,
    questionSet,
  );
  return (
    <QuestionForm
      id={interaction.id}
      questionSet={formSet}
      initialResponse={initialResponse}
      implicitCustomAnswer={Boolean(inlineTask)}
      inlineTextOption={inlineTask ? { questionId: startingPoint.id, optionId: taskOption.id, followUp: taskDescription } : undefined}
      {...presentation}
      draftView={draftView}
      draftKey={draftKey}
      serverChecksPatterns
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
            if (inlineTask && answer?.selectedOptionIds?.includes(taskOption.id)) {
              return [
                { questionId: question.id, optionIds: [taskOption.id] },
                { questionId: taskDescription.id, optionIds: [], otherText: response.answers[taskDescription.id]?.text?.trim() },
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
          throw new Error(errorMessage(error), { cause: error });
        }
      }}
      onCancel={
        onCancelInteraction
          ? async () => {
              try {
                await onCancelInteraction(interaction);
              } catch (error) {
                if (error instanceof DOMException && error.name === "AbortError") throw error;
                throw new Error(errorMessage(error), { cause: error });
              }
            }
          : undefined
      }
    />
  );
}

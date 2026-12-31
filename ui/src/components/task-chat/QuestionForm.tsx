import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Loader2,
  Search,
} from "lucide-react";
import type {
  PaperclipQuestionResponse,
  PaperclipQuestionSet,
} from "@paperclipai/adapter-utils";
import type { MentionOption } from "@/components/MarkdownEditor";
import { DecisionCardFooter } from "@/components/DecisionCardFooter";
import { MarkdownBody } from "@/components/MarkdownBody";
import { ImageGalleryModal, type GalleryMediaItem } from "@/components/ImageGalleryModal";
import { IssueGalleryContext } from "@/context/IssueGalleryContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InteractionSuccessIcon } from "@/components/InteractionSuccessBurst";
import { armInteractionCelebration, clearInteractionCelebration, useCelebrationTrigger } from "@/lib/interaction-celebration";
import { retireQuestionDraft, useQuestionDraft, type QuestionDraft, type QuestionView } from "@/lib/question-draft";
import { cn } from "@/lib/utils";
import {
  TaskChatComposerTakeoverControls,
  useTaskChatComposerTakeoverActions,
} from "./TaskChatComposerTakeoverContext";
import { questionImages } from "./question-images";
import { hasTextConstraints } from "@/lib/question-card";
import { TaskChatComposerTakeoverField, openTakeoverField } from "./TaskChatComposerTakeoverField";
import { markdownToPlainText } from "@/lib/markdown-plain-text";
import { TaskChatRichInput } from "./TaskChatRichInput";
import { matchSafeQuestionValidationPattern } from "./question-validation-pattern";

export { QuestionResponseSummary } from "./QuestionAnswerValue";

type Question = PaperclipQuestionSet["questions"][number];
type Answer = PaperclipQuestionResponse["answers"][string];

/**
 * A form-level message, tagged with whether answering a question resolves it.
 *
 * Only a missing-answer complaint is something a selection can settle. A send
 * that failed is not: the answers are still unsent, so the message has to
 * outlive the next click rather than disappear the moment the reader touches
 * an option.
 */
type FormError = { message: string; fromMissingAnswer?: boolean };


export interface QuestionFormProps {
  footerSlot?: ReactNode;
  headerTitle?: string;
  id: string;
  presentation?: "default" | "decision";
  /** A decision card's ask already is this (single) question's prompt. */
  promptStated?: boolean;
  questionSet: PaperclipQuestionSet;
  initialResponse?: PaperclipQuestionResponse | null;
  implicitCustomAnswer?: boolean;
  inlineTextOption?: { questionId: string; optionId: string; followUp: Question };
  draftKey?: string;
  draftView?: QuestionView;
  serverChecksPatterns?: boolean;
  disabled?: boolean;
  imageUploadHandler?: (file: File) => Promise<string>;
  mentions?: MentionOption[];
  onSubmit: (response: PaperclipQuestionResponse) => void | Promise<void>;
  /**
   * Resolves the request itself (a timeline card cancelling the interaction).
   * Inside the composer takeover the form falls back to dismissing the
   * takeover, which returns the plain composer without touching the request.
   */
  onCancel?: () => void | Promise<void>;
}

function activeAnswer(answer: Answer, customActive: boolean | undefined): Answer {
  if (customActive || answer.customText === undefined) return answer;
  const { customText: _hidden, ...active } = answer;
  return active;
}

function answerHasValue(answer: Answer | undefined): boolean {
  return Boolean(
    answer?.text?.trim() ||
    answer?.customText?.trim() ||
    answer?.selectedOptionIds?.length,
  );
}

function answerError(
  question: Question,
  answer: Answer | undefined,
  serverChecksPatterns = false,
): string | null {
  if (question.required && !answerHasValue(answer))
    return "This question is required.";
  if (
    question.answerMode !== "text" &&
    answer?.customText !== undefined &&
    !answer.customText.trim()
  ) {
    return "Enter a custom answer.";
  }
  const value =
    question.answerMode === "text" ? answer?.text : answer?.customText;
  if (value == null || value.length === 0) return null;
  const validation = question.textValidation;
  if (validation?.minLength != null && value.length < validation.minLength)
    return `Enter at least ${validation.minLength} characters.`;
  if (validation?.maxLength != null && value.length > validation.maxLength)
    return `Enter no more than ${validation.maxLength} characters.`;
  if (validation?.pattern) {
    const result = matchSafeQuestionValidationPattern(validation.pattern, value);
    if (result === "unsupported" && !serverChecksPatterns)
      return "This question has an unsupported validation pattern.";
    if (result === "no_match") return "Use the requested format.";
  }
  if (
    validation?.inputType === "number" ||
    validation?.inputType === "integer"
  ) {
    const numeric = Number(value);
    if (
      !Number.isFinite(numeric) ||
      (validation.inputType === "integer" && !Number.isInteger(numeric))
    ) {
      return `Enter a valid ${validation.inputType}.`;
    }
    if (validation.minimum != null && numeric < validation.minimum)
      return `Enter a value of at least ${validation.minimum}.`;
    if (validation.maximum != null && numeric > validation.maximum)
      return `Enter a value no greater than ${validation.maximum}.`;
  }
  return null;
}

function isInteractiveOptionChild(target: EventTarget | null, container: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const interactive = target.closest(
    "a, button, [data-markdown-image], input, textarea, [contenteditable='true']",
  );
  return Boolean(interactive && interactive !== container && container.contains(interactive));
}

function SelectOption({
  id,
  label,
  description,
  recommended,
  selected,
  multiple,
  disabled,
  onClick,
  onImageClick,
}: {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  selected: boolean;
  multiple: boolean;
  disabled: boolean;
  onClick: () => void;
  onImageClick?: (src: string, image: HTMLImageElement) => void;
}) {
  return (
    <div
      id={id}
      role={multiple ? "checkbox" : "radio"}
      aria-checked={selected}
      aria-disabled={disabled ? "true" : undefined}
      tabIndex={disabled ? -1 : 0}
      className={cn(
        "tc-question-option flex w-full cursor-pointer items-start gap-2 rounded-md px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-60",
        selected
          ? uiStyle("bg-foreground/5", "bg-selected")
          : recommended
            ? "bg-muted/50"
            : uiStyle("hover:bg-muted/40", "hover:bg-muted-highlight"),
      )}
      data-selected={selected ? "true" : "false"}
      data-recommended={recommended ? "true" : "false"}
      onClick={(event) => {
        if (disabled) return;
        if (isInteractiveOptionChild(event.target, event.currentTarget)) return;
        onClick();
      }}
      onKeyDown={(event) => {
        if (disabled) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        if (isInteractiveOptionChild(event.target, event.currentTarget)) return;
        event.preventDefault();
        onClick();
      }}
    >
      <span
        aria-hidden
        className="flex h-5 shrink-0 items-center"
      >
        <span
          className={cn(
            "tc-option-indicator flex h-4 w-4 items-center justify-center border",
            multiple ? "rounded-sm" : "rounded-full",
            selected
              ? uiStyle("border-primary bg-primary text-primary-foreground", "border-interactive bg-interactive text-background")
              : uiStyle("border-muted-foreground/50", "border-input"),
          )}
          data-selected={selected ? "true" : "false"}
        >
          {selected ? (
            multiple ? (
              <Check className="h-3 w-3" />
            ) : (
              <span className="h-1.5 w-1.5 rounded-full bg-current" />
            )
          ) : null}
        </span>
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium leading-5 text-foreground">
          <MarkdownBody
            mediaMode="render"
            linkIssueReferences={true}
            onImageClick={onImageClick}
            className="tc-question-markdown-inline"
          >
            {label}
          </MarkdownBody>
          {recommended ? (
            <span className="ml-1.5 inline-flex shrink-0 align-middle rounded-sm bg-background/70 px-1.5 py-0.5 text-(length:--text-micro) leading-3 font-medium text-muted-foreground">
              Recommended
            </span>
          ) : null}
        </span>
        {description ? (
          <div className="mt-0.5 text-xs leading-4 text-muted-foreground">
            <MarkdownBody
              mediaMode="render"
              linkIssueReferences={true}
              onImageClick={onImageClick}
              className="tc-question-markdown"
            >
              {description}
            </MarkdownBody>
          </div>
        ) : null}
      </span>
    </div>
  );
}

function restoreQuestionDraft(
  draft: QuestionDraft,
  questionSet: PaperclipQuestionSet,
  inlineOption?: QuestionFormProps["inlineTextOption"],
): QuestionDraft {
  let next = draft;
  for (const question of questionSet.questions) {
    if (question.answerMode !== "text") continue;
    const answer = next.answers[question.id];
    if (answer && answer.text === undefined && answer.customText !== undefined && next.customActive[question.id] !== false) {
      const { customText, ...rest } = answer;
      next = {
        ...next,
        answers: {
          ...next.answers,
          [question.id]: { ...rest, text: customText },
        },
        customActive: { ...next.customActive, [question.id]: false },
      };
    }
  }
  if (!inlineOption) return next;
  const { questionId, optionId, followUp } = inlineOption;
  if (next.answers[followUp.id] || !next.customActive[questionId]) return next;
  return {
    ...next,
    answers: {
      ...next.answers,
      [questionId]: { selectedOptionIds: [optionId] },
      [followUp.id]: { text: next.answers[questionId]?.customText ?? "" },
    },
    customActive: { ...next.customActive, [questionId]: false },
  };
}

export function QuestionForm(props: QuestionFormProps) {
  // Takeovers can reuse this component for another pending request. Remount
  // before draft persistence runs so one request cannot overwrite another.
  return <QuestionFormForRequest key={JSON.stringify([props.id, props.draftKey])} {...props} />;
}

function QuestionFormForRequest({
  footerSlot,
  headerTitle,
  id,
  presentation = "default",
  promptStated = false,
  questionSet,
  initialResponse,
  implicitCustomAnswer = false,
  inlineTextOption,
  draftKey,
  draftView,
  serverChecksPatterns = false,
  disabled = false,
  imageUploadHandler,
  mentions,
  onSubmit,
  onCancel,
}: QuestionFormProps) {
  const imageKey = draftKey ?? id;
  const images = useMemo(() => questionImages(imageKey), [imageKey]);
  const takeoverActions = useTaskChatComposerTakeoverActions();
  // A provider default is an editable draft only. An existing response or
  // saved draft, including an explicitly cleared value, always wins. State
  // initialization runs once so request refreshes cannot replace user edits.
  const sharedDraft = useQuestionDraft(
    draftKey, draftView, questionSet.questions.length, () => ({
      page: 0,
      answers: initialResponse?.answers ?? Object.fromEntries(questionSet.questions
        .filter(question => question.answerMode === "text" && question.initialText !== undefined)
        .map(question => [question.id, { text: question.initialText! }])),
      customActive: Object.fromEntries(Object.entries(initialResponse?.answers ?? {})
        .filter(([, answer]) => answer.customText !== undefined)
        .map(([id]) => [id, true])),
    }),
  );
  const { page, answers, customActive } = restoreQuestionDraft(sharedDraft.draft, questionSet, inlineTextOption);
  function latestDraft() {
    return restoreQuestionDraft(sharedDraft.latestDraft(), questionSet, inlineTextOption);
  }
  function update(change: (draft: QuestionDraft) => QuestionDraft, isAnswerEdit = true) {
    return sharedDraft.update(current => change(restoreQuestionDraft(current, questionSet, inlineTextOption)), isAnswerEdit);
  }

  const [pageDirection, setPageDirection] = useState<"next" | "prev" | null>(null);
  // In the composer takeover the open answer field has the message box's place.
  // Elsewhere the fields stay inside the card, and this is not used.
  const [fieldOpen, setFieldOpen] = useState(false);
  function setPage(nextPage: number) {
    // The next written answer keeps the field, so a phone's keyboard stays open.
    if (questionSet.questions[nextPage]?.answerMode !== "text") setFieldOpen(false);
    setPageDirection(nextPage > page ? "next" : nextPage < page ? "prev" : null);
    update(current => ({ ...current, page: nextPage }), false);
  }
  const [working, setWorking] = useState<"submit" | "cancel" | null>(null);
  const { celebrating, triggerCelebration } = useCelebrationTrigger();
  const [inputUploading, setInputUploading] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [attemptedQuestions, setAttemptedQuestions] = useState<Record<string, boolean>>({});
  const openGallery = useContext(IssueGalleryContext);
  const [lightboxImage, setLightboxImage] = useState<GalleryMediaItem | null>(null);
  const lightboxTriggerRef = useRef<HTMLImageElement | null>(null);
  const handleImageClick = useCallback(
    (src: string, element: HTMLImageElement) => {
      if (openGallery?.(src)) return;
      lightboxTriggerRef.current = element;
      setLightboxImage({
        id: src,
        contentPath: src,
        contentType: "image/*",
        originalFilename: element.alt || "Image",
      });
    },
    [openGallery],
  );
  const promptRef = useRef<HTMLDivElement>(null);
  const previousPage = useRef(page);

  useEffect(() => {
    if (previousPage.current !== page) {
      if (!fieldOpen) promptRef.current?.focus();
      previousPage.current = page;
    }
  }, [fieldOpen, page]);

  const [filters, setFilters] = useState<Record<string, string>>({});

  const question = questionSet.questions[page];
  const validationErrors = useMemo(
    () =>
      Object.fromEntries(
        questionSet.questions.map((candidate) => [
          candidate.id,
          answerError(candidate, activeAnswer(answers[candidate.id] ?? {}, customActive[candidate.id]), serverChecksPatterns),
        ]),
      ),
    [answers, customActive, questionSet.questions, serverChecksPatterns],
  );
  if (!question)
    return (
      <p className="text-sm text-muted-foreground">
        No answerable questions were provided.
      </p>
    );
  const answer = answers[question.id] ?? {};
  const selected = answer.selectedOptionIds ?? [];
  const multiple = question.answerMode === "multi_select";
  const allowsCustom =
    question.answerMode !== "text" &&
    (question.customAnswer?.enabled ?? implicitCustomAnswer);
  const isCustomActive = customActive[question.id] === true;
  const optionFilter = filters[question.id]?.trim().toLowerCase() ?? "";
  const visibleOptions = (question.options ?? []).filter(
    (option) =>
      !optionFilter ||
      option.label.toLowerCase().includes(optionFilter) ||
      option.description?.toLowerCase().includes(optionFilter),
  );

  function updateAnswer(next: Answer, active = isCustomActive, keepInlineText = true) {
    update(current => ({
      ...current,
      answers: {
        ...current.answers,
        ...(keepInlineText || !inlineTextOption ? {} : { [inlineTextOption.followUp.id]: { text: "" } }),
        [question.id]: next,
      },
      customActive: { ...current.customActive, [question.id]: active },
    }));
    if (answerError(question, activeAnswer(next, active), serverChecksPatterns) == null) {
      setError((current) => current?.fromMissingAnswer ? null : current);
    }
  }

  function toggleOption(optionId: string) {
    if (disabled || working || inputUploading) return;
    const opensField = Boolean(takeoverActions) && inlineTextOption?.questionId === question.id && inlineTextOption.optionId === optionId;
    // A selected option whose field was left closed opens again.
    if (opensField && !fieldOpen && selected.includes(optionId)) {
      openTakeoverField(() => setFieldOpen(true));
      return;
    }
    const optionIds = multiple
      ? selected.includes(optionId)
        ? selected.filter((candidate) => candidate !== optionId)
        : [...selected, optionId]
      : [optionId];
    const nextAnswer = {
      ...answer,
      selectedOptionIds: optionIds,
    };
    const select = () => updateAnswer(nextAnswer, multiple && isCustomActive, !inlineTextOption || optionIds.includes(inlineTextOption.optionId));
    if (opensField && optionIds.includes(optionId)) {
      openTakeoverField(() => {
        select();
        setFieldOpen(true);
      });
    } else {
      select();
      if (opensField || !multiple) setFieldOpen(false);
    }
    if (!multiple) {
      // Picking an option answers the question; it does not navigate. Moving on
      // stays an explicit act — Next, the pagination arrows, or Submit — so a
      // misclick never costs the reader the page they were still reading.
      //
      // Clear only the complaint this selection actually answers. A failed send
      // has to survive it, or the last page quietly loses the one sign that the
      // answers never left.
      setError((current) => (current?.fromMissingAnswer ? null : current));
    }
  }

  function toggleCustom() {
    if (disabled || working || inputUploading) return;
    // In the takeover a selected write-in whose field is closed opens again.
    const active = !multiple || !isCustomActive || Boolean(takeoverActions && !fieldOpen);
    const select = () => updateAnswer({
      ...answer,
      ...(!multiple && active ? { selectedOptionIds: [] } : {}),
      ...(active ? { customText: answer.customText ?? "" } : {}),
    }, active, false);
    if (takeoverActions && active) {
      openTakeoverField(() => {
        select();
        setFieldOpen(true);
      });
    } else {
      select();
      setFieldOpen(false);
    }
  }

  /** Back to the message box: the write-in that opened the field is no longer chosen, but its text stays. */
  function closeField() {
    if (isCustomActive) updateAnswer(answer, false);
    else if (inlineField) {
      updateAnswer({ ...answer, selectedOptionIds: selected.filter(id => id !== inlineTextOption!.optionId) });
    }
    setFieldOpen(false);
  }

  async function submit(draft = latestDraft()) {
    if (disabled || working || inputUploading) return;
    const responseAnswers = Object.fromEntries(Object.entries(draft.answers)
      .map(([id, answer]) => [id, activeAnswer(answer, draft.customActive[id])]));
    const invalidIndex = questionSet.questions.findIndex(
      (candidate) =>
        answerError(candidate, responseAnswers[candidate.id], serverChecksPatterns) != null,
    );
    if (invalidIndex >= 0) {
      setAttemptedQuestions((current) => ({ ...current, [questionSet.questions[invalidIndex]!.id]: true }));
      // A required answer is missing: the pagination arrows browse without
      // validating, and a restored draft can land past it. Go back to that
      // question and say so rather than dropping the send.
      setPage(invalidIndex);
      setError({
        message: `Question ${invalidIndex + 1} needs an answer before you can send.`,
        fromMissingAnswer: true,
      });
      return;
    }
    setWorking("submit");
    setError(null);
    armInteractionCelebration(id);
    try {
      await images.send(async () => {
        const prepared = structuredClone(responseAnswers);
        for (const answer of Object.values(prepared)) {
          if (answer.text) answer.text = await images.prepare(answer.text, imageUploadHandler);
          if (answer.customText) answer.customText = await images.prepare(answer.customText, imageUploadHandler);
        }
        return { schema: "paperclip.question_response.v1" as const, answers: prepared };
      }, onSubmit);
      retireQuestionDraft(draftKey);
      triggerCelebration(id);
      await images.clear();
    } catch (cause) {
      clearInteractionCelebration(id);
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      const rejectedIndex = questionSet.questions.findIndex((candidate) =>
        cause instanceof Error && cause.message.startsWith(`Question ${candidate.id} does not match the required format`));
      if (rejectedIndex >= 0) setPage(rejectedIndex);
      setError({
        message: rejectedIndex >= 0
          ? "Use the requested format."
          : cause instanceof Error
            ? cause.message
            : "The answers could not be submitted.",
      });
    } finally {
      setWorking(null);
    }
  }

  async function cancel() {
    if (!onCancel || disabled || working || inputUploading) return;
    setWorking("cancel");
    setError(null);
    try {
      await onCancel();
      retireQuestionDraft(draftKey);
      await images.clear();
    } catch (cause) {
      setError({
        message:
          cause instanceof Error
            ? cause.message
            : "The questions could not be cancelled.",
      });
    } finally {
      setWorking(null);
    }
  }

  const inlineField = inlineTextOption?.questionId === question.id && selected.includes(inlineTextOption.optionId)
    ? inlineTextOption.followUp : undefined;
  const currentError = inlineField && !answers[inlineField.id]?.text?.trim()
    ? inlineField.prompt : validationErrors[question.id];
  const errorMessage = error?.message ?? null;
  const isLastPage = page === questionSet.questions.length - 1;
  const submitLabel = isLastPage ? (questionSet.submitLabel ?? "Submit answers") : "Next";
  const busy = disabled || working != null || inputUploading;
  // Cancel resolves the request when the host owns that; otherwise it just
  // closes the composer takeover so the user can type freely.
  const cancelAction = onCancel
    ? () => void cancel()
    : takeoverActions?.dismiss;

  /** Leaves the current question unanswered and moves on (or sends). */
  function skipQuestion() {
    if (busy) return;
    if (!isLastPage) setPageDirection("next");
    // As in setPage, a next written answer keeps an open field.
    if (questionSet.questions[page + 1]?.answerMode !== "text") setFieldOpen(false);
    const next = update(current => {
      const { [question.id]: _skipped, ...remaining } = current.answers;
      return {
        page: isLastPage ? page : page + 1,
        answers: remaining,
        customActive: { ...current.customActive, [question.id]: false },
      };
    });
    if (isLastPage) void submit(next);
  }
  const pagination =
    questionSet.questions.length > 1 ? (
      <nav
        className="flex shrink-0 items-center gap-1"
        aria-label="Question pagination"
      >
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Previous question"
          disabled={busy || page === 0}
          onClick={() => setPage(page - 1)}
        >
          <ChevronLeft aria-hidden />
        </Button>
        <span key={page} className="tc-question-page-counter min-w-10 text-center tabular-nums">
          {page + 1} of {questionSet.questions.length}
        </span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Next question"
          // The arrows browse; they do not validate. A send that finds an
          // earlier answer missing returns to that question (see submit).
          disabled={busy || isLastPage}
          onClick={() => setPage(page + 1)}
        >
          <ChevronRight aria-hidden />
        </Button>
      </nav>
    ) : null;

  function progressOrSubmit() {
    if (busy) return;
    if (currentError) {
      setAttemptedQuestions((current) => ({ ...current, [question.id]: true }));
      return;
    }
    if (!isLastPage) {
      setPage(page + 1);
      return;
    }
    void submit();
  }
  // A Needs You decision card renders the question directly under the card's
  // ask, numbered when there are several, without a nested inset container.
  const decision = presentation === "decision";
  const answerInput = question.answerMode === "text" ? {
    plainText: hasTextConstraints(question),
    ariaLabelledBy: `${id}-${question.id}-prompt`,
    testId: "question-text-answer-composer",
    value: answer.text ?? "",
    disabled: disabled || working != null,
    onChange: (text: string) => updateAnswer({ text }),
    placeholder: decision ? "Add context for the agent…" : "Write your answer",
    attachAriaLabel: `Attach image to answer for ${question.prompt}`,
  } : inlineField ? {
    plainText: hasTextConstraints(inlineField),
    ariaLabelledBy: `${id}-${question.id}-${inlineTextOption!.optionId}`,
    testId: "question-option-answer-composer",
    value: answers[inlineField.id]?.text ?? "",
    disabled: busy,
    onChange: (text: string) => update(current => ({ ...current, answers: { ...current.answers, [inlineField.id]: { text } } })),
    placeholder: inlineField.prompt,
    attachAriaLabel: `Attach image to answer for ${inlineField.prompt}`,
  } : isCustomActive && allowsCustom ? {
    plainText: hasTextConstraints(question),
    ariaLabelledBy: `${id}-${question.id}-prompt`,
    testId: "question-other-answer-composer",
    value: answer.customText ?? "",
    disabled: disabled || working != null,
    onChange: (customText: string) => updateAnswer({ ...answer, customText }),
    placeholder: question.customAnswer?.placeholder ?? "Type your answer",
    attachAriaLabel: `Attach image to other answer for ${question.prompt}`,
  } : null;
  const inputProps = answerInput && {
    ...answerInput,
    questionAnswer: true,
    imageUploadHandler: imageUploadHandler && images.stage,
    imagePreviewHandler: images.preview,
    mentions,
    onUploadingChange: setInputUploading,
  };
  const fieldShown = Boolean(takeoverActions && fieldOpen && inputProps);
  // The card shows what a closed field holds, so the answer can be checked.
  const closedFieldText = takeoverActions && !fieldShown && answerInput?.value
    ? markdownToPlainText(answerInput.value) : undefined;
  const attemptedError = currentError && attemptedQuestions[question.id] ? currentError : null;
  const inlineHeader = Boolean(headerTitle && !takeoverActions);
  const body = <>
      {questionSet.description ? (
        <div
          role="region"
          aria-label="Question context"
          tabIndex={0}
          className={cn("max-h-96 overflow-auto text-muted-foreground", decision ? "text-xs" : "mb-3 text-sm")}
        >
          <MarkdownBody
            mediaMode="render"
            linkIssueReferences={true}
            onImageClick={handleImageClick}
            className="tc-question-markdown"
          >
            {questionSet.description}
          </MarkdownBody>
        </div>
      ) : null}
      {question.answerMode === "text" && !decision && !takeoverActions ? (
        <div className="mb-2 flex items-center gap-3 text-xs text-muted-foreground">
          {question.answerMode === "text" ? <span>Write an answer</span> : null}
        </div>
      ) : null}
      {pagination && !inlineHeader ? (
        takeoverActions ? (
          <TaskChatComposerTakeoverControls>
            {pagination}
          </TaskChatComposerTakeoverControls>
        ) : (
          <div className={cn("flex justify-end text-xs text-muted-foreground", !decision && "mb-2")}>
            {pagination}
          </div>
        )
      ) : null}
      <div>
        {question.header && !decision ? (
          <p className="mb-1 text-xs font-medium text-muted-foreground">
            {question.header}
          </p>
        ) : null}
        <div ref={promptRef} tabIndex={-1} className={cn("leading-5", decision ? "text-(length:--text-compact)" : "text-sm", decision && promptStated && "sr-only", uiRefresh && decision && !promptStated && "flex flex-wrap items-baseline justify-between gap-x-2")}>
          <div id={`${id}-${question.id}-prompt`} className="flex items-start gap-1 font-medium text-foreground">
            {decision && questionSet.questions.length > 1 ? <span className="shrink-0 tabular-nums">{page + 1}.</span> : null}
            <MarkdownBody
              mediaMode="render"
              linkIssueReferences={true}
              onImageClick={handleImageClick}
              className={cn("tc-question-markdown min-w-0", decision && "text-(length:--text-compact)")}
            >
              {question.prompt}
            </MarkdownBody>
          </div>
          {decision ? <span aria-hidden className={cn("text-muted-foreground", uiRefresh && "text-xs")}>
            {uiRefresh ? null : " · "}{question.required ? "Required" : "Optional"}
          </span> : null}
        </div>
        {question.helpText ? (
          <div className="mt-1 text-xs leading-4 text-muted-foreground">
            <MarkdownBody
              mediaMode="render"
              linkIssueReferences={true}
              onImageClick={handleImageClick}
              className="tc-question-markdown"
            >
              {question.helpText}
            </MarkdownBody>
          </div>
        ) : null}
      </div>
      {question.answerMode === "text" ? (
        takeoverActions ? (
          fieldShown ? null : (
            <button
              type="button"
              data-testid="question-text-answer-open"
              aria-describedby={`${id}-${question.id}-prompt`}
              disabled={busy}
              onClick={() => openTakeoverField(() => setFieldOpen(true))}
              className="mt-3 flex min-h-11 w-full cursor-pointer items-center rounded-md bg-muted/35 px-3 text-left text-sm text-muted-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="truncate">{closedFieldText || "Write your answer"}</span>
            </button>
          )
        ) : (
          <div className={decision ? undefined : "mt-3"}>
            <TaskChatRichInput {...inputProps!} onSubmit={progressOrSubmit} />
          </div>
        )
      ) : (
        <div
          className={cn("grid grid-cols-1 gap-1.5", !decision && "mt-3")}
          role={multiple ? "group" : "radiogroup"}
          aria-labelledby={`${id}-${question.id}-prompt`}
        >
          {(question.options?.length ?? 0) > 8 ? (
            <label className="relative mb-1 block">
              <Search
                className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground"
                aria-hidden
              />
              <Input
                value={filters[question.id] ?? ""}
                onChange={(event) =>
                  setFilters((current) => ({
                    ...current,
                    [question.id]: event.target.value,
                  }))
                }
                placeholder="Filter choices"
                aria-label={`Filter choices for ${question.prompt}`}
                className="pl-8"
              />
            </label>
          ) : null}
          {visibleOptions.map((option) => (
            <SelectOption
              key={option.id}
              id={`${id}-${question.id}-${option.id}`}
              label={option.label}
              description={(option.id === inlineTextOption?.optionId && inlineField && closedFieldText) || option.description}
              recommended={option.recommended}
              selected={selected.includes(option.id)}
              multiple={multiple}
              disabled={disabled || working != null}
              onClick={() => toggleOption(option.id)}
              onImageClick={handleImageClick}
            />
          ))}
          {inlineField && !takeoverActions ? (
            <TaskChatRichInput {...inputProps!} autoFocus onSubmit={progressOrSubmit} />
          ) : null}
          {allowsCustom ? (
            <div className="space-y-1.5">
              <SelectOption
                id={`${id}-${question.id}-custom`}
                label={question.customAnswer?.label ?? "Other"}
                description={isCustomActive ? closedFieldText : undefined}
                selected={isCustomActive}
                multiple={multiple}
                disabled={disabled || working != null}
                onClick={toggleCustom}
              />
              {isCustomActive && !takeoverActions ? (
                <TaskChatRichInput {...inputProps!} autoFocus onSubmit={progressOrSubmit} />
              ) : null}
            </div>
          ) : null}
        </div>
      )}
      {attemptedError && !fieldShown ? (
        <p role="alert" className="mt-2 text-xs text-destructive">{attemptedError}</p>
      ) : null}
  </>;
  return (
    <>
      {inlineHeader ? (
        <div
          className="mb-3 flex min-w-0 items-center gap-2"
          data-testid="question-card-header"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <CircleHelp
              aria-hidden
              className="tc-question-icon h-4 w-4 shrink-0 text-muted-foreground"
            />
            <strong className="min-w-0 truncate text-sm font-medium text-foreground">
              {headerTitle}
            </strong>
          </div>
          {pagination ? (
            <div className="ml-auto flex shrink-0 items-center text-sm text-muted-foreground">
              {pagination}
            </div>
          ) : null}
        </div>
      ) : null}
      <div
        key={question.id}
        data-direction={pageDirection ?? undefined}
        data-celebrating={celebrating ? "true" : undefined}
        className="tc-question-page relative min-w-0 wrap-anywhere"
        onKeyDown={(event) => {
          if (
            disabled ||
            working ||
            event.repeat ||
            question.answerMode === "text" ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey
          )
            return;
          const target = event.target as HTMLElement;
          if (target.matches("input, textarea, [contenteditable='true']")) return;
          const optionIndex = Number.parseInt(event.key, 10) - 1;
          const option = visibleOptions[optionIndex];
          if (!option || optionIndex < 0 || optionIndex > 8) return;
          event.preventDefault();
          toggleOption(option.id);
        }}
      >
        {decision ? <div className="flex min-w-0 flex-col gap-2">{body}</div> : body}
      <div aria-live="assertive">
        {errorMessage && !fieldShown ? (
          <div className="mt-2 rounded-sm border border-destructive/60 bg-destructive/10 px-2.5 py-2 text-sm text-destructive">
            {errorMessage}
          </div>
        ) : null}
      </div>
      {fieldShown ? null : <DecisionCardFooter leading={footerSlot} className={footerSlot ? "mt-4" : "mt-3"}>
        <div className={cn(!footerSlot && "mt-3", "flex flex-wrap items-center justify-end gap-2")}>
          {cancelAction ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={cancelAction}
            >
              {working === "cancel" ? (
                <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
              ) : null}{" "}
              Cancel
            </Button>
          ) : null}
          {!question.required ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={skipQuestion}
            >
              Skip
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            data-wrap-label
            data-celebrating={celebrating ? "true" : undefined}
            className={cn(celebrating && "interaction-celebrate-button")}
            disabled={busy}
            onClick={progressOrSubmit}
          >
            {working === "submit" ? (
              <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
            ) : celebrating ? (
              <InteractionSuccessIcon
                celebrating
                variant="inline"
                celebratingClassName="h-4 w-4 shrink-0 text-current"
              />
            ) : null}
            {submitLabel}
          </Button>
        </div>
      </DecisionCardFooter>}
      {lightboxImage ? (
        <ImageGalleryModal
          items={[lightboxImage]}
          initialIndex={0}
          open
          returnFocusRef={lightboxTriggerRef}
          onOpenChange={(open) => {
            if (!open) setLightboxImage(null);
          }}
        />
      ) : null}
      </div>
      {fieldShown && inputProps ? (
        <TaskChatComposerTakeoverField
          fieldKey={`${question.id}:${inputProps.testId}`}
          label="Your answer"
          summary={markdownToPlainText(question.prompt)}
          error={errorMessage ?? attemptedError}
          submitLabel={submitLabel}
          submitDisabled={busy}
          submitting={working === "submit"}
          backDisabled={busy}
          onSubmit={progressOrSubmit}
          onBack={closeField}
          onSkip={question.required ? undefined : skipQuestion}
          input={inputProps}
        />
      ) : null}
    </>
  );
}

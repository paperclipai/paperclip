import type { PaperclipQuestionSet, PaperclipQuestionResponse } from "@paperclipai/adapter-utils";
import { hasTextConstraints } from "@/lib/question-card";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { useContext, useRef, useState } from "react";
import { MarkdownBody } from "@/components/MarkdownBody";
import { ImageGalleryModal, type GalleryMediaItem } from "@/components/ImageGalleryModal";
import { IssueGalleryContext } from "@/context/IssueGalleryContext";

export function QuestionAnswerValue({ choices, written, plain = false, onAccent = false }: {
  choices: string[];
  written?: string | null;
  plain?: boolean;
  onAccent?: boolean;
}) {
  const openGallery = useContext(IssueGalleryContext);
  const [image, setImage] = useState<GalleryMediaItem | null>(null);
  const trigger = useRef<HTMLImageElement | null>(null);
  const handleImageClick = (src: string, element: HTMLImageElement) => {
    if (openGallery?.(src)) return;
    trigger.current = element;
    setImage({ id: src, contentPath: src, contentType: "image/*", originalFilename: element.alt || "Screenshot" });
  };
  if (!choices.length && !written) return <>No answer</>;
  return <>
    {choices.length > 0 && (
      <span className="inline-flex flex-wrap items-center gap-x-1">
        {choices.map((choice, index) => (
          <span key={`${index}-${choice}`} className="inline">
            {index > 0 ? ", " : null}
            <MarkdownBody
              className={cn("tc-question-markdown-inline", onAccent && "paperclip-markdown-on-accent")}
              mediaMode="render"
              linkIssueReferences={true}
              onImageClick={handleImageClick}
            >
              {choice}
            </MarkdownBody>
          </span>
        ))}
      </span>
    )}
    {written && (plain ? <div className="whitespace-pre-wrap">{written}</div> :
      <MarkdownBody className={cn("tc-question-markdown", onAccent && "paperclip-markdown-on-accent")} softBreaks mediaMode="render" linkIssueReferences={true} onImageClick={handleImageClick}>{written}</MarkdownBody>)}
    {image && <ImageGalleryModal items={[image]} initialIndex={0} open returnFocusRef={trigger}
      onOpenChange={open => { if (!open) setImage(null); }} />}
  </>;
}

export function QuestionResponseSummary({
  questionSet,
  response,
  onAccent = false,
}: {
  questionSet: PaperclipQuestionSet;
  response: PaperclipQuestionResponse;
  onAccent?: boolean;
}) {
  return (
    <dl className={cn("grid grid-cols-1 gap-2 text-sm wrap-anywhere", ANALYTICS_MASK_CLASS)}>
      {questionSet.questions.map((question) => {
        const answer = response.answers[question.id];
        const selectedLabels = (answer?.selectedOptionIds ?? []).map(
          (optionId) =>
            question.options?.find((option) => option.id === optionId)?.label ??
            optionId,
        );
        return (
          <div key={question.id}>
            <dt>
              {question.header ? (
                <span className={cn("block text-xs font-medium", !onAccent && "text-muted-foreground")}>
                  {question.header}
                </span>
              ) : null}
              <div className="block text-sm">
                <MarkdownBody
                  className={cn("tc-question-markdown", onAccent && "paperclip-markdown-on-accent")}
                  mediaMode="render"
                  linkIssueReferences={true}
                >
                  {question.prompt}
                </MarkdownBody>
              </div>
            </dt>
            <dd className="mt-0.5">
              <QuestionAnswerValue onAccent={onAccent} choices={selectedLabels} written={answer?.text ?? answer?.customText} plain={hasTextConstraints(question)} />
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

import { useCallback, useRef, type ComponentProps } from "react";
import { useDocumentImageGallery } from "@/hooks/useDocumentImageGallery";
import { MarkdownBody } from "./MarkdownBody";

type DocumentMarkdownBodyProps = Omit<ComponentProps<typeof MarkdownBody>, "onImageClick"> & {
  documentKey: string;
  revisionId?: string;
  currentIssueId?: string;
  /** Keep image gallery state local instead of mutating location.hash (used inside embedded side panels). */
  isolateUrl?: boolean;
};

export function DocumentMarkdownBody({
  documentKey,
  revisionId,
  documentIssueId,
  currentIssueId,
  isolateUrl = false,
  ...props
}: DocumentMarkdownBodyProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const { gallery, openImage } = useDocumentImageGallery({
    containerRef,
    imageSelector: ".paperclip-markdown img[src]",
    documentKey,
    revisionId,
    documentIssueId,
    currentIssueId,
    isolateUrl,
  });
  const onImageClick = useCallback((_src: string, element: HTMLImageElement) => openImage(element), [openImage]);

  return (
    <div ref={containerRef}>
      <MarkdownBody replayContent="work" {...props} documentIssueId={documentIssueId} onImageClick={onImageClick} />
      {gallery}
    </div>
  );
}

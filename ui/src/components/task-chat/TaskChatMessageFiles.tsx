import { useContext } from "react";
import { uiStyle } from "@/lib/ui-refresh";
import { TextAttachmentContext } from "@/context/TextAttachmentContext";
import { ArtifactRow, ArtifactRowGroup, inlineRowStyle, subjectFromAttachmentRef } from "@/components/artifacts/v1";
import { isTextAttachment } from "@/lib/issue-attachments";
import { ArtifactPreview } from "@/components/artifacts/ArtifactCard";
import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { isVideoLikeOutput } from "@/lib/issue-output";
import { safeNavigableUrl } from "@/lib/safe-url";
import type { GalleryMediaItem } from "@/components/ImageGalleryModal";
import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@/components/ui/attachment";
import {
  fileKindForAttachment,
  formatFileSize,
  isImageAttachment,
  type AttachmentRef,
} from "./task-chat-attachments";

/** A gallery entry for a clicked picture or video, with its file details when known. */
export function galleryItemForMedia(
  src: string,
  name?: string,
  attachment?: AttachmentRef,
): GalleryMediaItem {
  return {
    id: attachment?.id ?? src,
    contentPath: attachment?.openPath ?? src,
    openPath: attachment?.openPath,
    downloadPath: attachment?.downloadPath,
    contentType: attachment?.contentType ?? "",
    originalFilename: name?.trim() ? name : "image",
  };
}

interface TaskChatMessageFilesProps {
  /** Image files, shown as thumbnails. */
  imageRefs: AttachmentRef[];
  /** Every other file, shown as file chips (video gets a preview). */
  attachmentRefs: AttachmentRef[];
  /** Opens a picture or video in the gallery. */
  openImage: (src: string) => void;
  /**
   * Which layout to render. Message bubbles place the legacy layout under the
   * body and the Artifacts V1 rows under the footer, so each caller asks for
   * the one that belongs at its position.
   */
  layout: "legacy" | "artifacts-v1";
}

/** The files a chat message carries: thumbnails for images, chips or rows for the rest. */
export function TaskChatMessageFiles({ imageRefs, attachmentRefs, openImage, layout }: TaskChatMessageFilesProps) {
  const openText = useContext(TextAttachmentContext);
  if (layout === "artifacts-v1") {
    return (
      <>
      {imageRefs.length + attachmentRefs.length > 0 ? (
        // Artifacts V1 (doc/plans/2026-10-22-artifacts-mvp-v1.md): the files a message produced hang under its
        // footer, 12px below, as rows inline at equal widths, wrapping past three. Pictures and video open the
        // gallery, text opens a text tab when the panel offers one, anything else opens in a new tab.
        <div className="w-full pt-2" data-testid="task-chat-bubble-artifacts-v1">
          <ArtifactRowGroup>
            {[...imageRefs, ...attachmentRefs].map((ref) => {
              const subject = subjectFromAttachmentRef(ref);
              const picture = isImageAttachment(ref) || isVideoLikeOutput(ref.contentType, ref.name);
              const textTab = Boolean(openText && ref.id && isTextAttachment({ contentType: ref.contentType ?? "", originalFilename: ref.name }));
              if (picture) return <ArtifactRow key={ref.url} subject={subject} onClick={() => openImage(ref.url)} style={inlineRowStyle} />;
              // A text file keeps its link (modifier clicks, copying the address) while a plain click opens the text tab.
              if (textTab) return <ArtifactRow key={ref.url} subject={subject} href={ref.openPath ?? ref.url} external onClick={() => openText?.(ref.id!, ref.name)} style={inlineRowStyle} />;
              return <ArtifactRow key={ref.url} subject={subject} href={ref.openPath ?? ref.url} external style={inlineRowStyle} />;
            })}
          </ArtifactRowGroup>
        </div>
      ) : null}
      </>
    );
  }
  return (
    <>
      {imageRefs.length > 0 ? (
        <div
          className="flex max-w-(--pct-85) flex-col gap-2"
          data-testid="task-chat-bubble-media"
        >
          <span className="text-xs text-muted-foreground">
            Images · {imageRefs.length}
          </span>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {imageRefs
              .slice(0, imageRefs.length > 4 ? 3 : 4)
              .map((ref, index) => {
                const rawPreviewSrc = ref.openPath ?? ref.url;
                const previewSrc = withArtifactThumbnailSize(rawPreviewSrc, 512) ?? rawPreviewSrc;
                return (
                  <button
                    key={ref.url}
                    type="button"
                    className="group aspect-video min-w-0 overflow-hidden rounded-md bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={`Open ${ref.name || `image ${index + 1}`}`}
                    onClick={() => openImage(ref.url)}
                  >
                    <img
                      src={previewSrc}
                      alt={ref.name}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover transition-transform group-hover:scale-(--s-1_02)"
                    />
                  </button>
                );
              })}
            {imageRefs.length > 4 ? (
              <button
                type="button"
                className={`aspect-video min-w-0 rounded-md bg-muted ${uiStyle("text-sm font-semibold", "text-label font-label")} text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring`}
                aria-label={`Open ${imageRefs.length - 3} more screenshots`}
                onClick={() => openImage(imageRefs[3].url)}
              >
                +{imageRefs.length - 3}
              </button>
            ) : null}
          </div>
          <span className="truncate text-xs text-muted-foreground">
            {imageRefs.map((ref) => ref.name || "image").join(" · ")}
          </span>
        </div>
      ) : null}
      {attachmentRefs.length > 0 ? (
        <div className="flex max-w-(--pct-85) flex-col gap-2">
          <span className="text-xs text-muted-foreground">
            Files · {attachmentRefs.length}
          </span>
          <AttachmentGroup data-testid="task-chat-bubble-attachments">
            {attachmentRefs.map((ref) => {
              const kind = fileKindForAttachment(ref);
              const KindIcon = kind.icon;
              const size = formatFileSize(ref.byteSize);
              const video = isVideoLikeOutput(ref.contentType, ref.name);
              return (
                <Attachment key={ref.url} size="sm">
                  <AttachmentMedia className={video ? "aspect-video group-data-[size=sm]/attachment:w-20" : undefined}>
                    {video ? <ArtifactPreview artifact={{ title: ref.name, contentPath: ref.openPath ?? ref.url, mediaKind: "video" }} /> : <KindIcon aria-hidden />}
                  </AttachmentMedia>
                  <AttachmentContent>
                    <AttachmentTitle className="max-w-48">
                      {ref.name}
                    </AttachmentTitle>
                    <AttachmentDescription className="max-w-48">
                      {size ? `${kind.label} · ${size}` : kind.label}
                    </AttachmentDescription>
                  </AttachmentContent>
                  <AttachmentTrigger
                    aria-label={`Open ${ref.name}`}
                    onClick={video ? () => openImage(ref.url) : undefined}
                    render={video ? <button type="button" /> :
                      <a
                        href={safeNavigableUrl(ref.openPath ?? ref.url) ?? undefined}
                        onClick={(event) => {
                          if (openText && ref.id && isTextAttachment({ contentType: ref.contentType ?? "", originalFilename: ref.name }) && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                            event.preventDefault(); openText(ref.id, ref.name);
                          }
                        }}
                        target="_blank"
                        rel="noreferrer"
                      />
                    }
                  />
                </Attachment>
              );
            })}
          </AttachmentGroup>
        </div>
      ) : null}
    </>
  );
}

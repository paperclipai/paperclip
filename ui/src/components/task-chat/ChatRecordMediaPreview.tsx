import { useMemo, useRef, useState } from "react";
import { Film, Image as ImageIcon, Maximize2, Play } from "lucide-react";
import type { RecordHydratedAttachment } from "@paperclipai/shared";
import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { RecordMediaPreviewDialog } from "@/components/records/RecordMediaPreviewDialog";
import { cn } from "@/lib/utils";
import type { ChatRecordMediaPreview } from "./chat-record-card-types";

const ROW_THUMBNAIL_PX = 96;
const SPOTLIGHT_THUMBNAIL_PX = 512;
const LOCAL_CONTENT_THUMBNAIL_PATTERN =
  /^\/api\/(?:assets|attachments)\/[^/?#]+\/content(?:[?#].*)?$/;

/**
 * Only return an inline thumbnail URL when the source supports server-side
 * `?size=` resizing (local Paperclip asset/attachment content paths). External
 * HTTPS URLs are deferred until the user explicitly opens the preview dialog so
 * compact cards never download full-resolution remote images eagerly.
 */
function getSizedLocalThumbnailUrl(
  url: string | undefined,
  px: number,
): string | undefined {
  if (!url || !LOCAL_CONTENT_THUMBNAIL_PATTERN.test(url.trim())) {
    return undefined;
  }
  return withArtifactThumbnailSize(url, px) ?? undefined;
}

function toPreviewAttachments(
  media: ChatRecordMediaPreview,
  recordTitle: string,
): RecordHydratedAttachment[] {
  if (media.attachments && media.attachments.length > 0) {
    return media.attachments;
  }
  return [
    {
      id: `preview:${media.url}`,
      assetId: `preview:${media.url}`,
      columnId: null,
      filename: media.label || recordTitle,
      contentType: media.kind === "video" ? "video/mp4" : "image/png",
      byteSize: 0,
      mediaKind: media.kind,
      contentPath: media.url,
      createdAt: "",
    },
  ];
}

/**
 * Compact 4:3 thumbnail for `CompactRecordTable` rows (desktop table and mobile stacked list).
 * Clicking opens the full `RecordMediaPreviewDialog`.
 */
export function ChatRecordRowThumbnail({
  media,
  recordTitle,
  className,
}: {
  media: ChatRecordMediaPreview;
  recordTitle: string;
  className?: string;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const imageUrl = media.kind === "image" ? media.url : media.posterUrl;
  const sizedImageUrl = getSizedLocalThumbnailUrl(imageUrl, ROW_THUMBNAIL_PX);
  const imageError = sizedImageUrl != null && failedUrl === sizedImageUrl;
  const dialogAttachments = useMemo(
    () => toPreviewAttachments(media, recordTitle),
    [media, recordTitle],
  );

  return (
    <>
      <button
        type="button"
        data-testid="chat-record-row-media-thumb"
        aria-label={`Preview ${media.kind === "video" ? "video" : "image"} for ${recordTitle}`}
        onClick={(event) => {
          event.stopPropagation();
          setPreviewOpen(true);
        }}
        className={cn(
          "group/thumb relative inline-flex h-9 w-12 shrink-0 items-center justify-center overflow-hidden rounded border border-border/70 bg-muted/40 transition-colors hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        {sizedImageUrl && !imageError ? (
          <img
            src={sizedImageUrl}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setFailedUrl(sizedImageUrl)}
            className="size-full object-cover transition-opacity duration-150 group-hover/thumb:opacity-90"
          />
        ) : media.kind === "video" ? (
          <video
            src={media.url}
            muted
            playsInline
            preload="none"
            aria-hidden="true"
            className="size-full object-cover"
          />
        ) : (
          <ImageIcon
            className="size-4 text-muted-foreground"
            aria-hidden="true"
          />
        )}

        {media.kind === "video" ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/25"
          >
            <span className="inline-flex size-5 items-center justify-center rounded-full border border-border/70 bg-background/85 text-foreground shadow-xs">
              <Play className="size-2.5 translate-x-px fill-current" />
            </span>
          </span>
        ) : null}
      </button>

      {previewOpen ? (
        <RecordMediaPreviewDialog
          attachments={dialogAttachments}
          initialIndex={0}
          open={previewOpen}
          onOpenChange={setPreviewOpen}
          contextLabel={recordTitle}
        />
      ) : null}
    </>
  );
}

/**
 * Visual media preview block for `SingleRecordCard` and `UpdatedRecordDiffCard`.
 */
export function ChatRecordMediaSpotlight({
  media,
  recordTitle,
  className,
}: {
  media: ChatRecordMediaPreview;
  recordTitle: string;
  className?: string;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const inlineVideoRef = useRef<HTMLVideoElement | null>(null);

  const extraCount = Math.max(0, (media.attachments?.length ?? 1) - 1);
  const dialogAttachments = useMemo(
    () => toPreviewAttachments(media, recordTitle),
    [media, recordTitle],
  );

  if (media.kind === "video") {
    const posterUrl = getSizedLocalThumbnailUrl(
      media.posterUrl,
      SPOTLIGHT_THUMBNAIL_PX,
    );

    return (
      <>
        <div
          data-testid="chat-record-media-spotlight"
          className={cn(
            "relative overflow-hidden rounded-md border border-border/70 bg-muted/35",
            className,
          )}
        >
          <video
            ref={inlineVideoRef}
            src={media.url}
            poster={posterUrl}
            controls
            playsInline
            preload="none"
            aria-label={`Video preview for ${media.label || recordTitle}`}
            className="aspect-video max-h-60 w-full bg-muted/40 object-contain"
          />
          <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-background/80 px-2.5 py-1.5 text-xs text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Film className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{media.label}</span>
              {extraCount > 0 ? (
                <span className="shrink-0 font-mono">+{extraCount}</span>
              ) : null}
            </span>
            <button
              type="button"
              aria-label={`Expand preview for ${recordTitle}`}
              onClick={() => {
                inlineVideoRef.current?.pause();
                setPreviewOpen(true);
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Maximize2 className="size-3" aria-hidden="true" />
              <span>Expand</span>
            </button>
          </div>
        </div>

        {previewOpen ? (
          <RecordMediaPreviewDialog
            attachments={dialogAttachments}
            initialIndex={0}
            open={previewOpen}
            onOpenChange={setPreviewOpen}
            contextLabel={recordTitle}
          />
        ) : null}
      </>
    );
  }

  const sizedUrl = getSizedLocalThumbnailUrl(media.url, SPOTLIGHT_THUMBNAIL_PX);
  const imageError = sizedUrl != null && failedUrl === sizedUrl;

  return (
    <>
      <button
        type="button"
        data-testid="chat-record-media-spotlight"
        aria-label={`Preview image for ${recordTitle}`}
        onClick={() => setPreviewOpen(true)}
        className={cn(
          "group/spotlight relative block w-full overflow-hidden rounded-md border border-border/70 bg-muted/30 text-left transition-colors hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        {sizedUrl && !imageError ? (
          <img
            src={sizedUrl}
            alt={media.label || recordTitle}
            loading="lazy"
            decoding="async"
            onError={() => setFailedUrl(sizedUrl)}
            className="max-h-56 w-full object-contain transition-opacity duration-150 group-hover/spotlight:opacity-95"
          />
        ) : (
          <div className="flex h-20 w-full items-center justify-center gap-2 px-3 text-xs text-muted-foreground">
            <ImageIcon className="size-4 shrink-0" aria-hidden="true" />
            <span className="truncate">{media.label || recordTitle}</span>
          </div>
        )}
        {extraCount > 0 ? (
          <span className="pointer-events-none absolute right-2 bottom-2 rounded-full border border-border/70 bg-background/85 px-2 py-0.5 font-mono text-xs text-foreground">
            +{extraCount}
          </span>
        ) : null}
      </button>

      {previewOpen ? (
        <RecordMediaPreviewDialog
          attachments={dialogAttachments}
          initialIndex={0}
          open={previewOpen}
          onOpenChange={setPreviewOpen}
          contextLabel={recordTitle}
        />
      ) : null}
    </>
  );
}

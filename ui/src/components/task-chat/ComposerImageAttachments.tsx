import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { ImageIcon, Loader2, RotateCw, X } from "lucide-react";
import type { GalleryMediaItem } from "@/components/ImageGalleryModal";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const LazyImageGalleryModal = lazy(() =>
  import("@/components/ImageGalleryModal").then((m) => ({
    default: m.ImageGalleryModal,
  })),
);

export interface ComposerImageAttachment {
  id: string;
  name: string;
  file?: File;
  contentPath?: string;
  contentType?: string;
  status?: "uploading" | "attached" | "error";
  error?: string;
}

function useFilePreviewUrls(images: readonly ComposerImageAttachment[]): ReadonlyMap<File, string> {
  const urlMapRef = useRef<Map<File, string>>(new Map());
  const [urlMap, setUrlMap] = useState<ReadonlyMap<File, string>>(() => new Map());

  useEffect(() => {
    if (typeof URL.createObjectURL !== "function") return;
    const activeFiles = new Set<File>();
    for (const image of images) {
      if (image.file) activeFiles.add(image.file);
    }
    let changed = false;
    for (const [file, url] of urlMapRef.current.entries()) {
      if (!activeFiles.has(file)) {
        URL.revokeObjectURL(url);
        urlMapRef.current.delete(file);
        changed = true;
      }
    }
    for (const file of activeFiles) {
      if (!urlMapRef.current.has(file)) {
        urlMapRef.current.set(file, URL.createObjectURL(file));
        changed = true;
      }
    }
    if (changed) {
      setUrlMap(new Map(urlMapRef.current));
    }
  }, [images]);

  useEffect(() => {
    const map = urlMapRef.current;
    return () => {
      for (const url of map.values()) {
        URL.revokeObjectURL(url);
      }
      map.clear();
    };
  }, []);

  return urlMap;
}

function ImageAttachment({
  image,
  src,
  disabled,
  onPreview,
  onRemove,
  onRetry,
}: {
  image: ComposerImageAttachment;
  src?: string;
  disabled?: boolean;
  onPreview: (id: string, trigger: HTMLButtonElement) => void;
  onRemove: (id: string) => void;
  onRetry?: (id: string) => void;
}) {
  return (
    <div className="w-20 shrink-0" title={image.error ?? image.name}>
      <div
        className={cn(
          "relative size-20 overflow-hidden rounded-lg border bg-muted",
          image.status === "error" && "border-destructive",
        )}
      >
        {src ? (
          <button
            type="button"
            className="group/preview block size-full cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            aria-label={`Preview ${image.name}`}
            onClick={(event) => onPreview(image.id, event.currentTarget)}
          >
            <img
              src={src}
              alt={image.name}
              className="size-full object-cover transition-transform duration-150 group-hover/preview:scale-105"
            />
          </button>
        ) : (
          <div className="flex size-full items-center justify-center text-muted-foreground">
            <ImageIcon className="size-5" aria-hidden />
          </div>
        )}
        {image.status === "uploading" ? (
          <div
            className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/60"
            role="status"
          >
            <Loader2 className="size-5 animate-spin" aria-hidden />
            <span className="sr-only">Uploading {image.name}…</span>
          </div>
        ) : null}
        <Button
          type="button"
          variant="secondary"
          size="icon-xs"
          className="absolute right-1 top-1 rounded-full"
          aria-label={`Remove ${image.name}`}
          disabled={disabled}
          onClick={() => onRemove(image.id)}
        >
          <X aria-hidden />
        </Button>
        {image.status === "error" && onRetry ? (
          <Button
            type="button"
            variant="secondary"
            size="icon-xs"
            className="absolute bottom-1 left-1 rounded-full"
            aria-label={`Retry ${image.name}`}
            disabled={disabled}
            onClick={() => onRetry(image.id)}
          >
            <RotateCw aria-hidden />
          </Button>
        ) : null}
      </div>
      {image.status === "error" ? (
        <p className="mt-1 text-xs text-destructive" role="alert">
          {image.error ?? "Upload failed"}
        </p>
      ) : null}
    </div>
  );
}

export function ComposerImageAttachments({
  images,
  disabled,
  className,
  onRemove,
  onRetry,
  onPreviewOpenChange,
}: {
  images: ComposerImageAttachment[];
  disabled?: boolean;
  className?: string;
  onRemove: (id: string) => void;
  onRetry?: (id: string) => void;
  onPreviewOpenChange?: (open: boolean) => void;
}) {
  const fileUrls = useFilePreviewUrls(images);
  const [previewImageId, setPreviewImageId] = useState<string | null>(null);
  const [hasOpenedPreview, setHasOpenedPreview] = useState(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const onPreviewOpenChangeRef = useRef(onPreviewOpenChange);
  onPreviewOpenChangeRef.current = onPreviewOpenChange;
  const wasOpenRef = useRef(false);

  const resolvedImages = useMemo(
    () =>
      images.map((image) => ({
        image,
        src: (image.file ? fileUrls.get(image.file) : undefined) ?? image.contentPath,
      })),
    [images, fileUrls],
  );

  const galleryItems = useMemo<GalleryMediaItem[]>(
    () =>
      resolvedImages.flatMap(({ image, src }) => {
        if (!src) return [];
        const isLocalDataOrBlob = /^(?:blob|data):/i.test(src);
        return [
          {
            id: image.id,
            contentPath: src,
            openPath: src,
            downloadPath: isLocalDataOrBlob ? src : undefined,
            contentType: image.file?.type || image.contentType || "image/*",
            originalFilename: image.name,
          },
        ];
      }),
    [resolvedImages],
  );

  const previewIndex =
    previewImageId === null
      ? -1
      : galleryItems.findIndex((item) => item.id === previewImageId);
  const previewOpen = previewIndex >= 0;

  useEffect(() => {
    if (previewImageId !== null && previewIndex < 0) {
      setPreviewImageId(null);
    }
  }, [previewImageId, previewIndex]);

  useEffect(() => {
    if (wasOpenRef.current === previewOpen) return;
    wasOpenRef.current = previewOpen;
    onPreviewOpenChangeRef.current?.(previewOpen);
  }, [previewOpen]);

  useEffect(
    () => () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        onPreviewOpenChangeRef.current?.(false);
      }
    },
    [],
  );

  if (!images.length) return null;

  return (
    <>
      <div
        className={cn("mb-2 flex flex-wrap gap-2 px-1", className)}
        role="group"
        aria-label="Image attachments"
        data-testid="task-chat-composer-images"
      >
        {resolvedImages.map(({ image, src }) => (
          <ImageAttachment
            key={image.id}
            image={image}
            src={src}
            disabled={disabled}
            onPreview={(id, trigger) => {
              returnFocusRef.current = trigger;
              setHasOpenedPreview(true);
              setPreviewImageId(id);
            }}
            onRemove={onRemove}
            onRetry={onRetry}
          />
        ))}
      </div>
      {hasOpenedPreview && galleryItems.length > 0 ? (
        <Suspense fallback={null}>
          <LazyImageGalleryModal
            items={galleryItems}
            initialIndex={previewIndex >= 0 ? previewIndex : 0}
            open={previewOpen}
            returnFocusRef={returnFocusRef}
            title="Attached image preview"
            onOpenChange={(open) => {
              if (!open) setPreviewImageId(null);
            }}
            onIndexChange={(nextIndex) => {
              const nextItem = galleryItems[nextIndex];
              if (nextItem) setPreviewImageId(nextItem.id);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

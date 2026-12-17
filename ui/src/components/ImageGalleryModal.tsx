import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { ChevronLeft, ChevronRight, Download, ExternalLink, X, ZoomIn, ZoomOut } from "lucide-react";
import { attachmentDownloadPath, attachmentFilename, attachmentOpenPath } from "@/lib/issue-attachments";
import { isVideoLikeOutput } from "@/lib/issue-output";
import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { cn } from "@/lib/utils";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 6;
const ZOOM_STEP_FACTOR = 1.25;
const DOUBLE_CLICK_ZOOM = 2;
const DRAG_THRESHOLD_PX = 4;

interface ZoomTransform {
  zoom: number;
  x: number;
  y: number;
}

const DEFAULT_TRANSFORM: ZoomTransform = { zoom: 1, x: 0, y: 0 };

function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

function zoomAroundPoint(
  prev: ZoomTransform,
  nextZoomRaw: number,
  cursorX: number,
  cursorY: number,
): ZoomTransform {
  const nextZoom = clampZoom(nextZoomRaw);
  if (nextZoom === prev.zoom) return prev;
  const ratio = nextZoom / prev.zoom;
  return {
    zoom: nextZoom,
    x: cursorX - (cursorX - prev.x) * ratio,
    y: cursorY - (cursorY - prev.y) * ratio,
  };
}

export interface GalleryMediaItem {
  id: string;
  contentPath: string;
  openPath?: string;
  downloadPath?: string;
  contentType: string;
  originalFilename: string | null;
  zoomable?: boolean;
}

interface ImageGalleryModalProps {
  items: GalleryMediaItem[];
  initialIndex: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onIndexChange?: (index: number) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  renderContent?: (item: GalleryMediaItem, index: number) => ReactNode | null;
  title?: string;
}

export function ImageGalleryModal({
  items,
  initialIndex,
  open,
  onOpenChange,
  onIndexChange,
  returnFocusRef,
  renderContent,
  title = "Image gallery",
}: ImageGalleryModalProps) {
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [transform, setTransform] = useState<ZoomTransform>(DEFAULT_TRANSFORM);
  const [lockedPreviewSize, setLockedPreviewSize] = useState<{ width: number; height: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const mediaRef = useRef<HTMLImageElement | HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const setStageRef = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageEl(node);
  }, []);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const suppressBackdropClickRef = useRef(false);

  const setMediaRef = useCallback((node: HTMLImageElement | HTMLVideoElement | null) => {
    mediaRef.current = node;
  }, []);

  const capturePreviewBaseSize = useCallback((currentZoom: number) => {
    const node = mediaRef.current;
    if (!(node instanceof HTMLImageElement) || currentZoom <= 0) return;
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setLockedPreviewSize({
        width: rect.width / currentZoom,
        height: rect.height / currentZoom,
      });
    }
  }, []);

  const resetZoom = useCallback(() => {
    setTransform(DEFAULT_TRANSFORM);
    setLockedPreviewSize(null);
    setIsDragging(false);
    dragStateRef.current = null;
  }, []);

  const zoomIn = useCallback(() => {
    setTransform((prev) => {
      const next = zoomAroundPoint(prev, prev.zoom * ZOOM_STEP_FACTOR, 0, 0);
      if (prev.zoom <= 1 && next.zoom > 1) capturePreviewBaseSize(prev.zoom);
      else if (next.zoom <= 1) setLockedPreviewSize(null);
      return next;
    });
  }, [capturePreviewBaseSize]);

  const zoomOut = useCallback(() => {
    setTransform((prev) => {
      const next = zoomAroundPoint(prev, prev.zoom / ZOOM_STEP_FACTOR, 0, 0);
      if (next.zoom <= 1) setLockedPreviewSize(null);
      return next;
    });
  }, []);

  useEffect(() => {
    if (open) setCurrentIndex(initialIndex);
  }, [open, initialIndex]);

  const current = items[currentIndex];
  const currentId = current?.id;

  useEffect(() => {
    resetZoom();
    suppressBackdropClickRef.current = false;
  }, [open, currentIndex, currentId, resetZoom]);

  const goNext = useCallback(() => {
    const next = (currentIndex + 1) % items.length;
    setCurrentIndex(next);
    onIndexChange?.(next);
  }, [currentIndex, items.length, onIndexChange]);

  const goPrev = useCallback(() => {
    const next = (currentIndex - 1 + items.length) % items.length;
    setCurrentIndex(next);
    onIndexChange?.(next);
  }, [currentIndex, items.length, onIndexChange]);

  useEffect(() => {
    if (currentIndex < items.length) return;
    setCurrentIndex(0);
  }, [currentIndex, items.length]);

  const isVideo = current ? isVideoLikeOutput(current.contentType, current.originalFilename) : false;
  const content = current ? (renderContent?.(current, currentIndex) ?? null) : null;
  const isZoomable = current
    ? (current.zoomable ?? (content === null && !isVideo))
    : false;

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      const target = e.target;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']")) return;

      if (items.length >= 2 && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        e.preventDefault();
        if (e.key === "ArrowRight") goNext();
        else goPrev();
        return;
      }

      if (!isZoomable || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomIn();
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        resetZoom();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, goNext, goPrev, items.length, isZoomable, zoomIn, zoomOut, resetZoom]);

  useEffect(() => {
    if (!open || !isZoomable || !stageEl) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = stageEl.getBoundingClientRect();
      const cursorX = e.clientX - (rect.left + rect.width / 2);
      const cursorY = e.clientY - (rect.top + rect.height / 2);
      const clampedDelta = Math.max(-200, Math.min(200, e.deltaY));
      const sensitivity = e.ctrlKey ? 0.01 : 0.002;
      const factor = Math.exp(-clampedDelta * sensitivity);
      setTransform((prev) => {
        const next = zoomAroundPoint(prev, prev.zoom * factor, cursorX, cursorY);
        if (prev.zoom <= 1 && next.zoom > 1) capturePreviewBaseSize(prev.zoom);
        else if (next.zoom <= 1) setLockedPreviewSize(null);
        return next;
      });
    };

    stageEl.addEventListener("wheel", handleWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", handleWheel);
  }, [open, isZoomable, stageEl, capturePreviewBaseSize]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isZoomable || e.button !== 0) return;
      const target = e.target;
      if (target instanceof Element && target.closest("button, a")) return;
      dragStateRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: transform.x,
        originY: transform.y,
        moved: false,
      };
    },
    [isZoomable, transform.x, transform.y],
  );

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
      drag.moved = true;
      setIsDragging(true);
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore capture errors when pointer is no longer active
      }
    }
    if (drag.moved) {
      setTransform((prev) => ({
        ...prev,
        x: drag.originX + dx,
        y: drag.originY + dy,
      }));
    }
  }, []);

  const handlePointerEnd = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.moved) {
      suppressBackdropClickRef.current = true;
    }
    dragStateRef.current = null;
    setIsDragging(false);
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors when pointer capture was already lost
    }
  }, []);

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!isZoomable) return;
      const target = e.target;
      const onContent =
        target === mediaRef.current ||
        (target instanceof Element && Boolean(target.closest("[data-gallery-content]")));
      if (!onContent) return;
      e.stopPropagation();
      setTransform((prev) => {
        if (Math.abs(prev.zoom - 1) > 0.01 || prev.x !== 0 || prev.y !== 0) {
          setLockedPreviewSize(null);
          return DEFAULT_TRANSFORM;
        }
        capturePreviewBaseSize(prev.zoom);
        const stage = stageRef.current;
        if (!stage) {
          return { zoom: DOUBLE_CLICK_ZOOM, x: 0, y: 0 };
        }
        const rect = stage.getBoundingClientRect();
        const cursorX = e.clientX - (rect.left + rect.width / 2);
        const cursorY = e.clientY - (rect.top + rect.height / 2);
        return zoomAroundPoint(prev, DOUBLE_CLICK_ZOOM, cursorX, cursorY);
      });
    },
    [isZoomable, capturePreviewBaseSize],
  );

  /** Close when clicking empty curtain space (not interactive elements or the image) */
  const handleBackdropClick = useCallback(
    (e: React.MouseEvent) => {
      if (suppressBackdropClickRef.current) {
        suppressBackdropClickRef.current = false;
        return;
      }
      const target = e.target;
      if (
        target === mediaRef.current ||
        (target instanceof Element &&
          (target.closest("button") ||
            target.closest("a") ||
            target.closest("[data-gallery-content]")))
      )
        return;
      onOpenChange(false);
    },
    [onOpenChange],
  );

  if (items.length === 0 || !current) return null;

  const filename = attachmentFilename(current);
  const openable = Boolean(current.openPath || current.contentPath);
  const downloadable = Boolean(current.downloadPath || current.contentPath);
  const zoomPercent = Math.round(transform.zoom * 100);

  const previewSrc = transform.zoom <= 1
    ? (withArtifactThumbnailSize(current.contentPath, 1600) ?? current.contentPath)
    : current.contentPath;

  const mediaNode = content ?? (isVideo ? (
    <video
      ref={setMediaRef}
      src={current.contentPath}
      className="max-w-full max-h-full rounded-lg"
      controls
      playsInline
    />
  ) : (
    <img
      ref={setMediaRef}
      src={previewSrc}
      alt={filename}
      decoding="async"
      style={
        transform.zoom > 1 && lockedPreviewSize
          ? { width: `${lockedPreviewSize.width}px`, height: `${lockedPreviewSize.height}px` }
          : undefined
      }
      className="max-w-full max-h-full object-contain select-none rounded-lg"
      draggable={false}
    />
  ));

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        {/* Full-screen curtain */}
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/90 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 duration-200" />
        <DialogPrimitive.Content
          className="fixed inset-0 z-50 flex flex-col outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 duration-200"
          onPointerDownCapture={() => {
            suppressBackdropClickRef.current = false;
          }}
          onClick={handleBackdropClick}
          aria-describedby={undefined}
          onCloseAutoFocus={returnFocusRef ? (event) => {
            event.preventDefault();
            returnFocusRef.current?.focus({ preventScroll: true });
          } : undefined}
        >
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          {/* Top bar */}
          <div className="flex items-center justify-between px-5 py-3 text-white/80 text-sm shrink-0">
            <span className="truncate max-w-(--pct-50) font-medium" title={filename}>
              {filename}
            </span>
            <div className="flex items-center gap-4">
              {isZoomable ? (
                <div
                  className="flex items-center gap-1 rounded-md border border-white/15 bg-white/10 px-1 py-0.5"
                  role="group"
                  aria-label="Zoom controls"
                >
                  <button
                    type="button"
                    onClick={zoomOut}
                    disabled={transform.zoom <= MIN_ZOOM}
                    className="rounded p-1 text-white/70 hover:text-white hover:bg-white/10 disabled:opacity-40 disabled:pointer-events-none transition-colors"
                    title="Zoom out (-)"
                    aria-label="Zoom out"
                  >
                    <ZoomOut className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={resetZoom}
                    className="min-w-12 rounded px-1.5 py-0.5 text-center font-mono text-xs tabular-nums text-white/85 hover:text-white hover:bg-white/10 transition-colors"
                    title="Reset zoom and pan (0)"
                    aria-label={`Reset zoom, currently ${zoomPercent}%`}
                  >
                    {zoomPercent}%
                  </button>
                  <button
                    type="button"
                    onClick={zoomIn}
                    disabled={transform.zoom >= MAX_ZOOM}
                    className="rounded p-1 text-white/70 hover:text-white hover:bg-white/10 disabled:opacity-40 disabled:pointer-events-none transition-colors"
                    title="Zoom in (+)"
                    aria-label="Zoom in"
                  >
                    <ZoomIn className="h-4 w-4" />
                  </button>
                </div>
              ) : null}
              <span className="tabular-nums text-xs">
                {currentIndex + 1} / {items.length}
              </span>
              {openable ? (
                <a
                  href={attachmentOpenPath(current)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-white/50 hover:text-white transition-colors"
                  title="Open original"
                  aria-label={`Open original ${filename}`}
                  onClick={(e) => e.stopPropagation()}
                >
                  <ExternalLink className="h-4.5 w-4.5" />
                </a>
              ) : null}
              {downloadable ? (
                <a
                  href={attachmentDownloadPath(current)}
                  download={filename}
                  className="text-white/50 hover:text-white transition-colors"
                  title="Download"
                  aria-label={`Download ${filename}`}
                  onClick={(e) => e.stopPropagation()}
                >
                  <Download className="h-4.5 w-4.5" />
                </a>
              ) : null}
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="text-white/50 hover:text-white transition-colors"
                title="Close"
                aria-label="Close"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>

          {/* Main area: nav buttons outside image */}
          <div className="flex-1 flex items-center min-h-0">
            {/* Left nav zone */}
            <div className="w-16 md:w-24 shrink-0 flex items-center justify-center h-full">
              {items.length > 1 && (
                <button
                  type="button"
                  onClick={goPrev}
                  className="rounded-full bg-white/10 p-3 text-white/60 hover:text-white hover:bg-white/20 transition-colors"
                  title="Previous"
                  aria-label="Previous"
                >
                  <ChevronLeft className="h-7 w-7" />
                </button>
              )}
            </div>

            {/* Media */}
            {isZoomable ? (
              <div
                ref={setStageRef}
                data-gallery-zoom-stage
                className={cn(
                  "flex-1 flex items-center justify-center min-w-0 min-h-0 h-full px-2 overflow-hidden select-none",
                  isDragging ? "cursor-grabbing" : "cursor-grab",
                )}
                style={{ touchAction: "none" }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
              >
                <div
                  data-gallery-zoom-canvas
                  className={cn(
                    "flex items-center justify-center w-full h-full",
                    !isDragging && "transition-transform duration-100 ease-out",
                  )}
                  style={{
                    transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.zoom})`,
                    transformOrigin: "center center",
                  }}
                  onDoubleClick={handleDoubleClick}
                >
                  {mediaNode}
                </div>
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center min-w-0 min-h-0 h-full px-2">
                {mediaNode}
              </div>
            )}

            {/* Right nav zone */}
            <div className="w-16 md:w-24 shrink-0 flex items-center justify-center h-full">
              {items.length > 1 && (
                <button
                  type="button"
                  onClick={goNext}
                  className="rounded-full bg-white/10 p-3 text-white/60 hover:text-white hover:bg-white/20 transition-colors"
                  title="Next"
                  aria-label="Next"
                >
                  <ChevronRight className="h-7 w-7" />
                </button>
              )}
            </div>
          </div>

          {/* Bottom padding for balance */}
          <div className="h-6 shrink-0" />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

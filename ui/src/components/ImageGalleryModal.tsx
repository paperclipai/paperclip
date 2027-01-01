import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { ChevronLeft, ChevronRight, Download, ExternalLink, MoreVertical, X, ZoomIn, ZoomOut } from "lucide-react";
import { attachmentDownloadPath, attachmentFilename, attachmentOpenPath } from "@/lib/issue-attachments";
import { isVideoLikeOutput } from "@/lib/issue-output";
import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useGalleryAutoplayVideos } from "@/lib/gallery-autoplay";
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

function isNotAllowedError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "name" in err && err.name === "NotAllowedError";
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
  const { autoplayVideos, setAutoplayVideos } = useGalleryAutoplayVideos();
  const [transform, setTransform] = useState<ZoomTransform>(DEFAULT_TRANSFORM);
  const transformRef = useRef<ZoomTransform>(DEFAULT_TRANSFORM);
  const [lockedPreviewSize, setLockedPreviewSize] = useState<{ width: number; height: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const mediaRef = useRef<HTMLImageElement | HTMLVideoElement | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const setStageRef = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageEl(node);
  }, []);
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStateRef = useRef<{
    pointerIds: [number, number];
    initialDistance: number;
    initialMidpointX: number;
    initialMidpointY: number;
    initialTransform: ZoomTransform;
  } | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const suppressBackdropClickRef = useRef(false);

  const updateTransform = useCallback((updater: ZoomTransform | ((prev: ZoomTransform) => ZoomTransform)) => {
    setTransform((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      transformRef.current = next;
      return next;
    });
  }, []);

  const setMediaRef = useCallback((node: HTMLImageElement | HTMLVideoElement | null) => {
    mediaRef.current = node;
    setVideoEl(node instanceof HTMLVideoElement ? node : null);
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
    transformRef.current = DEFAULT_TRANSFORM;
    setTransform(DEFAULT_TRANSFORM);
    setLockedPreviewSize(null);
    setIsDragging(false);
    dragStateRef.current = null;
    pinchStateRef.current = null;
    activePointersRef.current.clear();
  }, []);

  const zoomIn = useCallback(() => {
    updateTransform((prev) => {
      const next = zoomAroundPoint(prev, prev.zoom * ZOOM_STEP_FACTOR, 0, 0);
      if (prev.zoom <= 1 && next.zoom > 1) capturePreviewBaseSize(prev.zoom);
      else if (next.zoom <= 1) setLockedPreviewSize(null);
      return next;
    });
  }, [capturePreviewBaseSize, updateTransform]);

  const zoomOut = useCallback(() => {
    updateTransform((prev) => {
      const next = zoomAroundPoint(prev, prev.zoom / ZOOM_STEP_FACTOR, 0, 0);
      if (next.zoom <= 1) setLockedPreviewSize(null);
      return next;
    });
  }, [updateTransform]);

  useEffect(() => {
    if (open) setCurrentIndex(initialIndex);
  }, [open, initialIndex]);

  const current = items[currentIndex];
  const currentId = current?.id;

  useEffect(() => {
    resetZoom();
    suppressBackdropClickRef.current = false;
  }, [open, currentIndex, currentId, resetZoom]);

  useEffect(() => {
    if (!open || !autoplayVideos || !videoEl || !videoEl.isConnected) return;

    let cancelled = false;
    const attemptPlay = async () => {
      try {
        await videoEl.play();
      } catch (err) {
        if (cancelled) return;
        if (isNotAllowedError(err)) {
          videoEl.muted = true;
          try {
            await videoEl.play();
          } catch {
            // Leave native controls ready if muted playback is also rejected.
          }
        }
      }
    };

    void attemptPlay();
    return () => {
      cancelled = true;
    };
  }, [open, autoplayVideos, videoEl]);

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
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable='true'], [role='menu'], [role='menuitemcheckbox']")) return;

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
      updateTransform((prev) => {
        const next = zoomAroundPoint(prev, prev.zoom * factor, cursorX, cursorY);
        if (prev.zoom <= 1 && next.zoom > 1) capturePreviewBaseSize(prev.zoom);
        else if (next.zoom <= 1) setLockedPreviewSize(null);
        return next;
      });
    };

    const preventSafariGesture = (e: Event) => {
      e.preventDefault();
    };

    stageEl.addEventListener("wheel", handleWheel, { passive: false });
    stageEl.addEventListener("gesturestart", preventSafariGesture, { passive: false });
    stageEl.addEventListener("gesturechange", preventSafariGesture, { passive: false });
    return () => {
      stageEl.removeEventListener("wheel", handleWheel);
      stageEl.removeEventListener("gesturestart", preventSafariGesture);
      stageEl.removeEventListener("gesturechange", preventSafariGesture);
    };
  }, [open, isZoomable, stageEl, capturePreviewBaseSize, updateTransform]);

  const getStageRelativePoint = useCallback((clientX: number, clientY: number) => {
    const stage = stageRef.current;
    if (!stage) return { x: 0, y: 0 };
    const rect = stage.getBoundingClientRect();
    return {
      x: clientX - (rect.left + rect.width / 2),
      y: clientY - (rect.top + rect.height / 2),
    };
  }, []);

  const startPinchFromActivePointers = useCallback(() => {
    const entries = Array.from(activePointersRef.current.entries());
    if (entries.length < 2) {
      pinchStateRef.current = null;
      return;
    }
    const [[id1, p1], [id2, p2]] = entries;
    const initialDistance = Math.max(Math.hypot(p2.x - p1.x, p2.y - p1.y), 1);
    const midpoint = getStageRelativePoint((p1.x + p2.x) / 2, (p1.y + p2.y) / 2);
    pinchStateRef.current = {
      pointerIds: [id1, id2],
      initialDistance,
      initialMidpointX: midpoint.x,
      initialMidpointY: midpoint.y,
      initialTransform: transformRef.current,
    };
  }, [getStageRelativePoint]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isZoomable) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const target = e.target;
      if (target instanceof Element && target.closest("button, a")) return;

      activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activePointersRef.current.size === 1) {
        dragStateRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          originX: transformRef.current.x,
          originY: transformRef.current.y,
          moved: false,
        };
        return;
      }

      if (activePointersRef.current.size === 2) {
        dragStateRef.current = null;
        suppressBackdropClickRef.current = true;
        setIsDragging(true);
        for (const pointerId of activePointersRef.current.keys()) {
          try {
            e.currentTarget.setPointerCapture?.(pointerId);
          } catch {
          }
        }
        startPinchFromActivePointers();
      } else if (activePointersRef.current.size > 2) {
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
        }
      }
    },
    [isZoomable, startPinchFromActivePointers],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (activePointersRef.current.has(e.pointerId)) {
        activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      const pinch = pinchStateRef.current;
      if (pinch && activePointersRef.current.size >= 2) {
        const p1 = activePointersRef.current.get(pinch.pointerIds[0]);
        const p2 = activePointersRef.current.get(pinch.pointerIds[1]);
        if (!p1 || !p2) {
          startPinchFromActivePointers();
          return;
        }
        if (e.pointerId !== pinch.pointerIds[0] && e.pointerId !== pinch.pointerIds[1]) {
          return;
        }
        const distance = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        const midpoint = getStageRelativePoint((p1.x + p2.x) / 2, (p1.y + p2.y) / 2);
        const nextZoom = clampZoom(pinch.initialTransform.zoom * (distance / pinch.initialDistance));
        const ratio = nextZoom / pinch.initialTransform.zoom;
        const nextX = midpoint.x - (pinch.initialMidpointX - pinch.initialTransform.x) * ratio;
        const nextY = midpoint.y - (pinch.initialMidpointY - pinch.initialTransform.y) * ratio;

        updateTransform((prev) => {
          if (prev.zoom <= 1 && nextZoom > 1) capturePreviewBaseSize(prev.zoom);
          else if (nextZoom <= 1) setLockedPreviewSize(null);
          return { zoom: nextZoom, x: nextX, y: nextY };
        });
        return;
      }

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
        updateTransform((prev) => ({
          ...prev,
          x: drag.originX + dx,
          y: drag.originY + dy,
        }));
      }
    },
    [capturePreviewBaseSize, getStageRelativePoint, startPinchFromActivePointers, updateTransform],
  );

  const handlePointerEnd = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const pinch = pinchStateRef.current;
      activePointersRef.current.delete(e.pointerId);

      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore release errors when pointer capture was already lost
      }

      if (pinch) {
        suppressBackdropClickRef.current = true;
        if (activePointersRef.current.size >= 2) {
          if (e.pointerId === pinch.pointerIds[0] || e.pointerId === pinch.pointerIds[1]) {
            startPinchFromActivePointers();
          }
          return;
        }
        pinchStateRef.current = null;
        if (activePointersRef.current.size === 1) {
          const [[remainingId, remainingPos]] = Array.from(activePointersRef.current.entries());
          dragStateRef.current = {
            pointerId: remainingId,
            startX: remainingPos.x,
            startY: remainingPos.y,
            originX: transformRef.current.x,
            originY: transformRef.current.y,
            moved: true,
          };
        } else {
          dragStateRef.current = null;
          setIsDragging(false);
        }
        return;
      }

      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      if (drag.moved) {
        suppressBackdropClickRef.current = true;
      }
      dragStateRef.current = null;
      setIsDragging(false);
    },
    [startPinchFromActivePointers],
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!isZoomable) return;
      const target = e.target;
      const onContent =
        target === mediaRef.current ||
        (target instanceof Element && Boolean(target.closest("[data-gallery-content]")));
      if (!onContent) return;
      e.stopPropagation();
      updateTransform((prev) => {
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
    [isZoomable, capturePreviewBaseSize, updateTransform],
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
            target.closest("[data-gallery-content]") ||
            target.closest('[data-slot="dropdown-menu-content"]')))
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
      key={`${current.id}:${current.contentPath}`}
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
        <DialogPrimitive.Overlay
          data-paperclip-floating-ui=""
          className="fixed inset-0 z-50 bg-black/90 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 duration-200"
        />
        <DialogPrimitive.Content
          data-paperclip-floating-ui=""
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
          <div
            data-gallery-top-bar
            className="flex items-center justify-between gap-2 sm:gap-4 px-3 sm:px-5 pt-(--sz-calc-26) pb-2 sm:py-3 text-white/80 text-sm shrink-0"
          >
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <span className="truncate font-medium text-white/90" title={filename}>
                {filename}
              </span>
              <span
                data-gallery-counter
                className="tabular-nums text-xs text-white/60 whitespace-nowrap shrink-0"
              >
                {currentIndex + 1} / {items.length}
              </span>
            </div>
            <div className="flex items-center gap-0.5 sm:gap-1.5 shrink-0">
              {openable ? (
                <a
                  href={attachmentOpenPath(current)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-full text-white/70 hover:text-white hover:bg-white/10 transition-colors"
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
                  className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-full text-white/70 hover:text-white hover:bg-white/10 transition-colors"
                  title="Download"
                  aria-label={`Download ${filename}`}
                  onClick={(e) => e.stopPropagation()}
                >
                  <Download className="h-4.5 w-4.5" />
                </a>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    onClick={(e) => e.stopPropagation()}
                    className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-full text-white/70 hover:text-white hover:bg-white/10 transition-colors"
                    title="Gallery options"
                    aria-label="Gallery options"
                  >
                    <MoreVertical className="h-4.5 w-4.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  sideOffset={8}
                  data-paperclip-floating-ui=""
                  onClick={(e) => e.stopPropagation()}
                >
                  <DropdownMenuCheckboxItem
                    checked={autoplayVideos}
                    onCheckedChange={(checked) => setAutoplayVideos(checked === true)}
                  >
                    Autoplay videos
                  </DropdownMenuCheckboxItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-full text-white/80 hover:text-white hover:bg-white/10 transition-colors"
                title="Close"
                aria-label="Close"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>

          <div className="relative flex-1 flex items-center min-h-0">
            {/* Left nav zone */}
            {items.length > 1 ? (
              <div className="sm:w-16 md:w-24 sm:shrink-0 sm:flex sm:items-center sm:justify-center sm:h-full">
                <button
                  type="button"
                  onClick={goPrev}
                  className="absolute left-2 top-1/2 -translate-y-1/2 z-10 sm:static sm:translate-y-0 rounded-full bg-black/50 sm:bg-white/10 p-2.5 sm:p-3 text-white/80 sm:text-white/60 hover:text-white hover:bg-black/70 sm:hover:bg-white/20 backdrop-blur-xs transition-colors"
                  title="Previous"
                  aria-label="Previous"
                >
                  <ChevronLeft className="h-6 w-6 sm:h-7 sm:w-7" />
                </button>
              </div>
            ) : null}

            {/* Media */}
            {isZoomable ? (
              <div
                ref={setStageRef}
                data-gallery-zoom-stage
                className={cn(
                  "flex-1 flex items-center justify-center min-w-0 min-h-0 h-full px-2 sm:px-4 overflow-hidden select-none",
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
              <div className="flex-1 flex items-center justify-center min-w-0 min-h-0 h-full px-2 sm:px-4">
                {mediaNode}
              </div>
            )}

            {/* Right nav zone */}
            {items.length > 1 ? (
              <div className="sm:w-16 md:w-24 sm:shrink-0 sm:flex sm:items-center sm:justify-center sm:h-full">
                <button
                  type="button"
                  onClick={goNext}
                  className="absolute right-2 top-1/2 -translate-y-1/2 z-10 sm:static sm:translate-y-0 rounded-full bg-black/50 sm:bg-white/10 p-2.5 sm:p-3 text-white/80 sm:text-white/60 hover:text-white hover:bg-black/70 sm:hover:bg-white/20 backdrop-blur-xs transition-colors"
                  title="Next"
                  aria-label="Next"
                >
                  <ChevronRight className="h-6 w-6 sm:h-7 sm:w-7" />
                </button>
              </div>
            ) : null}
          </div>

          <div
            data-gallery-bottom-bar
            className="shrink-0 pb-(--sz-safe-bottom)"
          >
            <div className="flex items-center justify-center px-3 pt-2 pb-3 text-white/80">
              {isZoomable ? (
                <div
                  className="flex items-center gap-1 rounded-full border border-white/15 bg-white/10 px-1.5 py-1 backdrop-blur-xs"
                  role="group"
                  aria-label="Zoom controls"
                >
                  <button
                    type="button"
                    onClick={zoomOut}
                    disabled={transform.zoom <= MIN_ZOOM}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full text-white/75 hover:text-white hover:bg-white/10 disabled:opacity-40 disabled:pointer-events-none transition-colors"
                    title="Zoom out (-)"
                    aria-label="Zoom out"
                  >
                    <ZoomOut className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={resetZoom}
                    className="min-w-12 rounded-full px-2 py-1 text-center font-mono text-xs tabular-nums text-white/90 hover:text-white hover:bg-white/10 transition-colors"
                    title="Reset zoom and pan (0)"
                    aria-label={`Reset zoom, currently ${zoomPercent}%`}
                  >
                    {zoomPercent}%
                  </button>
                  <button
                    type="button"
                    onClick={zoomIn}
                    disabled={transform.zoom >= MAX_ZOOM}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full text-white/75 hover:text-white hover:bg-white/10 disabled:opacity-40 disabled:pointer-events-none transition-colors"
                    title="Zoom in (+)"
                    aria-label="Zoom in"
                  >
                    <ZoomIn className="h-4 w-4" />
                  </button>
                </div>
              ) : (
                <div className="h-3" />
              )}
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

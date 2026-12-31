import { Play } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type RefObject, type SyntheticEvent } from "react";
import { cn } from "@/lib/utils";
import { DEFAULT_ASPECT, MIN_PRINT_ASPECT, PRINT_PLAY, SINGLE_BOX, type FitBox } from "./geometry";
import type { ArtifactSubject } from "./kinds";
import { withArtifactThumbnailSize, withVideoThumbnailFragment } from "../thumbnail-url";

/**
 * A photo print: the picture inside a white border with a 6px radius and a
 * soft shadow (`.artifact-print`, index.css). A print is sized to fit a box
 * while keeping the picture's ratio, so a leading picture never grows past
 * the stack it stands in. The ratio comes with the subject when known and
 * from the loaded picture otherwise; until then the print is 4:3. When the
 * picture (or a video's metadata) cannot be loaded — the file is gone, or
 * not a picture after all — the print reports it through onMediaError and
 * the caller shows the icon sheet in its place.
 */
export interface PrintSize {
  width: number;
  height: number;
  border: number;
}

/** The largest print with the picture's ratio that fits the box, border included; a very tall picture is cropped from the top into a print 70% as wide as a sheet. */
export function fitPrint(aspect: number | null | undefined, box: FitBox): PrintSize {
  const ratio = Math.max(aspect && aspect > 0 ? aspect : DEFAULT_ASPECT, MIN_PRINT_ASPECT);
  const scale = Math.min(box.maxWidth / ratio, box.maxHeight);
  return { width: Math.round(scale * ratio * 100) / 100, height: Math.round(scale * 100) / 100, border: box.border };
}

/** The picture's ratio: the known one, else the loaded picture's. */
export function useImageAspect(known: number | null | undefined): [number | null, (event: SyntheticEvent<HTMLImageElement | HTMLVideoElement>) => void] {
  const [loaded, setLoaded] = useState<number | null>(null);
  const onLoad = useCallback((event: SyntheticEvent<HTMLImageElement | HTMLVideoElement>) => {
    const el = event.currentTarget;
    const width = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
    const height = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
    if (width > 0 && height > 0) setLoaded(width / height);
  }, []);
  return [known && known > 0 ? known : loaded, onLoad];
}

/**
 * Whether the picture at `source` (or a video's metadata) could not be
 * loaded. The failure is remembered by source rather than as a flag, so a
 * front that moves on to another picture (a stack's newest artifact) gets a
 * fresh chance, and nothing is fetched to find out.
 */
export function usePreviewFailure(source: string | null): [boolean, () => void] {
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const onError = useCallback(() => setFailedSource(source), [source]);
  return [source !== null && failedSource === source, onError];
}

const VIDEO_VIEWPORT_MARGIN = "200px";

export function useNearViewport<T extends Element>(enabled = true): [RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver !== "function");

  useEffect(() => {
    if (!enabled || near) return;
    if (typeof IntersectionObserver !== "function") {
      setNear(true);
      return;
    }
    const element = ref.current;
    if (!element) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: VIDEO_VIEWPORT_MARGIN },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, near]);

  return [ref, !enabled || near];
}

export function ArtifactPrint({
  subject,
  size,
  onMediaLoad,
  onMediaError,
  style,
}: {
  subject: ArtifactSubject;
  /** Sized by the caller (a stack fits it to its own box); on its own it fits the single box. */
  size?: PrintSize;
  onMediaLoad?: (event: SyntheticEvent<HTMLImageElement | HTMLVideoElement>) => void;
  /** The picture (or the video's metadata) could not be loaded; the caller shows another face. */
  onMediaError?: (event: SyntheticEvent<HTMLImageElement | HTMLVideoElement>) => void;
  style?: CSSProperties;
}) {
  const [ownAspect, onOwnLoad] = useImageAspect(subject.aspect);
  const print = size ?? fitPrint(ownAspect, SINGLE_BOX);
  const needsVideoPreview = subject.kind === "video" && !subject.thumbnailUrl;
  const [printRef, videoNear] = useNearViewport<HTMLDivElement>(needsVideoPreview);
  const [readySource, setReadySource] = useState<string | null>(null);
  const videoSrc = needsVideoPreview && videoNear ? withVideoThumbnailFragment(subject.videoUrl) : undefined;
  const frameReady = Boolean(videoSrc) && readySource === videoSrc;
  const markFrameReady = () => {
    if (videoSrc) setReadySource(videoSrc);
  };
  return (
    <div
      ref={printRef}
      data-artifact-print
      className="artifact-print relative shrink-0 overflow-hidden"
      style={{ width: print.width, height: print.height, borderWidth: print.border, ...style }}
    >
      {needsVideoPreview ? (
        <video
          src={videoSrc}
          className={cn(
            "absolute inset-0 h-full w-full object-cover object-top transition-opacity duration-(--motion-duration-fast) ease-(--motion-ease-standard) motion-reduce:transition-none",
            frameReady ? "opacity-100" : "opacity-0",
          )}
          muted
          playsInline
          preload={videoNear ? "metadata" : "none"}
          data-frame-ready={frameReady ? "true" : "false"}
          onLoadedMetadata={(event) => {
            onOwnLoad(event);
            onMediaLoad?.(event);
            const video = event.currentTarget;
            if (video.readyState >= 2) {
              markFrameReady();
            } else if (video.currentTime === 0 && Number.isFinite(video.duration) && video.duration > 0) {
              const seekTarget = Math.min(0.1, video.duration / 4);
              if (seekTarget > 0) {
                try {
                  video.currentTime = seekTarget;
                } catch {
                  // Wait for loadeddata if seeking is not yet permitted.
                }
              }
            }
          }}
          onLoadedData={videoNear ? markFrameReady : undefined}
          onSeeked={videoNear ? markFrameReady : undefined}
          onError={onMediaError}
        />
      ) : (
        <img
          src={withArtifactThumbnailSize(subject.thumbnailUrl, 512) ?? undefined}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          className="absolute inset-0 h-full w-full object-cover object-top"
          onLoad={(event) => {
            onOwnLoad(event);
            onMediaLoad?.(event);
          }}
          onError={onMediaError}
        />
      )}
      {subject.kind === "video" ? (
        <span
          aria-hidden
          className="absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full"
          style={{ width: PRINT_PLAY.size, height: PRINT_PLAY.size, background: "var(--artifact-paper)", color: "var(--artifact-ink)", opacity: 0.9 }}
        >
          <Play className="ml-0.5" style={{ width: PRINT_PLAY.icon, height: PRINT_PLAY.icon }} fill="currentColor" strokeWidth={0} />
        </span>
      ) : null}
    </div>
  );
}

import { useState, type CSSProperties, type ReactNode, type SyntheticEvent } from "react";
import type { To } from "react-router-dom";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import panelPlay from "./assets/panel-play.svg";
import { useNearViewport, usePreviewFailure } from "./ArtifactPrint";
import { ROW_PLAY, ROW_PLAY_SMALL } from "./geometry";
import { displayNameOf, previewSourceOf, rowIconOf, treatmentOf, type ArtifactSubject } from "./kinds";
import { MiddleTruncate } from "./MiddleTruncate";
export { splitName } from "./MiddleTruncate";
import { panelDateLabel } from "./when";
import { safeNavigableUrl } from "@/lib/safe-url";
import { withArtifactThumbnailSize, withVideoThumbnailFragment } from "../thumbnail-url";

/**
 * One row, from the panel mock (node 2096:87691) and reused in the thread:
 * 8px padding, a 40px-wide icon slot, 8px, then the file name (14/20 medium,
 * losing its middle, not its end, when it is too long) over "size · date" (12/16 muted), 2px
 * apart. The icon is the type's lucide icon in the muted ink. Pictures and
 * video show a 40px thumbnail instead, video with a 32px play disc; a
 * thumbnail that cannot be loaded gives way to the icon.
 */

export function ArtifactRowIcon({ subject, small = false }: { subject: ArtifactSubject; small?: boolean }) {
  const Icon = rowIconOf(subject);
  return (
    <span aria-hidden className="flex h-9 w-10 shrink-0 items-center justify-center text-muted-foreground">
      <Icon className={small ? "size-6" : "size-8"} strokeWidth={2} />
    </span>
  );
}

function Thumbnail({ subject, small = false }: { subject: ArtifactSubject; small?: boolean }) {
  const [failed, onError] = usePreviewFailure(previewSourceOf(subject));
  const [readySource, setReadySource] = useState<string | null>(null);
  const isVideo = subject.kind === "video";
  const needsVideoPreview = isVideo && !subject.thumbnailUrl;
  const [thumbRef, videoNear] = useNearViewport<HTMLSpanElement>(needsVideoPreview && !failed);
  if (failed && !isVideo) return <ArtifactRowIcon subject={subject} small={small} />;

  const videoSrc = needsVideoPreview && videoNear ? withVideoThumbnailFragment(subject.videoUrl) : undefined;
  const posterSrc = !needsVideoPreview ? (withArtifactThumbnailSize(subject.thumbnailUrl, 96) ?? undefined) : undefined;
  const activeSource = needsVideoPreview ? videoSrc : posterSrc;
  const frameReady = !failed && Boolean(activeSource) && readySource === activeSource;
  const play = small ? ROW_PLAY_SMALL : ROW_PLAY;
  const playOverlayStyle: CSSProperties = frameReady
    ? {
        left: small ? "var(--artifact-row-play-overlay-small-inset)" : "var(--artifact-row-play-overlay-inset)",
        top: small ? "var(--artifact-row-play-overlay-small-inset)" : "var(--artifact-row-play-overlay-inset)",
        width: small ? "var(--artifact-row-play-overlay-small-size)" : "var(--artifact-row-play-overlay-size)",
        height: small ? "var(--artifact-row-play-overlay-small-size)" : "var(--artifact-row-play-overlay-size)",
        background: "var(--artifact-play-scrim)",
      }
    : {
        left: play.inset,
        top: play.inset,
        width: play.size,
        height: play.size,
        background: "var(--artifact-play-scrim)",
      };
  const playIconStyle: CSSProperties = frameReady
    ? {
        width: small ? "var(--artifact-row-play-overlay-small-icon)" : "var(--artifact-row-play-overlay-icon)",
        height: small ? "var(--artifact-row-play-overlay-small-icon)" : "var(--artifact-row-play-overlay-icon)",
        marginLeft: 1,
      }
    : { marginLeft: 1 };

  const markFrameReady = () => {
    if (activeSource) setReadySource(activeSource);
  };
  const handleVideoLoadedMetadata = (event: SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget;
    if (video.readyState >= 2) {
      markFrameReady();
      return;
    }
    if (video.currentTime === 0 && Number.isFinite(video.duration) && video.duration > 0) {
      const seekTarget = Math.min(0.1, video.duration / 4);
      if (seekTarget > 0) {
        try {
          video.currentTime = seekTarget;
        } catch {
          // Wait for loadeddata if seeking is not yet permitted.
        }
      }
    }
  };

  const thumbnail = (
    <span
      ref={thumbRef}
      data-video-fallback={isVideo && failed ? "true" : undefined}
      className={cn("relative block shrink-0 overflow-hidden rounded-(--sz-4px)", small ? "size-8" : "size-10")}
    >
      {needsVideoPreview ? (
        !failed ? (
          <video
            src={videoSrc}
            aria-hidden="true"
            className={cn(
              "absolute inset-0 h-full w-full object-cover transition-opacity duration-(--motion-duration-fast) ease-(--motion-ease-standard) motion-reduce:transition-none",
              frameReady ? "opacity-100" : "opacity-0",
            )}
            muted
            playsInline
            preload={videoNear ? "metadata" : "none"}
            data-frame-ready={frameReady ? "true" : "false"}
            onLoadedMetadata={videoNear ? handleVideoLoadedMetadata : undefined}
            onLoadedData={videoNear ? markFrameReady : undefined}
            onSeeked={videoNear ? markFrameReady : undefined}
            onError={videoNear ? onError : undefined}
          />
        ) : null
      ) : !failed ? (
        <img
          src={posterSrc}
          alt=""
          loading="lazy"
          decoding="async"
          className="absolute inset-0 h-full w-full object-cover"
          onLoad={isVideo ? markFrameReady : undefined}
          onError={onError}
        />
      ) : null}
      {isVideo ? (
        <span
          aria-hidden
          data-testid="artifact-row-play-overlay"
          data-overlay-mode={frameReady ? "thumbnail" : "placeholder"}
          className="pointer-events-none absolute flex items-center justify-center rounded-full"
          style={playOverlayStyle}
        >
          <img
            src={panelPlay}
            alt=""
            loading="lazy"
            decoding="async"
            width={frameReady ? undefined : play.icon}
            height={frameReady ? undefined : play.icon}
            className="block"
            style={playIconStyle}
          />
        </span>
      ) : null}
    </span>
  );
  return small ? <span className="flex h-9 w-10 shrink-0 items-center justify-center">{thumbnail}</span> : thumbnail;
}

/** The row's fill, radius and padding; the inner control and the trailing controls sit inside it. */
export const ARTIFACT_ROW_CLASS = "flex w-full items-center gap-2 rounded-(--artifact-row-radius) bg-(--artifact-row) py-2 pl-2 pr-3 transition-colors hover:bg-(--artifact-row-hover)";
const CONTROL_CLASS = "flex min-w-0 flex-1 items-center gap-2 rounded-(--artifact-row-radius) text-left outline-none focus-visible:ring-2 focus-visible:ring-ring";

export interface ArtifactRowProps {
  subject: ArtifactSubject;
  to?: To;
  href?: string;
  /** With `href`: open in a new tab (a file) rather than in place (an in-app location). */
  external?: boolean;
  /**
   * Without `href`: the control is a button. With `href`: an ordinary click
   * runs this instead of following the link, while modifier clicks, the
   * context menu and copying the address keep working.
   */
  onClick?: () => void;
  /** Whether the row is expanded in place (the control reports it). */
  expanded?: boolean;
  /** Controls beside the name: a status, open, download, a menu. They sit outside the row's own control. */
  trailing?: ReactNode;
  className?: string;
  style?: CSSProperties;
  now?: Date;
  testId?: string;
  smallIcon?: boolean;
  controlProps?: { "aria-label"?: string } & { [key: `data-${string}`]: string | undefined };
}

/**
 * The row: the icon and the name over its facts are one control (a link, an
 * anchor or a button, as the caller needs); trailing controls stand beside
 * it, so nothing interactive nests.
 */
export function ArtifactRow({ subject, to, href, external = false, onClick, expanded, trailing, className, style, now, testId = "artifact-v1-row", smallIcon = false, controlProps }: ArtifactRowProps) {
  const name = displayNameOf(subject);
  const facts = [subject.stateLabel, subject.sizeLabel, subject.updatedAt ? panelDateLabel(subject.updatedAt, now) : null].filter((fact): fact is string => Boolean(fact));
  const content = (
    <>
      {treatmentOf(subject) === "media" ? <Thumbnail subject={subject} small={smallIcon} /> : <ArtifactRowIcon subject={subject} small={smallIcon} />}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <MiddleTruncate text={name} className="h-5 w-full text-sm font-medium leading-5 text-foreground" />
        <span className="flex items-center gap-1 text-xs leading-4 text-muted-foreground">
          {facts.map((fact, i) => (
            <span key={fact} className="whitespace-nowrap">
              {i > 0 ? <span className="mr-1">·</span> : null}
              {fact}
            </span>
          ))}
        </span>
      </span>
    </>
  );
  const label = `Open ${name}`;
  const safeHref = safeNavigableUrl(href);
  const control = to ? (
    <Link to={to} disableIssueQuicklook aria-label={label} data-testid={`${testId}-open`} className={CONTROL_CLASS} {...controlProps}>
      {content}
    </Link>
  ) : safeHref ? (
    <a
      href={safeHref}
      target={external ? "_blank" : undefined}
      rel={external ? "noreferrer" : undefined}
      aria-label={label}
      data-testid={`${testId}-open`}
      className={CONTROL_CLASS}
      {...controlProps}
      onClick={
        onClick
          ? (event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              onClick();
            }
          : undefined
      }
    >
      {content}
    </a>
  ) : (
    <button type="button" aria-label={label} aria-expanded={expanded} onClick={onClick} data-testid={`${testId}-open`} className={CONTROL_CLASS} {...controlProps}>
      {content}
    </button>
  );
  return (
    <div data-testid={testId} data-artifact-row className={cn(ARTIFACT_ROW_CLASS, className)} style={style}>
      {control}
      {trailing ? <span className="flex shrink-0 items-center gap-0.5">{trailing}</span> : null}
    </div>
  );
}

/** Several rows from one message, inline at equal widths 8px apart; a row needs 280px, so they wrap past three in a 960px column. */
export const ARTIFACT_ROW_MIN_WIDTH = 280;

export function ArtifactRowGroup({ children, testId = "artifact-v1-row-group" }: { children: ReactNode; testId?: string }) {
  return (
    <div data-testid={testId} className="flex w-full flex-wrap gap-2">
      {children}
    </div>
  );
}

export const inlineRowStyle: CSSProperties = { flex: `1 0 ${ARTIFACT_ROW_MIN_WIDTH}px`, minWidth: 1 };

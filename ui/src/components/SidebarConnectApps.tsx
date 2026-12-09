import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink } from "@/lib/router";
import { useSidebar } from "@/context/SidebarContext";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import {
  getCachedAppBrandManifest,
  loadAppBrandManifest,
  resolveLocalAppBrandAssets,
  type AppBrandManifest,
  type LocalAppBrandAssets,
} from "@/lib/app-brand-assets";
import { cn } from "@/lib/utils";

export interface ConnectAppsLogoItem {
  readonly id: string;
  readonly label: string;
}

export type ConnectAppsLogoGroup = readonly [
  ConnectAppsLogoItem,
  ConnectAppsLogoItem,
  ConnectAppsLogoItem,
];

/**
 * Curated trios of bundled app providers whose artwork is resolved from the
 * shared app brand manifest (`ui/public/brands/apps/manifest.json`) via
 * `@/lib/app-brand-assets`.
 */
export const CONNECT_APPS_LOGO_GROUPS: readonly ConnectAppsLogoGroup[] = [
  [
    { id: "slack", label: "Slack" },
    { id: "gmail", label: "Gmail" },
    { id: "notion", label: "Notion" },
  ],
  [
    { id: "github", label: "GitHub" },
    { id: "linear", label: "Linear" },
    { id: "jira", label: "Jira" },
  ],
  [
    { id: "google-docs", label: "Google Docs" },
    { id: "stripe", label: "Stripe" },
    { id: "supabase", label: "Supabase" },
  ],
  [
    { id: "vercel", label: "Vercel" },
    { id: "sentry", label: "Sentry" },
    { id: "discord", label: "Discord" },
  ],
] as const;

const DEFAULT_CYCLE_INTERVAL_MS = 3800;
const DEFAULT_ENTER_DURATION_MS = 340;
const DEFAULT_EXIT_DURATION_MS = 220;
const DEFAULT_STAGGER_MS = 90;
const TRANSITION_CLEANUP_BUFFER_MS = 160;
const ENTER_ANIMATION_NAME = "connect-apps-logo-in";

function normalizeGroupIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return ((index % count) + count) % count;
}

export function parseCssTimeMs(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^(-?\d+(?:\.\d+)?|\.\d+)(ms|s)$/i.exec(trimmed);
  if (!match) return null;
  const amount = Number.parseFloat(match[1]!);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return match[2]!.toLowerCase() === "s" ? amount * 1000 : amount;
}

/**
 * Computes the fallback cleanup timeout from the live `--motion-connect-apps-*`
 * CSS custom properties so raising CSS durations or stagger delays cannot cause
 * the fallback timer to clip the incoming wave.
 */
export function resolveTransitionCleanupMs(
  element: Element | null,
  slotCount: number,
): number {
  let enterMs = DEFAULT_ENTER_DURATION_MS;
  let exitMs = DEFAULT_EXIT_DURATION_MS;
  let staggerMs = DEFAULT_STAGGER_MS;

  if (
    element &&
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function"
  ) {
    const styles = window.getComputedStyle(element);
    const parsedEnter = parseCssTimeMs(
      styles.getPropertyValue("--motion-connect-apps-enter"),
    );
    const parsedExit = parseCssTimeMs(
      styles.getPropertyValue("--motion-connect-apps-exit"),
    );
    const parsedStagger = parseCssTimeMs(
      styles.getPropertyValue("--motion-connect-apps-stagger"),
    );
    if (parsedEnter !== null) enterMs = parsedEnter;
    if (parsedExit !== null) exitMs = parsedExit;
    if (parsedStagger !== null) staggerMs = parsedStagger;
  }

  const maxSlotDelayMs = staggerMs * Math.max(0, slotCount - 1);
  return Math.max(enterMs, exitMs) + maxSlotDelayMs + TRANSITION_CLEANUP_BUFFER_MS;
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden",
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      setVisible(document.visibilityState !== "hidden");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  return visible;
}

function useAppBrandManifest(): {
  manifest: AppBrandManifest | null;
  loaded: boolean;
} {
  const [state, setState] = useState<{
    manifest: AppBrandManifest | null;
    loaded: boolean;
  }>(() => {
    const cached = getCachedAppBrandManifest();
    return { manifest: cached, loaded: cached !== null };
  });

  useEffect(() => {
    if (state.loaded) return;
    let active = true;
    void loadAppBrandManifest()
      .then((manifest) => {
        if (active) setState({ manifest, loaded: true });
      })
      .catch(() => {
        if (active) setState({ manifest: null, loaded: true });
      });
    return () => {
      active = false;
    };
  }, [state.loaded]);

  return state;
}

function FallbackGlyph({
  label,
  className,
}: {
  label: string;
  className?: string;
}) {
  const initial = (label.trim()[0] ?? "?").toUpperCase();
  return (
    <span
      className={cn("sidebar-connect-apps-fallback inline-flex", className)}
      data-slot="sidebar-connect-apps-fallback"
      aria-hidden="true"
    >
      {initial}
    </span>
  );
}

function BrandMark({
  item,
  assets,
  manifestLoaded,
  failedUrls,
  onImageError,
}: {
  item: ConnectAppsLogoItem;
  assets: LocalAppBrandAssets | null;
  manifestLoaded: boolean;
  failedUrls: ReadonlySet<string>;
  onImageError: (url: string) => void;
}) {
  if (!manifestLoaded) {
    return null;
  }

  const lightSrc =
    assets?.light && !failedUrls.has(assets.light) ? assets.light : null;
  const rawDarkSrc =
    assets?.dark && assets.dark !== assets.light ? assets.dark : null;
  const darkSrc =
    rawDarkSrc && !failedUrls.has(rawDarkSrc) ? rawDarkSrc : null;

  if (rawDarkSrc) {
    if (lightSrc && darkSrc) {
      return (
        <>
          <img
            src={lightSrc}
            alt=""
            aria-hidden="true"
            width={12}
            height={12}
            draggable={false}
            decoding="async"
            className="sidebar-connect-apps-mark dark:hidden"
            onError={() => onImageError(lightSrc)}
          />
          <img
            src={darkSrc}
            alt=""
            aria-hidden="true"
            width={12}
            height={12}
            draggable={false}
            decoding="async"
            className="sidebar-connect-apps-mark hidden dark:block"
            onError={() => onImageError(darkSrc)}
          />
        </>
      );
    }

    if (lightSrc) {
      // Dark variant failed to load; reuse the working light asset across themes.
      return (
        <img
          src={lightSrc}
          alt=""
          aria-hidden="true"
          width={12}
          height={12}
          draggable={false}
          decoding="async"
          className="sidebar-connect-apps-mark"
          onError={() => onImageError(lightSrc)}
        />
      );
    }

    if (darkSrc) {
      return (
        <>
          <FallbackGlyph label={item.label} className="dark:hidden" />
          <img
            src={darkSrc}
            alt=""
            aria-hidden="true"
            width={12}
            height={12}
            draggable={false}
            decoding="async"
            className="sidebar-connect-apps-mark hidden dark:block"
            onError={() => onImageError(darkSrc)}
          />
        </>
      );
    }

    return <FallbackGlyph label={item.label} />;
  }

  if (lightSrc) {
    return (
      <img
        src={lightSrc}
        alt=""
        aria-hidden="true"
        width={12}
        height={12}
        draggable={false}
        decoding="async"
        className="sidebar-connect-apps-mark"
        onError={() => onImageError(lightSrc)}
      />
    );
  }

  return <FallbackGlyph label={item.label} />;
}

export interface SidebarConnectAppsProps {
  /** Destination route; defaults to the company-scoped Apps catalog. */
  to?: string;
  /** Interval between staggered logo rotations in milliseconds. */
  cycleIntervalMs?: number;
  /** Pin a specific logo group index (useful for deterministic previews/tests). */
  activeGroupIndex?: number;
  /** Pause automatic rotation without forcing reduced motion. */
  paused?: boolean;
  className?: string;
}

interface LogoCycleState {
  readonly index: number;
  readonly fromIndex: number | null;
  readonly generation: number;
}

/**
 * Compact, pinned sidebar invitation rendered directly above the profile row
 * so users always see it even when their Recent Tasks list scrolls. Rotates
 * through curated trios of app marks with a calm left-to-right staggered
 * scale-and-blur morph (pausing on hover, focus, hidden tabs, or reduced motion).
 */
export function SidebarConnectApps({
  to = "/apps",
  cycleIntervalMs = DEFAULT_CYCLE_INTERVAL_MS,
  activeGroupIndex,
  paused = false,
  className,
}: SidebarConnectAppsProps) {
  const { isMobile, setSidebarOpen } = useSidebar();
  const prefersReducedMotion = usePrefersReducedMotion();
  const documentVisible = useDocumentVisible();
  const { manifest, loaded: manifestLoaded } = useAppBrandManifest();
  const stackRef = useRef<HTMLSpanElement | null>(null);
  const [isHovered, setIsHovered] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [failedUrls, setFailedUrls] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [cycleState, setCycleState] = useState<LogoCycleState>({
    index: 0,
    fromIndex: null,
    generation: 0,
  });

  const handleImageError = useCallback((url: string) => {
    setFailedUrls((current) => {
      if (current.has(url)) return current;
      const next = new Set(current);
      next.add(url);
      return next;
    });
  }, []);

  const groupCount = CONNECT_APPS_LOGO_GROUPS.length;
  const isControlled = activeGroupIndex !== undefined;
  const isInteracting = isHovered || isFocused;
  const displayedIndex = isControlled
    ? normalizeGroupIndex(activeGroupIndex, groupCount)
    : cycleState.index;

  const shouldCycle =
    !isControlled &&
    !paused &&
    !prefersReducedMotion &&
    documentVisible &&
    !isInteracting &&
    cycleIntervalMs > 0 &&
    groupCount > 1;

  useEffect(() => {
    if (!shouldCycle) return;
    const intervalId = window.setInterval(() => {
      setCycleState((previous) => ({
        index: normalizeGroupIndex(previous.index + 1, groupCount),
        fromIndex: previous.index,
        generation: previous.generation + 1,
      }));
    }, cycleIntervalMs);

    return () => window.clearInterval(intervalId);
  }, [shouldCycle, cycleIntervalMs, groupCount]);

  const currentGroup = CONNECT_APPS_LOGO_GROUPS[displayedIndex]!;

  useEffect(() => {
    if (cycleState.fromIndex === null) return;
    const activeGeneration = cycleState.generation;
    const cleanupDelayMs = resolveTransitionCleanupMs(
      stackRef.current,
      currentGroup.length,
    );
    const timeoutId = window.setTimeout(() => {
      setCycleState((current) =>
        current.generation === activeGeneration
          ? { ...current, fromIndex: null }
          : current,
      );
    }, cleanupDelayMs);
    return () => window.clearTimeout(timeoutId);
  }, [cycleState.fromIndex, cycleState.generation, currentGroup.length]);

  const outgoingGroup =
    !isControlled &&
    !prefersReducedMotion &&
    cycleState.fromIndex !== null &&
    cycleState.fromIndex !== displayedIndex
      ? CONNECT_APPS_LOGO_GROUPS[cycleState.fromIndex]!
      : null;

  const finishTransition = (generation: number) => {
    setCycleState((current) =>
      current.generation === generation && current.fromIndex !== null
        ? { ...current, fromIndex: null }
        : current,
    );
  };

  return (
    <div
      data-sidebar-connect-apps=""
      className={cn(
        "shrink-0 bg-border/50 px-3 pt-2 pb-0.5 dark:bg-muted",
        className,
      )}
    >
      <div className="px-2">
        <NavLink
          to={to}
          onClick={() => {
            if (isMobile) setSidebarOpen(false);
          }}
          onMouseEnter={() => setIsHovered(true)}
          onMouseLeave={() => setIsHovered(false)}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          data-slot="sidebar-connect-apps-link"
          data-group-index={displayedIndex}
          className={({ isActive }) =>
            cn(
              "sidebar-connect-apps-link group/connect-apps flex w-full min-w-0 items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-(length:--text-compact) font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              isActive && "sidebar-connect-apps-link-active",
            )
          }
        >
          <span className="min-w-0 truncate">Connect apps</span>
          <span
            ref={stackRef}
            className="sidebar-connect-apps-stack"
            aria-hidden="true"
            data-slot="sidebar-connect-apps-logos"
            data-transitioning={outgoingGroup ? "true" : undefined}
          >
            {currentGroup.map((item, slotIndex) => {
              const outgoingItem = outgoingGroup?.[slotIndex] ?? null;
              const currentAssets = manifest
                ? resolveLocalAppBrandAssets(manifest, item.id)
                : null;
              const outgoingAssets =
                manifest && outgoingItem
                  ? resolveLocalAppBrandAssets(manifest, outgoingItem.id)
                  : null;
              return (
                <span
                  key={slotIndex}
                  className="sidebar-connect-apps-tile"
                  data-slot-index={slotIndex}
                >
                  {outgoingItem ? (
                    <span
                      key={`out-${cycleState.generation}-${outgoingItem.id}`}
                      className="sidebar-connect-apps-glyph sidebar-connect-apps-glyph-out"
                    >
                      <BrandMark
                        item={outgoingItem}
                        assets={outgoingAssets}
                        manifestLoaded={manifestLoaded}
                        failedUrls={failedUrls}
                        onImageError={handleImageError}
                      />
                    </span>
                  ) : null}
                  <span
                    key={
                      outgoingItem
                        ? `in-${cycleState.generation}-${item.id}`
                        : `rest-${displayedIndex}-${item.id}`
                    }
                    className={cn(
                      "sidebar-connect-apps-glyph",
                      outgoingItem && "sidebar-connect-apps-glyph-in",
                    )}
                    data-app-id={item.id}
                    onAnimationEnd={
                      outgoingItem && slotIndex === currentGroup.length - 1
                        ? (event) => {
                            if (event.target !== event.currentTarget) return;
                            if (
                              event.animationName &&
                              event.animationName !== ENTER_ANIMATION_NAME
                            ) {
                              return;
                            }
                            finishTransition(cycleState.generation);
                          }
                        : undefined
                    }
                  >
                    <BrandMark
                      item={item}
                      assets={currentAssets}
                      manifestLoaded={manifestLoaded}
                      failedUrls={failedUrls}
                      onImageError={handleImageError}
                    />
                  </span>
                </span>
              );
            })}
          </span>
        </NavLink>
      </div>
    </div>
  );
}

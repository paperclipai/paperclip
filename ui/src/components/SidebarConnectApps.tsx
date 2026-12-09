import { useEffect, useState } from "react";
import { NavLink } from "@/lib/router";
import { useSidebar } from "@/context/SidebarContext";
import { cn } from "@/lib/utils";

export interface ConnectAppsLogoItem {
  readonly id: string;
  readonly label: string;
  readonly lightSrc: string;
  readonly darkSrc?: string;
}

export type ConnectAppsLogoGroup = readonly [
  ConnectAppsLogoItem,
  ConnectAppsLogoItem,
  ConnectAppsLogoItem,
];

/**
 * Curated trios of bundled app marks (`ui/public/brands/apps/*.svg`) that
 * quietly rotate in the pinned sidebar footer CTA. Every mark here has an
 * explicit SVG viewBox and a dark-mode asset when its light artwork is dark.
 */
export const CONNECT_APPS_LOGO_GROUPS: readonly ConnectAppsLogoGroup[] = [
  [
    { id: "slack", label: "Slack", lightSrc: "/brands/apps/slack.svg" },
    { id: "gmail", label: "Gmail", lightSrc: "/brands/apps/gmail.svg" },
    {
      id: "notion",
      label: "Notion",
      lightSrc: "/brands/apps/notion.svg",
      darkSrc: "/brands/apps/notion-dark.svg",
    },
  ],
  [
    {
      id: "github",
      label: "GitHub",
      lightSrc: "/brands/apps/github.svg",
      darkSrc: "/brands/apps/github-dark.svg",
    },
    {
      id: "linear",
      label: "Linear",
      lightSrc: "/brands/apps/linear.svg",
      darkSrc: "/brands/apps/linear-dark.svg",
    },
    {
      id: "jira",
      label: "Jira",
      lightSrc: "/brands/apps/jira.svg",
      darkSrc: "/brands/apps/jira-dark.svg",
    },
  ],
  [
    { id: "google-docs", label: "Google Docs", lightSrc: "/brands/apps/google-docs.svg" },
    { id: "stripe", label: "Stripe", lightSrc: "/brands/apps/stripe.svg" },
    { id: "supabase", label: "Supabase", lightSrc: "/brands/apps/supabase.svg" },
  ],
  [
    {
      id: "vercel",
      label: "Vercel",
      lightSrc: "/brands/apps/vercel.svg",
      darkSrc: "/brands/apps/vercel-dark.svg",
    },
    {
      id: "sentry",
      label: "Sentry",
      lightSrc: "/brands/apps/sentry.svg",
      darkSrc: "/brands/apps/sentry-dark.svg",
    },
    {
      id: "discord",
      label: "Discord",
      lightSrc: "/brands/apps/discord.svg",
      darkSrc: "/brands/apps/discord-dark.svg",
    },
  ],
] as const;

const DEFAULT_CYCLE_INTERVAL_MS = 3800;
const TRANSITION_CLEANUP_MS = 680;

function normalizeGroupIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return ((index % count) + count) % count;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(query.matches);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  return reduced;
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

function BrandMark({ item }: { item: ConnectAppsLogoItem }) {
  if (item.darkSrc) {
    return (
      <>
        <img
          src={item.lightSrc}
          alt=""
          aria-hidden="true"
          width={12}
          height={12}
          draggable={false}
          decoding="async"
          className="sidebar-connect-apps-mark dark:hidden"
        />
        <img
          src={item.darkSrc}
          alt=""
          aria-hidden="true"
          width={12}
          height={12}
          draggable={false}
          decoding="async"
          className="sidebar-connect-apps-mark hidden dark:block"
        />
      </>
    );
  }

  return (
    <img
      src={item.lightSrc}
      alt=""
      aria-hidden="true"
      width={12}
      height={12}
      draggable={false}
      decoding="async"
      className="sidebar-connect-apps-mark"
    />
  );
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
  const [isHovered, setIsHovered] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [cycleState, setCycleState] = useState<LogoCycleState>({
    index: 0,
    fromIndex: null,
    generation: 0,
  });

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

  useEffect(() => {
    if (cycleState.fromIndex === null) return;
    const activeGeneration = cycleState.generation;
    const timeoutId = window.setTimeout(() => {
      setCycleState((current) =>
        current.generation === activeGeneration
          ? { ...current, fromIndex: null }
          : current,
      );
    }, TRANSITION_CLEANUP_MS);
    return () => window.clearTimeout(timeoutId);
  }, [cycleState.fromIndex, cycleState.generation]);

  const currentGroup = CONNECT_APPS_LOGO_GROUPS[displayedIndex]!;
  const outgoingGroup =
    !isControlled &&
    !prefersReducedMotion &&
    cycleState.fromIndex !== null &&
    cycleState.fromIndex !== displayedIndex
      ? CONNECT_APPS_LOGO_GROUPS[cycleState.fromIndex]!
      : null;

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
            className="sidebar-connect-apps-stack"
            aria-hidden="true"
            data-slot="sidebar-connect-apps-logos"
            data-transitioning={outgoingGroup ? "true" : undefined}
          >
            {currentGroup.map((item, slotIndex) => {
              const outgoingItem = outgoingGroup?.[slotIndex] ?? null;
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
                      <BrandMark item={outgoingItem} />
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
                  >
                    <BrandMark item={item} />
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

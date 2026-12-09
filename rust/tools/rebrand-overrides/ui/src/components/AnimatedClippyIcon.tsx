import type { SVGProps } from "react";
import { cn } from "../lib/utils";
import { useBlockingPageGate } from "../hooks/usePageContentReady";

/** The "thinking" icon: the placeholder ring (ADR-032), drawn by the existing stroke animation. */
export function AnimatedClippyIcon({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="-1 -1 26 26" className={cn("clippy-thinking-icon", className)} aria-hidden="true" {...props}>
      <path
        className="clippy-thinking-icon-path"
        d="M18.5 7.5 a8 8 0 1 0 0 9"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Full-page loading state: a large, centered, gray animated mark. */
export function ClippyLoading({ className }: { className?: string }) {
  // While a full-page loading state is on screen the page has not loaded.
  useBlockingPageGate();
  return (
    <div role="status" className={cn("flex min-h-dvh w-full items-center justify-center", className)}>
      <AnimatedClippyIcon className="h-24 w-24 text-muted-foreground" />
      <span className="sr-only">Loading…</span>
    </div>
  );
}

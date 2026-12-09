import type { SVGProps } from "react";

interface ClippyLockupProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  decorative?: boolean;
  title?: string;
}

// Placeholder mark (ADR-032): an open ring and a dot in a 26.5-unit square. Replace with the
// final artwork; keep the viewBox so callers' sizing classes still fit.
const RING_PATH = "M20.6 10.9 A7.2 7.2 0 1 0 20.6 15.6";

function Mark() {
  return (
    <>
      <path d={RING_PATH} fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      <circle cx="14.3" cy="13.25" r="1.7" />
    </>
  );
}

/**
 * The Clippy lockup: mark plus wordmark, filled with `currentColor` so it follows the theme.
 * Size it with a height class (`h-5 w-auto`); width follows the aspect.
 */
export function ClippyLockup({ decorative = false, title = "Clippy", className, ...rest }: ClippyLockupProps) {
  return (
    <svg
      {...rest}
      className={className}
      viewBox="0 0 98 26.5"
      fill="currentColor"
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : title}
      focusable="false"
    >
      <Mark />
      <text x="31" y="19.6" fontFamily="Inter, InterVariable, system-ui, sans-serif" fontSize="18" fontWeight="600">
        Clippy
      </text>
    </svg>
  );
}

/** The mark alone, square. */
export function ClippyMark({ decorative = false, title = "Clippy", className, ...rest }: ClippyLockupProps) {
  return (
    <svg
      {...rest}
      className={className}
      viewBox="0 0 26.5 26.5"
      fill="currentColor"
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : title}
      focusable="false"
    >
      <Mark />
    </svg>
  );
}

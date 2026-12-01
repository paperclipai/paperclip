import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { BetTone } from "./project-bets";

const MARK_TONE: Record<BetTone, string> = {
  held: "border-(--rf-held) bg-(--rf-held-bg)",
  live: "border-(--rf-live)",
  done: "border-(--rf-done) bg-(--rf-done)",
  failed: "border-(--rf-failed)",
  idle: "border-(--rf-ink-3)",
};

/** The bet ring: hollow while open, filled when done, amber when it waits on you. */
export function BetMark({ tone, className }: { tone: BetTone; className?: string }) {
  return (
    <span
      aria-hidden
      data-tone={tone}
      className={cn("mt-0.5 block size-3.5 shrink-0 rounded-full border-2", MARK_TONE[tone], className)}
    />
  );
}

const PILL_TONE: Record<BetTone, string> = {
  held: "bg-(--rf-held-bg) text-(--rf-held)",
  live: "bg-(--rf-live-bg) text-(--rf-live)",
  done: "bg-(--rf-done-bg) text-(--rf-done)",
  failed: "bg-(--rf-failed-bg) text-(--rf-failed)",
  idle: "bg-(--rf-raised) text-muted-foreground",
};

/** Status pill on the tint pair of its meaning; grey when it means nothing urgent. */
export function BetPill({ tone, children, className }: { tone: BetTone; children: ReactNode; className?: string }) {
  return (
    <span
      data-tone={tone}
      className={cn("inline-flex w-fit shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium", PILL_TONE[tone], className)}
    >
      {children}
    </span>
  );
}

/** A small set of mutually exclusive views, like the prototype's segmented control. */
export function BetSegmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-(--rf-raised) p-0.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className="rounded-md px-3 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-(--rf-hover) aria-pressed:font-medium aria-pressed:text-foreground"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Page title and one plain sentence under it, with the page's controls on the right. */
export function BetPageHead({ title, sub, right }: { title: ReactNode; sub: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="flex max-w-2xl flex-col gap-1.5">
        <h1 className="text-balance text-3xl font-semibold tracking-tight text-foreground">{title}</h1>
        <p className="text-pretty text-sm text-muted-foreground">{sub}</p>
      </div>
      {right}
    </div>
  );
}

/** One label/value line of the project page's right rail. */
export function BetFact({ label, children, tone }: { label: string; children: ReactNode; tone?: "failed" }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-border py-2.5">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className={cn("min-w-0 truncate text-right text-sm tabular-nums text-foreground", tone === "failed" && "text-(--rf-failed)")}>{children}</span>
    </div>
  );
}

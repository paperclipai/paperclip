import type { ReactNode } from "react";
import { X } from "lucide-react";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/**
 * Settings page shape: a page is a stack of titled groups, each group is one
 * bordered card, and each card holds rows with the label and its explanation
 * on the left and the control on the right. Rows are divided by a hairline;
 * the last row has none. One shape for every settings page, so an operator
 * reads the same layout on General, Members, Profile and the rest.
 */

export function SettingsPage({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div data-slot="settings-page" className={cn("flex max-w-3xl flex-col gap-8", className)}>
      {children}
    </div>
  );
}

export function SettingsPageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div data-slot="settings-page-header" className="flex flex-col gap-3">
      <div className="flex min-h-10 items-center gap-3 border-b border-border pb-3">
        <h1 className="flex-1 text-lg font-semibold text-foreground">{title}</h1>
        {actions}
        <Link
          to="/dashboard"
          aria-label="Close settings"
          title="Close (Esc)"
          className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </Link>
      </div>
      {description ? (
        <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">{description}</p>
      ) : null}
    </div>
  );
}

export function SettingsGroup({
  title,
  description,
  tone = "default",
  children,
  className,
  testId,
}: {
  title?: ReactNode;
  description?: ReactNode;
  tone?: "default" | "danger";
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <section
      data-slot="settings-group"
      data-tone={tone}
      data-testid={testId}
      className={cn("flex flex-col gap-3", className)}
    >
      {title || description ? (
        <div className="flex flex-col gap-1">
          {title ? (
            <h2
              className={cn(
                "text-sm font-medium",
                tone === "danger" ? "text-destructive" : "text-foreground",
              )}
            >
              {title}
            </h2>
          ) : null}
          {description ? (
            <p className="text-sm leading-relaxed text-muted-foreground">{description}</p>
          ) : null}
        </div>
      ) : null}
      <div
        data-slot="settings-group-card"
        className={cn(
          "flex flex-col overflow-hidden rounded-md border",
          tone === "danger" ? "border-destructive/40" : "border-border",
        )}
      >
        {children}
      </div>
    </section>
  );
}

/**
 * One setting. `label` and `description` sit on the left; the control
 * (toggle, select, button) sits on the right. Use `stacked` for controls that
 * need the full width, like a text field or a set of choices, so they sit
 * under the label instead of beside it.
 */
export function SettingsRow({
  label,
  description,
  htmlFor,
  stacked = false,
  children,
  className,
  testId,
}: {
  label: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  stacked?: boolean;
  children?: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      data-slot="settings-row"
      data-testid={testId}
      className={cn(
        "flex border-b border-border px-(--control-inset-4) py-(--control-inset-3) last:border-b-0",
        stacked ? "flex-col gap-(--control-inset-3)" : "flex-wrap items-center gap-x-(--control-inset-4) gap-y-(--control-inset-2)",
        className,
      )}
    >
      <span className={cn("flex min-w-0 flex-col", !stacked && "flex-1 basis-60")}>
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-sm text-foreground">
            {label}
          </label>
        ) : (
          <span className="text-sm text-foreground">{label}</span>
        )}
        {description ? (
          <span className="text-xs leading-normal text-muted-foreground">{description}</span>
        ) : null}
      </span>
      {children !== undefined && children !== null && children !== false ? (
        <div className={cn("min-w-0", stacked ? "w-full" : "flex shrink-0 items-center gap-2")}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** A line under a control that reports saving, saved, or an error. */
export function SettingsRowStatus({
  id,
  error,
  pending,
  saved,
}: {
  id?: string;
  error?: string | null;
  pending?: boolean;
  saved?: boolean;
}) {
  if (error) {
    return (
      <p id={id} role="alert" className="text-xs text-destructive">
        {error}
      </p>
    );
  }
  return (
    <p id={id} role="status" className="min-h-4 text-xs text-muted-foreground">
      {pending ? "Saving…" : saved ? "Saved" : null}
    </p>
  );
}

/**
 * A compact segmented choice for a few mutually exclusive options, used in a
 * settings row in place of a row of separate bordered buttons.
 */
export function SettingsChoice<T extends string | number>({
  options,
  value,
  onChange,
  disabled,
  ariaLabel,
}: {
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T | undefined;
  onChange: (value: T) => void;
  disabled?: boolean;
  ariaLabel: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-slot="settings-choice"
      className="inline-flex flex-wrap items-center gap-0.5 rounded-lg bg-muted p-0.5"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              "min-h-(--control-size-7) rounded-md px-(--control-inset-3) py-(--control-inset-1) text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-60",
              active
                ? "bg-background font-medium text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** Text input styled to sit inside a settings row. */
export const settingsInputClassName =
  "min-h-(--control-size-10) w-full rounded-md border border-border bg-background px-(--control-inset-3) py-(--control-inset-1) text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30";

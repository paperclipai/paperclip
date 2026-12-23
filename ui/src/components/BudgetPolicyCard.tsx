import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { centsToUsd, usdToCents } from "@paperclipai/shared";
import { useEffect, useId, useState } from "react";
import type { BudgetPolicySummary, BudgetWindowKind } from "@paperclipai/shared";
import { AlertTriangle, Clock, PauseCircle, ShieldAlert, Wallet } from "lucide-react";
import { cn, formatCents } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

function centsInputValue(value: number) {
  return (value / 100).toFixed(2);
}

function parseDollarInput(value: string) {
  const normalized = value.trim();
  if (normalized.length === 0) return 0;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

function parseRunCapInput(value: string) {
  const normalized = value.trim();
  if (normalized.length === 0) return 0;
  const parsed = Number(normalized);
  if (!Number.isInteger(parsed) || parsed < 0) return null;
  return parsed;
}

const WINDOW_LABELS: Record<BudgetWindowKind, string> = {
  calendar_month_utc: "Monthly UTC",
  lifetime: "Lifetime",
  rolling_24h: "Rolling 24 hours",
  rolling_72h: "Rolling 72 hours",
  rolling_7d: "Rolling 7 days",
};

const WINDOW_SHORT_LABELS: Record<BudgetWindowKind, string> = {
  rolling_24h: "24h",
  rolling_72h: "72h",
  rolling_7d: "7d",
  calendar_month_utc: "Month",
  lifetime: "Lifetime",
};

const RUN_CAP_WINDOW_OPTIONS: BudgetWindowKind[] = [
  "rolling_24h",
  "rolling_72h",
  "rolling_7d",
  "calendar_month_utc",
  "lifetime",
];

function windowLabel(windowKind: BudgetPolicySummary["windowKind"], metric: BudgetPolicySummary["metric"]) {
  const prefix = WINDOW_LABELS[windowKind] ?? "Monthly UTC";
  return metric === "attempted_runs" ? `${prefix} attempted-run cap` : `${prefix} budget`;
}

function formatRunCount(value: number) {
  return `${Math.round(value)} ${Math.round(value) === 1 ? "run" : "runs"}`;
}

function policyIndicator({ status, paused, metric }: BudgetPolicySummary) {
  if (!uiRefresh) {
    const hard = status === "hard_stop";
    const warning = status === "warning";
    return {
      label: paused ? "Paused" : warning ? "Warning" : hard ? "Hard stop" : "Healthy",
      icon: hard ? ShieldAlert : warning ? AlertTriangle : metric === "attempted_runs" ? Clock : Wallet,
      text: hard ? "text-red-700 dark:text-red-300" : warning ? "text-amber-800 dark:text-amber-200" : "text-muted-foreground",
      surface: hard ? "text-red-700 dark:text-red-300 border-red-500/30 bg-red-500/10"
        : warning ? "text-amber-700 dark:text-amber-200 border-amber-500/30 bg-amber-500/10"
        : "text-emerald-700 dark:text-emerald-200 border-emerald-500/30 bg-emerald-500/10",
    };
  }
  if (status === "hard_stop") {
    return { label: paused ? "Paused" : "Hard stop", icon: ShieldAlert, text: "text-destructive", surface: "border-destructive/30 bg-danger-surface" };
  }
  if (paused || status === "warning") {
    return { label: paused ? "Paused" : "Warning", icon: paused ? PauseCircle : AlertTriangle, text: "text-warning", surface: "border-warning/30 bg-warning-surface" };
  }
  return { label: "Healthy", icon: metric === "attempted_runs" ? Clock : Wallet, text: "text-success", surface: "border-success/30 bg-success-surface" };
}

export function BudgetPolicyCard({
  summary,
  onSave,
  onWindowKindChange,
  onUnpricedUsagePolicyChange,
  onReservationChange,
  isSaving,
  compact = false,
  variant = "card",
}: {
  summary: BudgetPolicySummary;
  onSave?: (amount: number) => void;
  onWindowKindChange?: (windowKind: BudgetWindowKind) => void;
  onReservationChange?: (cents: string) => void;
  onUnpricedUsagePolicyChange?: (policy: "block" | "allow") => void;
  isSaving?: boolean;
  compact?: boolean;
  variant?: "card" | "plain";
}) {
  const isRunCap = summary.metric === "attempted_runs";
  const [draftBudget, setDraftBudget] = useState(
    isRunCap ? String(summary.amount) : centsInputValue(summary.amount),
  );

  useEffect(() => {
    setDraftBudget(isRunCap ? String(summary.amount) : centsInputValue(summary.amount));
  }, [summary.amount, isRunCap]);

  const [reservation, setReservation] = useState(centsToUsd(summary.reservationCents ?? 0));
  const reservationErrorId = useId();
  useEffect(() => setReservation(centsToUsd(summary.reservationCents ?? 0)), [summary.reservationCents]);
  let reservationCents: string | null = null;
  try { if (!reservation.trim().startsWith("-")) reservationCents = usdToCents(reservation.trim()); } catch { /* Shown as invalid input below. */ }
  const reservationSection = onReservationChange ? <div className="space-y-2">
    <label className="text-sm">Reserve per run (USD)
      <Input aria-label="Reserve per run (USD)" aria-invalid={reservationCents === null} aria-describedby={reservationCents === null ? reservationErrorId : undefined}
        value={reservation} onChange={event => setReservation(event.target.value)} inputMode="decimal" />
    </label>
    {reservationCents === null && <p id={reservationErrorId} role="alert" className="text-xs text-destructive">Enter a valid amount of zero or more.</p>}
    <p className="text-xs text-muted-foreground">An estimate held before each run starts. Zero disables the estimate. Actual provider charges may exceed it.</p>
    <Button variant="outline" disabled={isSaving || reservationCents === null || reservationCents === (summary.reservationCents ?? "0.0000000")}
      onClick={() => { if (reservationCents !== null) onReservationChange(reservationCents); }}>Update reservation</Button>
  </div> : null;

  const advancedSettings = !isRunCap && (onReservationChange || onUnpricedUsagePolicyChange) ? (
    <details className="space-y-3">
      <summary className="cursor-pointer text-sm font-medium">Advanced settings</summary>
      <div className="space-y-4">
        {onUnpricedUsagePolicyChange && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={summary.unpricedUsagePolicy !== "allow"} disabled={isSaving}
              onChange={(event) => onUnpricedUsagePolicyChange(event.target.checked ? "block" : "allow")} />
            Block new work when usage has no reliable price
          </label>
        )}
        {reservationSection}
      </div>
    </details>
  ) : null;

  const parsedDraft = isRunCap ? parseRunCapInput(draftBudget) : parseDollarInput(draftBudget);
  const canSave = typeof parsedDraft === "number" && parsedDraft !== summary.amount && Boolean(onSave);
  const progress = summary.amount > 0 ? Math.min(100, summary.utilizationPercent) : 0;
  const { label, icon: StatusIcon, text, surface } = policyIndicator(summary);
  const isPlain = variant === "plain";
  const formatAmount = (value: number) => (isRunCap ? formatRunCount(value) : formatCents(value));

  const observedBudgetGrid = isPlain ? (
    <div className="grid gap-6 sm:grid-cols-2">
      <div>
        <div className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
          {isRunCap ? `Attempted starts (${WINDOW_SHORT_LABELS[summary.windowKind]})` : "Observed"}
        </div>
        <div className="mt-2 text-xl font-semibold tabular-nums">{formatAmount(summary.observedAmount)}</div>
        <div className="mt-1 text-xs text-muted-foreground">
          {summary.amount > 0 ? `${summary.utilizationPercent}% of limit` : "No cap configured"}
        </div>
      </div>
      <div>
        <div className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
          {isRunCap ? "Hard cap" : "Budget"}
        </div>
        <div className="mt-2 text-xl font-semibold tabular-nums">
          {summary.amount > 0 ? formatAmount(summary.amount) : "Disabled"}
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          Soft alert at {summary.warnPercent}%{isRunCap ? " · Pre-lease enforced" : ""}{summary.paused && summary.pauseReason ? ` · ${summary.pauseReason} pause` : ""}
        </div>
      </div>
    </div>
  ) : (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className={`rounded-xl border border-border/70 ${uiStyle("bg-black/[0.18]", "bg-muted")} px-4 py-3`}>
        <div className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
          {isRunCap ? `Attempted starts (${WINDOW_SHORT_LABELS[summary.windowKind]})` : "Observed"}
        </div>
        <div className="mt-2 text-xl font-semibold tabular-nums">{formatAmount(summary.observedAmount)}</div>
        <div className="mt-1 text-xs text-muted-foreground">
          {summary.amount > 0 ? `${summary.utilizationPercent}% of limit` : "No cap configured"}
        </div>
      </div>
      <div className={`rounded-xl border border-border/70 ${uiStyle("bg-black/[0.18]", "bg-muted")} px-4 py-3`}>
        <div className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
          {isRunCap ? "Hard cap" : "Budget"}
        </div>
        <div className="mt-2 text-xl font-semibold tabular-nums">
          {summary.amount > 0 ? formatAmount(summary.amount) : "Disabled"}
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          Soft alert at {summary.warnPercent}%{isRunCap ? " · Pre-lease enforced" : ""}{summary.paused && summary.pauseReason ? ` · ${summary.pauseReason} pause` : ""}
        </div>
      </div>
    </div>
  );

  const progressSection = (
    <div className="space-y-2">
      {!isRunCap && summary.pendingRunCount > 0 && <p className="text-sm text-destructive">{summary.pendingRunCount} completed runs await accounting.</p>}
      {!isRunCap && summary.unpricedEventCount > 0 && (
        <p className="text-sm text-destructive">{summary.unpricedEventCount} usage events are unpriced. Known spend excludes their unknown cost.</p>
      )}
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>Remaining</span>
        <span>{summary.amount > 0 ? formatAmount(summary.remainingAmount) : "Unlimited"}</span>
      </div>
      <div className={cn("h-2 overflow-hidden rounded-full", isPlain ? "bg-border/70" : "bg-muted/70")}>
        <div
          role="progressbar"
          aria-valuenow={Math.round(progress)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`Budget utilization: ${Math.round(progress)}% used`}
          className={cn(
            "h-full rounded-full transition-(--tp-width-background-color) duration-200",
            summary.status === "hard_stop"
              ? "bg-(--status-task-blocked)"
              : summary.status === "warning"
                ? "bg-(--status-task-todo)"
                : "bg-(--status-task-done)",
          )}
          style={{ width: `${progress}%` }}
        />
      </div>
      {isRunCap && summary.attemptBreakdown && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1 text-xs text-muted-foreground tabular-nums">
          <span>Manual: <strong className="text-foreground">{summary.attemptBreakdown.manual}</strong></span>
          <span>Scheduled: <strong className="text-foreground">{summary.attemptBreakdown.scheduled}</strong></span>
          <span>Delegated: <strong className="text-foreground">{summary.attemptBreakdown.delegated}</strong></span>
          <span>Webhook: <strong className="text-foreground">{summary.attemptBreakdown.webhook}</strong></span>
          <span>Retried: <strong className="text-foreground">{summary.attemptBreakdown.retried}</strong></span>
          <span>Pre-lease failed: <strong className="text-foreground">{summary.attemptBreakdown.preLeaseFailed}</strong></span>
        </div>
      )}
    </div>
  );

  const pausedPane = summary.paused ? (
    <div className={cn("flex items-start gap-2 rounded-xl border px-3 py-2 text-sm", uiRefresh ? [text, surface] : "border-red-500/30 bg-red-500/10 text-red-900 dark:text-red-100")}>
      <PauseCircle className="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        {summary.scopeType === "project"
          ? "Execution is paused for this project until the budget block is resolved."
          : "Heartbeats are paused for this scope until the budget block is resolved."}
      </div>
    </div>
  ) : null;

  const saveSection = onSave ? (
    <div className={cn("space-y-3", isPlain ? "" : "rounded-xl border border-border/70 bg-background/50 p-3")}>
      {isRunCap && onWindowKindChange && (
        <div className="space-y-1.5">
          <div className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
            Rolling window
          </div>
          <div className="flex flex-wrap gap-1.5">
            {RUN_CAP_WINDOW_OPTIONS.map((kind) => (
              <button
                key={kind}
                type="button"
                disabled={isSaving}
                onClick={() => onWindowKindChange(kind)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                  summary.windowKind === kind
                    ? "border-foreground/30 bg-foreground text-background"
                    : "border-border bg-background text-muted-foreground hover:text-foreground",
                )}
              >
                {WINDOW_SHORT_LABELS[kind]}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <label className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
            {isRunCap ? "Max attempted runs" : "Budget (USD)"}
          </label>
          <Input
            value={draftBudget}
            onChange={(event) => setDraftBudget(event.target.value)}
            className="mt-2"
            inputMode={isRunCap ? "numeric" : "decimal"}
            placeholder={isRunCap ? "0" : "0.00"}
          />
        </div>
        <Button
          onClick={() => {
            if (typeof parsedDraft === "number" && onSave) onSave(parsedDraft);
          }}
          disabled={!canSave || isSaving || parsedDraft === null}
        >
          {isSaving
            ? "Saving..."
            : isRunCap
              ? summary.amount > 0
                ? "Update cap"
                : "Set cap"
              : summary.amount > 0
                ? "Update budget"
                : "Set budget"}
        </Button>
      </div>
    </div>
  ) : null;

  if (isPlain) {
    return (
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-6">
          <div>
            <div className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
              {summary.scopeType}
            </div>
            <div className="mt-2 text-xl font-semibold">{summary.scopeName}</div>
            <div className="mt-2 text-sm text-muted-foreground">{windowLabel(summary.windowKind, summary.metric)}</div>
          </div>
          <div
            className={cn(
              "inline-flex items-center gap-2 text-(length:--text-micro) uppercase tracking-(--tracking-caps)",
              text,
            )}
          >
            <StatusIcon className="h-3.5 w-3.5" />
            {label}
          </div>
        </div>

        {observedBudgetGrid}
        {progressSection}
        {pausedPane}
        {saveSection}
        {advancedSettings}
        {parsedDraft === null ? (
          <p className="text-xs text-destructive">
            {isRunCap ? "Enter a valid non-negative integer run cap." : "Enter a valid non-negative dollar amount."}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <Card className={cn("overflow-hidden border-border/70 bg-card/80", compact ? "" : "shadow-(--shadow-extract-2)")}>
      <CardHeader className={cn("gap-3", compact ? "px-4 pt-4 pb-2" : "px-5 pt-5 pb-3")}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
              {summary.scopeType}
            </div>
            <CardTitle className="mt-1 text-base">{summary.scopeName}</CardTitle>
            <CardDescription className="mt-1">{windowLabel(summary.windowKind, summary.metric)}</CardDescription>
          </div>
          <div className={cn("inline-flex items-center gap-2 rounded-full border px-3 py-1 text-(length:--text-micro) uppercase tracking-(--tracking-caps)", text, surface)}>
            <StatusIcon className="h-3.5 w-3.5" />
            {label}
          </div>
        </div>
      </CardHeader>
      <CardContent className={cn("space-y-4", compact ? "px-4 pb-4 pt-0" : "px-5 pb-5 pt-0")}>
        {observedBudgetGrid}
        {progressSection}
        {pausedPane}
        {saveSection}
        {advancedSettings}
        {parsedDraft === null ? (
          <p className="text-xs text-destructive">
            {isRunCap ? "Enter a valid non-negative integer run cap." : "Enter a valid non-negative dollar amount."}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

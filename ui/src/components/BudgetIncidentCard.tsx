import { uiStyle } from "@/lib/ui-refresh";
import { useState } from "react";
import type { BudgetIncident, BudgetPolicySummary } from "@paperclipai/shared";
import { AlertOctagon, AlertTriangle, ArrowUpRight } from "lucide-react";
import { formatCents } from "../lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

function centsInputValue(value: number) {
  return (value / 100).toFixed(2);
}

function parseDollarInput(value: string) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

function parseRunCapInput(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function formatRunCount(value: number) {
  return `${Math.round(value)} ${Math.round(value) === 1 ? "run" : "runs"}`;
}

function incidentStateLabel(incident: BudgetIncident) {
  if (incident.status === "resolved") return "Resolved";
  if (incident.status === "dismissed") return "Dismissed";
  if (incident.approvalStatus === "revision_requested") return "Escalated";
  if (incident.approvalStatus === "pending") return "Pending approval";
  return "Open";
}

export function BudgetIncidentCard({
  incident,
  policy,
  onRaiseAndResume,
  onAllowUnpricedUsage,
  onKeepPaused,
  isMutating,
}: {
  incident: BudgetIncident;
  policy?: BudgetPolicySummary | null;
  onRaiseAndResume: (amountCents: number) => void;
  onAllowUnpricedUsage?: () => void;
  onKeepPaused: () => void;
  isMutating?: boolean;
}) {
  const isWarning = incident.thresholdType === "soft";
  const isRunCap = incident.metric === "attempted_runs";
  const effectiveObserved = policy ? policy.observedAmount : incident.amountObserved;
  const effectiveLimit = policy ? policy.amount : incident.amountLimit;
  const reachedSharedLimit = incident.scopeType !== "agent" && !!policy && policy.observedAmount >= policy.amount;
  const isIncompleteAccountingHardStop =
    !isRunCap &&
    !reachedSharedLimit &&
    incident.thresholdType === "hard" &&
    (policy
      ? (policy.unpricedUsageBlocked ??
        (policy.unpricedUsagePolicy !== "allow" &&
          (policy.unpricedEventCount > 0 || (policy.status === "hard_stop" && policy.observedAmount < policy.amount))))
      : incident.amountObserved < incident.amountLimit);
  const [draftAmount, setDraftAmount] = useState(
    isRunCap
      ? String(Math.max(Math.round(effectiveObserved), Math.round(effectiveLimit)) + 6)
      : centsInputValue(isWarning
        ? Math.max(effectiveObserved, effectiveLimit) + 1000
        : Math.max(effectiveObserved + 1000, effectiveLimit)),
  );
  const parsed = isRunCap ? parseRunCapInput(draftAmount) : parseDollarInput(draftAmount);
  const stateLabel = incidentStateLabel(incident);
  const formatAmount = (value: number) => (isRunCap ? formatRunCount(value) : formatCents(value));

  return (
    <Card className={isWarning ? uiStyle("overflow-hidden border-amber-500/30 bg-amber-500/5", "overflow-hidden border-warning/30 bg-warning-surface") : uiStyle("overflow-hidden border-red-500/20 bg-(image:--gradient-extract-4)", "overflow-hidden border-destructive/30 bg-danger-surface")}>
      <CardHeader className="px-5 pt-5 pb-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <div className={isWarning
                ? `text-(length:--text-micro) uppercase tracking-(--tracking-caps) ${uiStyle("text-amber-700 dark:text-amber-200", "text-warning")}`
                : `text-(length:--text-micro) uppercase tracking-(--tracking-caps) ${uiStyle("text-red-700/90 dark:text-red-200/80", "text-destructive")}`}>
                {incident.scopeType} {isWarning ? "budget warning" : "hard stop"}
              </div>
              <Badge variant={incident.status === "resolved" ? "outline" : "secondary"}>
                {stateLabel}
              </Badge>
            </div>
            <CardTitle className={isWarning ? "mt-1 text-base" : uiStyle("mt-1 text-base text-red-950 dark:text-red-50", "mt-1 text-base text-destructive")}>{incident.scopeName}</CardTitle>
            <CardDescription className={isWarning ? "mt-1" : uiStyle("mt-1 text-red-900/75 dark:text-red-100/70", "mt-1 text-destructive")}>
              {isIncompleteAccountingHardStop
                ? `${formatCents(effectiveObserved)} of ${formatCents(effectiveLimit)} spent · ${incident.scopeType === "agent" ? "paused on unpriced or pending usage." : "agents with unpriced usage are paused, other agents continue."}`
                : isRunCap
                  ? isWarning
                    ? `${formatAmount(effectiveObserved)} of ${formatAmount(effectiveLimit)} attempted · work continues.`
                    : `${formatAmount(effectiveObserved)} of ${formatAmount(effectiveLimit)} attempted · paused pre-lease.`
                  : isWarning
                    ? `${formatCents(effectiveObserved)} of ${formatCents(effectiveLimit)} spent · work continues.`
                    : `${formatCents(effectiveObserved)} of ${formatCents(effectiveLimit)} spent · paused.`}
            </CardDescription>
          </div>
          {isWarning ? (
            <div className={`rounded-full border ${uiStyle("border-amber-500/30 bg-amber-500/10 p-2 text-amber-600 dark:text-amber-200", "border-warning/30 bg-warning-surface p-2 text-warning")}`}>
              <AlertTriangle className="h-4 w-4" />
            </div>
          ) : (
            <div className={`rounded-full border ${uiStyle("border-red-400/30 bg-red-500/10 p-2 text-red-600 dark:text-red-200", "border-destructive/30 bg-danger-surface p-2 text-destructive")}`}>
              <AlertOctagon className="h-4 w-4" />
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4 px-5 pb-5 pt-0">
        {isIncompleteAccountingHardStop ? null : (
          <div className="rounded-xl border border-border/60 bg-background/60 p-3">
            <label className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
              {isRunCap ? "New run cap (attempted runs)" : "New budget (USD)"}
            </label>
            <div className="mt-2 flex flex-col gap-3 sm:flex-row">
              <Input
                value={draftAmount}
                onChange={(event) => setDraftAmount(event.target.value)}
                inputMode={isRunCap ? "numeric" : "decimal"}
                placeholder={isRunCap ? "0" : "0.00"}
              />
              <Button
                className="gap-2"
                disabled={isMutating || parsed === null || parsed <= effectiveObserved}
                onClick={() => {
                  if (typeof parsed === "number") onRaiseAndResume(parsed);
                }}
              >
                <ArrowUpRight className="h-4 w-4" />
                {isMutating
                  ? "Applying..."
                  : isRunCap
                    ? isWarning
                      ? "Raise run cap"
                      : "Raise cap & resume"
                    : isWarning
                      ? "Raise budget"
                      : "Raise budget & resume"}
              </Button>
            </div>
            {parsed !== null && parsed <= effectiveObserved ? (
              <p className={uiStyle("mt-2 text-xs text-red-700 dark:text-red-200/80", "mt-2 text-xs text-destructive")}>
                Must exceed current spend.
              </p>
            ) : null}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          {isIncompleteAccountingHardStop && !onAllowUnpricedUsage ? (
            <p className="text-xs text-muted-foreground">
              Allow unpriced usage in the budget policy to resume.
            </p>
          ) : (
            <Button variant="ghost" size="sm" className="text-muted-foreground" disabled={isMutating} onClick={onKeepPaused}>
              {isWarning ? "Dismiss warning" : "Keep paused"}
            </Button>
          )}
          {isIncompleteAccountingHardStop && onAllowUnpricedUsage ? (
            <Button size="sm" disabled={isMutating} onClick={onAllowUnpricedUsage}>
              {isMutating ? "Applying..." : "Allow unpriced usage"}
            </Button>
          ) : isIncompleteAccountingHardStop ? (
            <Button variant="ghost" size="sm" className="text-muted-foreground" disabled={isMutating} onClick={onKeepPaused}>
              Keep paused
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

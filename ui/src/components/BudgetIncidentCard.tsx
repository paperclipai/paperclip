import { useState } from "react";
import type { BudgetIncident, BudgetPolicySummary } from "@paperclipai/shared";
import { AlertOctagon, AlertTriangle, ArrowUpRight, PauseCircle } from "lucide-react";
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
  onKeepPaused,
  isMutating,
}: {
  incident: BudgetIncident;
  policy?: BudgetPolicySummary | null;
  onRaiseAndResume: (amountCents: number) => void;
  onKeepPaused: () => void;
  isMutating?: boolean;
}) {
  const isWarning = incident.thresholdType === "soft";
  const effectiveObserved = policy ? policy.observedAmount : incident.amountObserved;
  const effectiveLimit = policy ? policy.amount : incident.amountLimit;
  const isIncompleteAccountingHardStop =
    incident.thresholdType === "hard" &&
    (policy
      ? (policy.unpricedUsageBlocked ??
        (policy.unpricedUsagePolicy !== "allow" &&
          (policy.unpricedEventCount > 0 || (policy.status === "hard_stop" && policy.observedAmount < policy.amount))))
      : incident.amountObserved < incident.amountLimit);
  const [draftAmount, setDraftAmount] = useState(
    centsInputValue(isWarning
      ? Math.max(effectiveObserved, effectiveLimit) + 1000
      : Math.max(effectiveObserved + 1000, effectiveLimit)),
  );
  const parsed = parseDollarInput(draftAmount);
  const stateLabel = incidentStateLabel(incident);

  return (
    <Card className={isWarning ? "overflow-hidden border-amber-500/30 bg-amber-500/5" : "overflow-hidden border-red-500/20 bg-(image:--gradient-extract-4)"}>
      <CardHeader className="px-5 pt-5 pb-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <div className={isWarning
                ? "text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-amber-700 dark:text-amber-200"
                : "text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-red-700/90 dark:text-red-200/80"}>
                {incident.scopeType} {isWarning ? "budget warning" : isIncompleteAccountingHardStop ? "incomplete accounting stop" : "hard stop"}
              </div>
              <Badge variant={incident.status === "resolved" ? "outline" : "secondary"}>
                {stateLabel}
              </Badge>
            </div>
            <CardTitle className={isWarning ? "mt-1 text-base" : "mt-1 text-base text-red-950 dark:text-red-50"}>{incident.scopeName}</CardTitle>
            <CardDescription className={isWarning ? "mt-1" : "mt-1 text-red-900/75 dark:text-red-100/70"}>
              {isIncompleteAccountingHardStop
                ? `Known spend is ${formatCents(effectiveObserved)} of ${formatCents(effectiveLimit)}, but accounting is incomplete (unpriced or unaccounted usage) and this policy blocks incomplete accounting.`
                : `Spending reached ${formatCents(effectiveObserved)} against a limit of ${formatCents(effectiveLimit)}.`}
            </CardDescription>
          </div>
          {isWarning ? (
            <div className="rounded-full border border-amber-500/30 bg-amber-500/10 p-2 text-amber-600 dark:text-amber-200">
              <AlertTriangle className="h-4 w-4" />
            </div>
          ) : (
            <div className="rounded-full border border-red-400/30 bg-red-500/10 p-2 text-red-600 dark:text-red-200">
              <AlertOctagon className="h-4 w-4" />
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4 px-5 pb-5 pt-0">
        {isWarning ? (
          <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-950/90 dark:text-amber-50/90">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              Spending crossed the warning threshold. This warning does not pause work.
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-2 rounded-xl border border-red-400/20 bg-red-500/10 px-3 py-2 text-sm text-red-950/90 dark:text-red-50/90">
            <PauseCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              {isIncompleteAccountingHardStop
                ? incident.scopeType === "project"
                  ? "Project execution is paused because this policy blocks unpriced or unaccounted usage. Update the policy to allow unpriced usage or wait for accounting to finish, then resume."
                  : "This scope is paused because this policy blocks unpriced or unaccounted usage. Messages and new runs won’t start until unpriced usage is allowed in the policy (or accounting finishes) and this scope is resumed."
                : incident.scopeType === "project"
                  ? "Project execution is paused. New work in this project will not start until you raise the budget and resume."
                  : "This scope is paused. Messages and new runs won’t start until you raise the budget and resume."}
            </div>
          </div>
        )}

        {isIncompleteAccountingHardStop ? (
          <div className="rounded-xl border border-border/60 bg-background/60 p-3 text-sm text-muted-foreground">
            Raising the dollar limit will not clear this stop while unpriced or unaccounted usage is blocked. Review this scope’s budget policy to allow unpriced usage or wait for pending accounting to settle, then resume.
          </div>
        ) : (
          <div className="rounded-xl border border-border/60 bg-background/60 p-3">
            <label className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
              New budget (USD)
            </label>
            <div className="mt-2 flex flex-col gap-3 sm:flex-row">
              <Input
                value={draftAmount}
                onChange={(event) => setDraftAmount(event.target.value)}
                inputMode="decimal"
                placeholder="0.00"
              />
              <Button
                className="gap-2"
                disabled={isMutating || parsed === null || parsed <= effectiveObserved}
                onClick={() => {
                  if (typeof parsed === "number") onRaiseAndResume(parsed);
                }}
              >
                <ArrowUpRight className="h-4 w-4" />
                {isMutating ? "Applying..." : isWarning ? "Raise budget" : "Raise budget & resume"}
              </Button>
            </div>
            {parsed !== null && parsed <= effectiveObserved ? (
              <p className="mt-2 text-xs text-red-700 dark:text-red-200/80">
                The new budget must exceed current observed spend.
              </p>
            ) : null}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          {!isWarning ? (
            <p className="text-xs text-muted-foreground">
              Keeping paused dismisses this alert without resuming work.
            </p>
          ) : <span />}
          <Button variant="ghost" className="text-muted-foreground" disabled={isMutating} onClick={onKeepPaused}>
            {isWarning ? "Dismiss warning" : "Keep paused"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

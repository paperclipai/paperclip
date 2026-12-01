import { useState } from "react";
import type { BudgetIncident } from "@paperclipai/shared";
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
  onRaiseAndResume,
  onKeepPaused,
  isMutating,
}: {
  incident: BudgetIncident;
  onRaiseAndResume: (amountCents: number) => void;
  onKeepPaused: () => void;
  isMutating?: boolean;
}) {
  const isWarning = incident.thresholdType === "soft";
  const [draftAmount, setDraftAmount] = useState(
    centsInputValue(isWarning
      ? Math.max(incident.amountObserved, incident.amountLimit) + 1000
      : Math.max(incident.amountObserved + 1000, incident.amountLimit)),
  );
  const parsed = parseDollarInput(draftAmount);
  const stateLabel = incidentStateLabel(incident);

  return (
    <Card className={isWarning ? "overflow-hidden border-(--rf-held)/30 bg-(--rf-held-bg)" : "overflow-hidden border-(--rf-failed)/20 bg-(image:--gradient-extract-4)"}>
      <CardHeader className="px-5 pt-5 pb-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <div className={isWarning
  ? "text-(length:--text-micro) text-(--rf-held)"
  : "text-(length:--text-micro) text-(--rf-failed)"}>
                {incident.scopeType} {isWarning ? "budget warning" : "hard stop"}
              </div>
              <Badge variant={incident.status === "resolved" ? "outline" : "secondary"}>
                {stateLabel}
              </Badge>
            </div>
            <CardTitle className={isWarning ? "mt-1 text-base" : "mt-1 text-base text-(--rf-failed)"}>{incident.scopeName}</CardTitle>
            <CardDescription className={isWarning ? "mt-1" : "mt-1 text-(--rf-failed)"}>
              {incident.thresholdType === "hard" && incident.amountObserved < incident.amountLimit
                ? `Accounting is incomplete. Known spend is ${formatCents(incident.amountObserved)}; review pending or unpriced usage in the budget policy.`
                : `Spending reached ${formatCents(incident.amountObserved)} against a limit of ${formatCents(incident.amountLimit)}.`}
            </CardDescription>
          </div>
          {isWarning ? (
            <div className="rounded-full border border-(--rf-held)/30 bg-(--rf-held-bg) p-2 text-(--rf-held)">
              <AlertTriangle className="h-4 w-4" />
            </div>
          ) : (
            <div className="rounded-full border border-(--rf-failed)/30 bg-(--rf-failed-bg) p-2 text-(--rf-failed)">
              <AlertOctagon className="h-4 w-4" />
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4 px-5 pb-5 pt-0">
        {isWarning ? (
          <div className="flex items-start gap-2 rounded-xl border border-(--rf-held)/30 bg-(--rf-held-bg) px-3 py-2 text-sm text-(--rf-held)">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              Spending crossed the warning threshold. This warning does not pause work.
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-2 rounded-xl border border-(--rf-failed)/20 bg-(--rf-failed-bg) px-3 py-2 text-sm text-(--rf-failed)">
            <PauseCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              {incident.scopeType === "project"
                ? "Project execution is paused. New work in this project will not start until you resolve the budget incident."
                : "This scope is paused. New heartbeats will not start until you resolve the budget incident."}
            </div>
          </div>
        )}

        <div className="rounded-xl border border-border/60 bg-background/60 p-3">
  <label className="text-(length:--text-micro) text-muted-foreground">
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
              disabled={isMutating || parsed === null || parsed <= incident.amountObserved}
              onClick={() => {
                if (typeof parsed === "number") onRaiseAndResume(parsed);
              }}
            >
              <ArrowUpRight className="h-4 w-4" />
              {isMutating ? "Applying..." : isWarning ? "Raise budget" : "Raise budget & resume"}
            </Button>
          </div>
          {parsed !== null && parsed <= incident.amountObserved ? (
            <p className="mt-2 text-xs text-(--rf-failed)">
              The new budget must exceed current observed spend.
            </p>
          ) : null}
        </div>

        <div className="flex justify-end">
          <Button variant="ghost" className="text-muted-foreground" disabled={isMutating} onClick={onKeepPaused}>
            {isWarning ? "Dismiss warning" : "Keep paused"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

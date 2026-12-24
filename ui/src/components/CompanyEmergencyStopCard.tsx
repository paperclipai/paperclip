import { useState } from "react";
import type { CompanyStopStatus } from "@paperclipai/shared";
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  OctagonX,
  Play,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { cn } from "../lib/utils";

export interface CompanyEmergencyStopCardProps {
  companyName: string;
  status: CompanyStopStatus;
  onEmergencyStop?: (reason: string | null) => void;
  onResume?: () => void;
  onRefresh?: () => void;
  isStopping?: boolean;
  isResuming?: boolean;
  isRefreshing?: boolean;
  error?: string | null;
}

function formatUtcTimestamp(value: Date | string | null) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function VerificationRow({
  label,
  value,
  ok,
  warning = false,
  loading = false,
  neutral = false,
}: {
  label: string;
  value: string;
  ok: boolean;
  warning?: boolean;
  loading?: boolean;
  neutral?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className="inline-flex items-center gap-1.5 font-medium tabular-nums">
        {loading ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-(--status-task-todo)" />
        ) : warning ? (
          <AlertTriangle className="h-3.5 w-3.5 text-(--status-task-todo)" />
        ) : neutral ? (
          <Activity className="h-3.5 w-3.5 text-muted-foreground" />
        ) : ok ? (
          <CheckCircle2 className="h-3.5 w-3.5 text-(--status-task-done)" />
        ) : (
          <AlertOctagon className="h-3.5 w-3.5 text-destructive" />
        )}
        <span className={cn(warning && "text-(--status-task-todo)")}>{value}</span>
      </span>
    </div>
  );
}

export function CompanyEmergencyStopCard({
  companyName,
  status,
  onEmergencyStop,
  onResume,
  onRefresh,
  isStopping = false,
  isResuming = false,
  isRefreshing = false,
  error = null,
}: CompanyEmergencyStopCardProps) {
  const [confirming, setConfirming] = useState(false);
  const [reasonDraft, setReasonDraft] = useState(status.stopReason ?? "");

  const isStopped = status.emergencyStopped;
  const isOtherNonActive = !status.emergencyStopped && status.admissionBlocked;
  const isVerified = isStopped && status.verifiedStopped;
  const unconfirmedLeaseCount = status.unconfirmedLeaseCount ?? status.unconfirmedLeases.length;
  const hasUnconfirmedLeases = isStopped && !isVerified && unconfirmedLeaseCount > 0 && status.activeRuns === 0;
  const isDraining = isStopping || (isStopped && !isVerified && !hasUnconfirmedLeases);
  const queuedTotal = status.queuedRuns + status.scheduledRetryRuns;
  const activeWorkTotal = status.activeRuns + status.activeBrowserSessions;
  const stoppedAtFormatted = formatUtcTimestamp(status.stoppedAt);

  return (
    <div className="space-y-4">
      {isStopped && (
        <div
          role="alert"
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3",
            isVerified
              ? "border-(--status-task-done)/40 bg-(--status-task-done)/10"
              : hasUnconfirmedLeases
                ? "border-(--status-task-todo)/40 bg-(--status-task-todo)/10"
                : "border-destructive/40 bg-destructive/10",
          )}
        >
          <div className="flex items-start gap-2.5">
            {isVerified ? (
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-(--status-task-done)" />
            ) : isDraining ? (
              <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-destructive" />
            ) : (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-(--status-task-todo)" />
            )}
            <div>
              <div className="text-sm font-semibold">
                {isVerified
                  ? "Company stopped — verified zero active runs, leases, and sandboxes"
                  : isDraining
                    ? "Emergency STOP in progress — cancelling runs and terminating sandboxes..."
                    : `Company stopped — ${unconfirmedLeaseCount} provider sandbox termination ${unconfirmedLeaseCount === 1 ? "receipt" : "receipts"} still unconfirmed`}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                Persisted across restarts{stoppedAtFormatted ? ` since ${stoppedAtFormatted}` : ""}
                {status.stopReason ? ` · Reason: ${status.stopReason}` : ""}
              </div>
            </div>
          </div>

          {onResume && (
            <Button
              size="sm"
              variant="outline"
              onClick={onResume}
              disabled={isStopping || isResuming}
            >
              <Play className="mr-1.5 h-3.5 w-3.5" />
              {isResuming ? "Resuming..." : "Resume company"}
            </Button>
          )}
        </div>
      )}

      <Card className="overflow-hidden border-border">
        <CardHeader className="px-5 pt-5 pb-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <span className="text-(length:--text-micro) uppercase tracking-(--tracking-caps) text-muted-foreground">
                  Execution kill switch
                </span>
                <Badge
                  variant="outline"
                  className={cn(
                    !status.admissionBlocked
                      ? "border-(--status-task-done)/40 bg-(--status-task-done)/10 text-(--status-task-done)"
                      : isVerified
                        ? "border-border bg-muted text-foreground"
                        : "border-destructive/40 bg-destructive/10 text-destructive",
                  )}
                >
                  {!status.admissionBlocked
                    ? "Active"
                    : isOtherNonActive
                      ? status.companyStatus === "archived"
                        ? "Archived"
                        : `Paused (${status.pauseReason ?? "manual"})`
                      : isDraining
                        ? "Stopping..."
                        : isVerified
                          ? "Verified stopped"
                          : `Stopped (${unconfirmedLeaseCount} unconfirmed)`}
                </Badge>
              </div>
              <CardTitle className="mt-1 text-base">{companyName}</CardTitle>
              <CardDescription className="mt-1">
                Blocks all new starts and retries, cancels queued and running work, terminates active Daytona sandboxes, and keeps the UI online so you can verify stop proof.
              </CardDescription>
            </div>

            {!isStopped && !isOtherNonActive && !confirming && onEmergencyStop && (
              <Button variant="destructive" size="sm" onClick={() => setConfirming(true)} disabled={isStopping}>
                <OctagonX className="mr-1.5 h-4 w-4" />
                Emergency STOP
              </Button>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-4 px-5 pb-5">
          {confirming && onEmergencyStop && (
            <div className="space-y-3 rounded-xl border border-destructive/40 bg-destructive/5 p-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-destructive">
                <AlertOctagon className="h-4 w-4" />
                Confirm immediate Emergency STOP
              </div>
              <p className="text-xs text-muted-foreground">
                This will immediately block all manual, scheduled, webhook, and retry starts, cancel{" "}
                <strong>{activeWorkTotal} active</strong> and <strong>{queuedTotal} queued</strong> runs, and terminate{" "}
                <strong>{status.liveProviderSandboxes} active sandboxes</strong>. The company stays stopped across restarts until you click Resume.
              </p>
              <Input
                value={reasonDraft}
                onChange={(e) => setReasonDraft(e.target.value)}
                placeholder="Optional audit reason (e.g., pilot stop verification)"
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={isStopping}
                  onClick={() => {
                    setConfirming(false);
                    onEmergencyStop(reasonDraft.trim() || null);
                  }}
                >
                  {isStopping ? "Stopping..." : "Stop everything now"}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setConfirming(false)} disabled={isStopping}>
                  Cancel
                </Button>
              </div>
            </div>
          )}

          {error && (
            <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-xs font-medium text-muted-foreground">
                Live stop-verification proof
              </div>
              {onRefresh && (
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onRefresh} disabled={isRefreshing}>
                  <RefreshCw className={cn("mr-1.5 h-3 w-3", isRefreshing && "animate-spin")} />
                  {hasUnconfirmedLeases ? "Re-check leases" : "Refresh proof"}
                </Button>
              )}
            </div>

            <div className="divide-y divide-border/60 rounded-xl border border-border/70">
              <VerificationRow
                label="Admission gate (manual, scheduled, webhook, retries)"
                value={status.admissionBlocked ? "Blocked · persisted in Postgres" : "Accepting work"}
                ok={status.admissionBlocked}
                neutral={!status.admissionBlocked}
              />
              <VerificationRow
                label="Queued & scheduled-retry runs"
                value={queuedTotal === 0 ? "0 queued" : `${status.queuedRuns} queued · ${status.scheduledRetryRuns} retry`}
                ok={queuedTotal === 0}
                neutral={!isStopped}
              />
              <VerificationRow
                label="Active heartbeat runs & browser sessions"
                value={activeWorkTotal === 0 ? "0 active" : `${status.activeRuns} runs · ${status.activeBrowserSessions} browser`}
                ok={activeWorkTotal === 0}
                loading={isDraining && activeWorkTotal > 0}
                neutral={!isStopped}
              />
              <VerificationRow
                label="Native runner controller leases"
                value={status.activeControllerLeases === 0 ? "0 active · all finalized" : `${status.activeControllerLeases} held`}
                ok={status.activeControllerLeases === 0}
                loading={isDraining && status.activeControllerLeases > 0}
                neutral={!isStopped}
              />
              <VerificationRow
                label="Provider sandboxes (Daytona environment_leases)"
                value={
                  unconfirmedLeaseCount === 0
                    ? `0 live · ${status.terminationReceipts} termination ${status.terminationReceipts === 1 ? "receipt" : "receipts"}`
                    : hasUnconfirmedLeases
                      ? `${unconfirmedLeaseCount} unconfirmed · ${status.terminationReceipts} ${status.terminationReceipts === 1 ? "receipt" : "receipts"}`
                      : `${status.liveProviderSandboxes} live`
                }
                ok={unconfirmedLeaseCount === 0}
                warning={hasUnconfirmedLeases}
                loading={isDraining && unconfirmedLeaseCount > 0}
                neutral={!isStopped}
              />
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

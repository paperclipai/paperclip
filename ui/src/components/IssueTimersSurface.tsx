import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, Play, X, CalendarClock } from "lucide-react";
import type { IssueTimer } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { issueTimersQueryOptions } from "@/lib/issue-timers-query";
import { formatMonitorAbsolute, formatMonitorEta } from "@/lib/issue-monitor";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { PropertyRow } from "@/components/issue-properties/primitives";
import { toDateTimeLocalValue } from "@/components/issue-properties/helpers";

export function useIssueTimers(
  issueId: string | undefined,
  opts?: { includeCompleted?: boolean; enabled?: boolean },
) {
  return useQuery(issueTimersQueryOptions(issueId, opts));
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  return fallback;
}

export function useIssueTimerMutations(issueId: string) {
  const queryClient = useQueryClient();
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.issues.timers(issueId) });
  };

  const clearError = (timerId: string) => {
    setActionErrors((prev) => {
      if (!(timerId in prev)) return prev;
      const next = { ...prev };
      delete next[timerId];
      return next;
    });
  };

  const setError = (timerId: string, err: unknown, fallback: string) => {
    setActionErrors((prev) => ({ ...prev, [timerId]: errorMessage(err, fallback) }));
  };

  const cancelMutation = useMutation({
    mutationFn: (timerId: string) => issuesApi.cancelTimer(issueId, timerId),
    onMutate: (timerId) => clearError(timerId),
    onSuccess: invalidate,
    onError: (err, timerId) => setError(timerId, err, "Could not cancel timer."),
  });

  const runNowMutation = useMutation({
    mutationFn: (timerId: string) => issuesApi.runTimerNow(issueId, timerId),
    onMutate: (timerId) => clearError(timerId),
    onSuccess: invalidate,
    onError: (err, timerId) => setError(timerId, err, "Could not run timer now."),
  });

  const rescheduleMutation = useMutation({
    mutationFn: ({ timerId, fireAt }: { timerId: string; fireAt: string }) =>
      issuesApi.updateTimer(issueId, timerId, { fireAt }),
    onMutate: ({ timerId }) => clearError(timerId),
    onSuccess: invalidate,
    onError: (err, { timerId }) => setError(timerId, err, "Could not reschedule timer."),
  });

  return { cancelMutation, runNowMutation, rescheduleMutation, actionErrors };
}

interface TimerRowActionsProps {
  timer: IssueTimer;
  busy?: boolean;
  error?: string | null;
  onCancel: (timerId: string) => void | Promise<unknown>;
  onRunNow?: (timerId: string) => void | Promise<unknown>;
  onReschedule: (timerId: string, fireAt: string) => void | Promise<unknown>;
}

function TimerRescheduleInline({
  timer,
  busy,
  onSave,
  onClose,
}: {
  timer: IssueTimer;
  busy?: boolean;
  onSave: (fireAtIso: string) => void | Promise<unknown>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(() => toDateTimeLocalValue(timer.fireAt));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
      setError("Pick a future time.");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await onSave(parsed.toISOString());
      onClose();
    } catch (err) {
      setError(errorMessage(err, "Could not reschedule timer."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="mt-1.5 flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <input
          type="datetime-local"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          aria-label="New timer time"
          className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        />
        <Button type="submit" size="xs" disabled={busy || submitting}>
          Save
        </Button>
        <Button type="button" variant="ghost" size="xs" onClick={onClose} disabled={busy || submitting}>
          Cancel
        </Button>
      </div>
      {error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
    </form>
  );
}

function TimerItemRow({ timer, busy, error, onCancel, onRunNow, onReschedule }: TimerRowActionsProps) {
  const [editing, setEditing] = useState(false);
  const now = new Date();
  const formattedTime = formatMonitorAbsolute(timer.fireAt, {}, now);
  const eta = formatMonitorEta(timer.fireAt, now);

  return (
    <div className="rounded-md border border-border/70 bg-background px-2.5 py-2 text-xs">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="font-medium text-foreground break-words">{timer.label}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {formattedTime} · {eta}
          </div>
        </div>
        {timer.status === "scheduled" ? (
          <div className="flex shrink-0 items-center gap-0.5">
            {onRunNow ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
                aria-label={`Run "${timer.label}" now`}
                title="Run now"
                disabled={busy}
                onClick={() => void onRunNow(timer.id)}
              >
                <Play className="h-3 w-3" />
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="h-6 w-6 text-muted-foreground hover:text-foreground"
              aria-label={`Reschedule "${timer.label}"`}
              title="Reschedule"
              disabled={busy}
              onClick={() => setEditing((v) => !v)}
            >
              <CalendarClock className="h-3 w-3" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="h-6 w-6 text-muted-foreground hover:text-destructive"
              aria-label={`Cancel "${timer.label}"`}
              title="Cancel timer"
              disabled={busy}
              onClick={() => void onCancel(timer.id)}
            >
              <X className="h-3 w-3" />
            </Button>
          </div>
        ) : (
          <span className="shrink-0 text-xs capitalize text-muted-foreground">{timer.status}</span>
        )}
      </div>
      {error ? (
        <p className="mt-1 text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {editing && timer.status === "scheduled" ? (
        <TimerRescheduleInline
          timer={timer}
          busy={busy}
          onSave={(fireAt) => onReschedule(timer.id, fireAt)}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </div>
  );
}

export interface IssueTimersHeaderPillProps {
  issueId: string;
  timersOverride?: IssueTimer[];
  onCancelOverride?: (timerId: string) => void | Promise<unknown>;
  onRunNowOverride?: (timerId: string) => void | Promise<unknown>;
  onRescheduleOverride?: (timerId: string, fireAt: string) => void | Promise<unknown>;
}

/**
 * Subtle header pill (`⏱ N`) rendered only when active scheduled timers exist.
 * Never docks over the chat composer and never sets a blocking monitor state.
 */
export function IssueTimersHeaderPill({
  issueId,
  timersOverride,
  onCancelOverride,
  onRunNowOverride,
  onRescheduleOverride,
}: IssueTimersHeaderPillProps) {
  const [open, setOpen] = useState(false);
  const query = useIssueTimers(issueId, { includeCompleted: false, enabled: timersOverride === undefined });
  const { cancelMutation, runNowMutation, rescheduleMutation, actionErrors } = useIssueTimerMutations(issueId);

  const timers = timersOverride ?? query.data ?? [];
  const scheduled = useMemo(
    () => timers.filter((t) => t.status === "scheduled"),
    [timers],
  );

  if (scheduled.length === 0) return null;

  const busy = cancelMutation.isPending || runNowMutation.isPending || rescheduleMutation.isPending;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-6 gap-1 rounded-full border border-border/70 bg-muted/40 px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label={`${scheduled.length} scheduled ${scheduled.length === 1 ? "timer" : "timers"}`}
          title={`${scheduled.length} scheduled ${scheduled.length === 1 ? "timer" : "timers"}`}
        >
          <Clock className="h-3 w-3 shrink-0" />
          <span>{scheduled.length}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold text-foreground">
            Scheduled timers ({scheduled.length})
          </span>
        </div>
        <div className="flex flex-col gap-1.5">
          {scheduled.map((timer) => (
            <TimerItemRow
              key={timer.id}
              timer={timer}
              busy={busy}
              error={actionErrors[timer.id] ?? null}
              onCancel={(id) => (onCancelOverride ? onCancelOverride(id) : cancelMutation.mutateAsync(id))}
              onRunNow={(id) => (onRunNowOverride ? onRunNowOverride(id) : runNowMutation.mutateAsync(id))}
              onReschedule={(id, fireAt) =>
                onRescheduleOverride
                  ? onRescheduleOverride(id, fireAt)
                  : rescheduleMutation.mutateAsync({ timerId: id, fireAt })
              }
            />
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export interface IssueTimerInlineReceiptProps {
  timer: IssueTimer;
  busy?: boolean;
  error?: string | null;
  onCancel?: (timerId: string) => void | Promise<unknown>;
  onReschedule?: (timerId: string, fireAt: string) => void | Promise<unknown>;
  className?: string;
}

/**
 * Compact quiet inline receipt rendered in the conversation/thread when a timer
 * is scheduled. Scrolls away naturally with the conversation.
 */
export function IssueTimerInlineReceipt({
  timer,
  busy = false,
  error = null,
  onCancel,
  onReschedule,
  className,
}: IssueTimerInlineReceiptProps) {
  const [editing, setEditing] = useState(false);
  const now = new Date();
  const formattedTime = formatMonitorAbsolute(timer.fireAt, {}, now);
  const isScheduled = timer.status === "scheduled";

  const statusText =
    timer.status === "scheduled"
      ? `Scheduled · ${formattedTime}`
      : timer.status === "fired"
        ? `Done · ${formattedTime}`
        : `Cancelled`;

  return (
    <div
      data-slot="issue-timer-receipt"
      className={cn(
        "rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground",
        !isScheduled && "opacity-75",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="font-medium text-foreground/90">{statusText}</span>
          <span aria-hidden="true">—</span>
          <span className="truncate text-foreground/80">{timer.label}</span>
        </div>
        {isScheduled && (onReschedule || onCancel) ? (
          <div className="flex shrink-0 items-center gap-1">
            {onReschedule ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => setEditing((v) => !v)}
                className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                Reschedule
              </button>
            ) : null}
            {onCancel ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onCancel(timer.id)}
                className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-50"
              >
                Cancel
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {error ? (
        <p className="mt-1 text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {editing && isScheduled && onReschedule ? (
        <TimerRescheduleInline
          timer={timer}
          busy={busy}
          onSave={(fireAt) => onReschedule(timer.id, fireAt)}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </div>
  );
}

export interface IssueTimersInlineReceiptsListProps {
  issueId: string;
  className?: string;
}

/**
 * Renders scheduled timer inline receipts inside the scrolling thread/conversation
 * so each scheduled timer has a quiet confirmation that scrolls away naturally.
 */
export function IssueTimersInlineReceiptsList({
  issueId,
  className,
}: IssueTimersInlineReceiptsListProps) {
  const query = useIssueTimers(issueId, { includeCompleted: false });
  const { cancelMutation, rescheduleMutation, actionErrors } = useIssueTimerMutations(issueId);

  const scheduled = useMemo(
    () => (query.data ?? []).filter((t) => t.status === "scheduled"),
    [query.data],
  );

  if (scheduled.length === 0) return null;

  const busy = cancelMutation.isPending || rescheduleMutation.isPending;

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {scheduled.map((timer) => (
        <IssueTimerInlineReceipt
          key={timer.id}
          timer={timer}
          busy={busy}
          error={actionErrors[timer.id] ?? null}
          onCancel={(id) => cancelMutation.mutateAsync(id)}
          onReschedule={(id, fireAt) => rescheduleMutation.mutateAsync({ timerId: id, fireAt })}
        />
      ))}
    </div>
  );
}

export interface IssueTimersPropertyRowProps {
  issueId: string;
  inline?: boolean;
  timersOverride?: IssueTimer[];
  onCancelOverride?: (timerId: string) => void | Promise<unknown>;
  onRunNowOverride?: (timerId: string) => void | Promise<unknown>;
  onRescheduleOverride?: (timerId: string, fireAt: string) => void | Promise<unknown>;
}

/**
 * Task Properties row showing active scheduled timers on a task.
 */
export function IssueTimersPropertyRow({
  issueId,
  timersOverride,
  onCancelOverride,
  onRunNowOverride,
  onRescheduleOverride,
}: IssueTimersPropertyRowProps) {
  const query = useIssueTimers(issueId, { includeCompleted: false, enabled: timersOverride === undefined });
  const { cancelMutation, runNowMutation, rescheduleMutation, actionErrors } = useIssueTimerMutations(issueId);

  const timers = timersOverride ?? query.data ?? [];
  const scheduled = useMemo(
    () => timers.filter((t) => t.status === "scheduled"),
    [timers],
  );

  if (scheduled.length === 0) return null;

  const busy = cancelMutation.isPending || runNowMutation.isPending || rescheduleMutation.isPending;

  return (
    <PropertyRow label="Scheduled">
      <div className="flex w-full flex-col gap-1.5">
        {scheduled.map((timer) => (
          <TimerItemRow
            key={timer.id}
            timer={timer}
            busy={busy}
            error={actionErrors[timer.id] ?? null}
            onCancel={(id) => (onCancelOverride ? onCancelOverride(id) : cancelMutation.mutateAsync(id))}
            onRunNow={(id) => (onRunNowOverride ? onRunNowOverride(id) : runNowMutation.mutateAsync(id))}
            onReschedule={(id, fireAt) =>
              onRescheduleOverride
                ? onRescheduleOverride(id, fireAt)
                : rescheduleMutation.mutateAsync({ timerId: id, fireAt })
            }
          />
        ))}
      </div>
    </PropertyRow>
  );
}

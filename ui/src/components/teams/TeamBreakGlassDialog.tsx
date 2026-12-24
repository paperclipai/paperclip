import { useState } from "react";
import { ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { TeamBreakGlassContext } from "./types";

export interface TeamBreakGlassDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  context: TeamBreakGlassContext;
  onConfirm: (reason: string) => void;
  isSubmitting?: boolean;
}

export function TeamBreakGlassDialog({
  open,
  onOpenChange,
  context,
  onConfirm,
  isSubmitting = false,
}: TeamBreakGlassDialogProps) {
  const [reason, setReason] = useState(context.reason ?? "");
  const trimmedReason = reason.trim();
  const canConfirm = trimmedReason.length >= 8 && !isSubmitting;

  const notified =
    context.teamLeadsNotified.length > 0
      ? context.teamLeadsNotified.join(", ")
      : `${context.ownerTeamName} leads`;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canConfirm) return;
    onConfirm(trimmedReason);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Open {context.resourceName}?</DialogTitle>
          <DialogDescription>
            You&apos;re not in {context.ownerTeamName}. Opening this logs an audit entry and
            notifies {notified}.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="break-glass-reason">Reason</Label>
            <Textarea
              id="break-glass-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why do you need access?"
              rows={2}
              autoFocus
              required
            />
          </div>

          <div className="flex items-center justify-between pt-2">
            <Button
              type="button"
              variant="ghost"
              className="-ml-3"
              onClick={() => onOpenChange(false)}
              disabled={isSubmitting}
            >
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={!canConfirm}>
              {isSubmitting ? "Opening…" : "Open with audit log"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface TeamBreakGlassBannerProps {
  context: TeamBreakGlassContext;
  onExit?: () => void;
  className?: string;
}

export function TeamBreakGlassBanner({
  context,
  onExit,
  className,
}: TeamBreakGlassBannerProps) {
  const notified =
    context.teamLeadsNotified.length > 0 ? context.teamLeadsNotified.join(", ") : null;

  return (
    <div
      role="status"
      className={cn(
        "flex items-center justify-between gap-3 rounded-md border border-destructive/30 bg-danger-surface px-3 py-2 text-xs",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <ShieldAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
        <span className="truncate text-foreground">
          Admin override · {context.ownerTeamName}
          {notified ? ` · Notified ${notified}` : ""}
        </span>
      </div>

      {onExit && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onExit}
          className="shrink-0 bg-background"
        >
          <X className="size-3" aria-hidden="true" />
          Exit
        </Button>
      )}
    </div>
  );
}

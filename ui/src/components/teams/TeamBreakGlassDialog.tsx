import { useState } from "react";
import { Bell, Eye, FileText, ShieldAlert, X } from "lucide-react";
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

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canConfirm) return;
    onConfirm(trimmedReason);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-destructive/30 bg-danger-surface text-destructive">
              <ShieldAlert className="size-4" />
            </span>
            <DialogTitle>Open team-private resource with audit log?</DialogTitle>
          </div>
          <DialogDescription>
            You are not a member of <span className="font-medium text-foreground">{context.ownerTeamName}</span>.
            Company admin break-glass access lets you inspect{" "}
            <span className="font-medium text-foreground">{context.resourceName}</span>{" "}
            ({context.resourceKind}) for urgent operational or compliance review.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* What will happen */}
          <div className="space-y-2 rounded-md border border-destructive/25 bg-danger-surface p-3.5 text-xs">
            <div className="flex items-start gap-2.5">
              <FileText className="mt-0.5 size-3.5 shrink-0 text-destructive" />
              <p className="text-foreground">
                An immutable <span className="font-medium">break-glass audit entry</span> will be recorded with your account, timestamp, resource, and reason below.
              </p>
            </div>
            <div className="flex items-start gap-2.5">
              <Bell className="mt-0.5 size-3.5 shrink-0 text-destructive" />
              <p className="text-foreground">
                Team leads will be notified immediately:{" "}
                <span className="font-medium">
                  {context.teamLeadsNotified.length > 0
                    ? context.teamLeadsNotified.join(", ")
                    : `${context.ownerTeamName} leads`}
                </span>
                .
              </p>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="break-glass-reason">Reason for break-glass access</Label>
            <Textarea
              id="break-glass-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Investigating Sev-1 incident or responding to a legal hold request..."
              rows={3}
              required
            />
            <p className="text-xs text-muted-foreground">
              Enter at least 8 characters. This note is visible in the company audit log and to notified team leads.
            </p>
          </div>

          {/* Shared form footer: subdued Cancel on left, primary destructive action on right */}
          <div className="flex items-center justify-between border-t border-border pt-4">
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={isSubmitting}
            >
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={!canConfirm}>
              <Eye className="size-4" />
              {isSubmitting ? "Opening..." : "Open with audit log"}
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
  return (
    <div
      role="status"
      className={cn(
        "flex flex-col gap-2.5 rounded-lg border border-destructive/30 bg-danger-surface px-4 py-3 text-xs sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div className="space-y-0.5">
          <p className="font-medium text-foreground">
            Audited break-glass view active for {context.ownerTeamName}
          </p>
          <p className="text-muted-foreground">
            {context.actorName ? `Opened by ${context.actorName}` : "Opened via company admin override"}
            {context.activeSince ? ` · ${context.activeSince}` : ""}
            {context.teamLeadsNotified.length > 0
              ? ` · Notified: ${context.teamLeadsNotified.join(", ")}`
              : ""}
            {context.reason ? ` · Reason: “${context.reason}”` : ""}
          </p>
        </div>
      </div>

      {onExit && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onExit}
          className="shrink-0 bg-background"
        >
          <X className="size-3" />
          Exit break-glass
        </Button>
      )}
    </div>
  );
}

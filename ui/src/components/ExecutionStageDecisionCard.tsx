import { useEffect, useId, useRef, useState, type Ref } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import type { Issue } from "@paperclipai/shared";
import {
  buildExecutionStageDecisionUpdate,
  getPendingExecutionStageForUser,
} from "../lib/issue-execution-policy";
import { cn } from "../lib/utils";
import { DecisionCardFooter } from "./DecisionCardFooter";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

export interface ExecutionStageDecisionCardProps {
  issue: Pick<Issue, "id" | "status" | "executionState">;
  currentUserId: string | null | undefined;
  onSubmit: (data: Record<string, unknown>) => Promise<boolean> | boolean;
  noteRef?: Ref<HTMLTextAreaElement>;
  variant?: "card" | "compact";
  className?: string;
}

/**
 * Decision card for a human reviewer or approver on a pending execution-policy
 * stage. Submits the stage status change, required decision comment, and
 * `expectedExecutionStageId` fence in one atomic PATCH request.
 */
export function ExecutionStageDecisionCard({
  issue,
  currentUserId,
  onSubmit,
  noteRef,
  variant = "card",
  className,
}: ExecutionStageDecisionCardProps) {
  const pendingStage = getPendingExecutionStageForUser(issue, currentUserId);
  const stageKey = pendingStage
    ? `${issue.id}:${pendingStage.stageId}:${pendingStage.stageAttemptId ?? ""}:${currentUserId ?? ""}`
    : null;
  const noteId = useId();
  const [note, setNote] = useState("");
  const [submittingAction, setSubmittingAction] = useState<"approve" | "request_changes" | null>(null);
  const [submittedStageKey, setSubmittedStageKey] = useState<string | null>(null);
  const inFlightStageKeyRef = useRef<string | null>(null);
  const activeStageKeyRef = useRef<string | null>(stageKey);
  activeStageKeyRef.current = stageKey;

  useEffect(() => {
    setNote("");
    setSubmittingAction(null);
    setSubmittedStageKey(null);
    inFlightStageKeyRef.current = null;
  }, [stageKey]);

  if (!pendingStage || !stageKey) return null;

  const trimmedNote = note.trim();
  const noteEmpty = trimmedNote.length === 0;
  const locked = submittedStageKey === stageKey;
  const isApproval = pendingStage.stageType === "approval";
  const compact = variant === "compact";

  const handleSubmit = async (decision: "approve" | "request_changes") => {
    if (noteEmpty || inFlightStageKeyRef.current === stageKey || submittedStageKey === stageKey) {
      return;
    }
    inFlightStageKeyRef.current = stageKey;
    setSubmittedStageKey(stageKey);
    setSubmittingAction(decision);
    try {
      const ok = await onSubmit(
        buildExecutionStageDecisionUpdate({
          stageId: pendingStage.stageId,
          stageAttemptId: pendingStage.stageAttemptId,
          decision,
          comment: trimmedNote,
        }),
      );
      if (!ok && activeStageKeyRef.current === stageKey) {
        inFlightStageKeyRef.current = null;
        setSubmittedStageKey(null);
        setSubmittingAction(null);
      }
    } catch {
      if (activeStageKeyRef.current === stageKey) {
        inFlightStageKeyRef.current = null;
        setSubmittedStageKey(null);
        setSubmittingAction(null);
      }
    }
  };

  return (
    <section
      aria-label={isApproval ? "Approval required" : "Review required"}
      data-testid="execution-stage-decision-card"
      data-stage-id={pendingStage.stageId}
      className={cn(
        "flex flex-col border border-border",
        compact
          ? "gap-2.5 rounded-md bg-muted/30 p-3"
          : "gap-3 rounded-lg bg-card p-4",
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-medium leading-tight text-foreground">
            {isApproval ? "Approval required" : "Review required"}
          </p>
          <p className="text-xs leading-snug text-muted-foreground">
            {pendingStage.canRequestChanges
              ? "Add a decision note to record your approval or request changes."
              : "Add a decision note to record your approval."}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={noteId} className="sr-only">
          Decision note
        </label>
        <Textarea
          ref={noteRef}
          id={noteId}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="Add your decision note…"
          className={cn(
            "text-base sm:text-sm",
            compact ? "min-h-14" : "min-h-16",
          )}
          data-testid="execution-stage-decision-note"
          disabled={locked}
        />
      </div>

      <DecisionCardFooter>
        {pendingStage.canRequestChanges ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={locked || noteEmpty}
            title={noteEmpty ? "Add a decision note to request changes" : undefined}
            onClick={() => void handleSubmit("request_changes")}
            data-testid="execution-stage-request-changes"
          >
            {submittingAction === "request_changes" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : null}
            Request changes
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          disabled={locked || noteEmpty}
          title={noteEmpty ? "Add a decision note to approve" : undefined}
          onClick={() => void handleSubmit("approve")}
          data-testid="execution-stage-approve"
        >
          {submittingAction === "approve" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : null}
          Approve
        </Button>
      </DecisionCardFooter>
    </section>
  );
}

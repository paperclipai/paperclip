import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ListChecks, RotateCcw } from "lucide-react";
import type { RecordRequirementDto } from "@paperclipai/shared";
import { coordinationApi } from "@/api/coordination";
import { describeError } from "@/api/errors";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { ChecklistStatusGlyph } from "./CoordinationShared";
import { RequirementInspectPopover } from "./RequirementInspectPopover";

export function RecordRequirementsSection({
  companyId,
  recordId,
  readOnly = false,
}: {
  companyId: string;
  recordId: string;
  readOnly?: boolean;
}) {
  const queryClient = useQueryClient();
  const [reviewNoteForId, setReviewNoteForId] = useState<string | null>(null);
  const [reviewNoteText, setReviewNoteText] = useState("");

  const experimentalQuery = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const recordsEnabled = experimentalQuery.data?.enableRecords === true;

  const requirementsQuery = useQuery({
    queryKey: queryKeys.coordination.recordRequirements(companyId, recordId),
    queryFn: () => coordinationApi.listRecordRequirements(companyId, recordId),
    enabled: Boolean(recordsEnabled && companyId && recordId),
  });

  const refreshAll = () => {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.coordination.recordRequirements(companyId, recordId),
    });
    void queryClient.invalidateQueries({ queryKey: queryKeys.coordination.all });
    void queryClient.invalidateQueries({ queryKey: queryKeys.records.detail(companyId, recordId) });
  };

  const decideReviewMutation = useMutation({
    mutationFn: (input: {
      recordRequirementId: string;
      decision: "approved" | "changes_requested" | "waived";
      note?: string | null;
    }) =>
      coordinationApi.decideRecordReview(companyId, input.recordRequirementId, {
        decision: input.decision,
        note: input.note ?? null,
      }),
    onSuccess: () => {
      setReviewNoteForId(null);
      setReviewNoteText("");
      refreshAll();
    },
  });

  const requestReviewMutation = useMutation({
    mutationFn: (recordRequirementId: string) =>
      coordinationApi.requestRecordReview(companyId, recordId, {
        recordRequirementIds: [recordRequirementId],
      }),
    onSuccess: refreshAll,
  });

  const markNotApplicableMutation = useMutation({
    mutationFn: (item: RecordRequirementDto) =>
      coordinationApi.setRecordRequirements(companyId, recordId, {
        mode: "merge",
        items: [
          {
            requirementId: item.requirementId,
            overrideOutcome: item.overrideOutcome === "not_applicable" ? null : "not_applicable",
            resolutionReason:
              item.overrideOutcome === "not_applicable" ? null : "Marked not applicable on record",
          },
        ],
      }),
    onSuccess: refreshAll,
  });

  const items = requirementsQuery.data?.requirements ?? [];
  if (!recordsEnabled || items.length === 0) return null;

  const resolvedCount = items.filter((item) => item.outcome !== "unmet").length;

  return (
    <section
      aria-label="Plan & requirements"
      className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-muted/15 p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ListChecks className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <h3 className="text-xs font-semibold tracking-wide text-foreground uppercase">
            Plan &amp; requirements
          </h3>
        </div>
        <span className="font-mono text-xs text-muted-foreground">
          {resolvedCount}/{items.length} met
        </span>
      </div>

      <ul className="divide-y divide-border/60">
        {items.map((item) => {
          const activeTask = item.linkedTasks.find(
            (task) => task.status !== "done" && task.status !== "cancelled",
          );
          const isQuality = item.requirement.kind === "quality";
          const canSkip =
            !readOnly &&
            item.requirement.strength !== "required" &&
            item.requirement.reviewConfig?.reviewerKind !== "human";

          return (
            <li key={item.id} className="flex flex-col gap-1.5 py-2.5 first:pt-1 last:pb-0.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <ChecklistStatusGlyph
                    outcome={item.outcome}
                    reviewPhase={item.reviewPhase}
                    hasActiveTask={Boolean(activeTask)}
                    className="mt-0.5"
                  />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <RequirementInspectPopover
                        companyId={companyId}
                        requirement={item.requirement}
                        trigger={
                          <button
                            type="button"
                            className="text-left text-sm font-medium text-foreground underline-offset-4 hover:underline"
                          >
                            {item.requirement.title}
                          </button>
                        }
                      />
                      {item.progressLabel ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                          {item.progressLabel}
                        </span>
                      ) : null}
                      {item.isStaleReview ? (
                        <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive">
                          Edited since approval
                        </span>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">{item.reason}</p>

                    {item.linkedTasks.length > 0 ? (
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {item.linkedTasks.map((task) => (
                          <Link
                            key={`${task.id}-${task.role}`}
                            to={`/issues/${encodeURIComponent(task.identifier ?? task.id)}`}
                            className="inline-flex items-center gap-1.5 rounded border border-border/70 bg-background px-1.5 py-0.5 text-xs text-foreground hover:bg-accent"
                          >
                            <IssueStatusBadge status={task.status} />
                            <span className="font-mono text-muted-foreground">
                              {task.identifier ?? task.id.slice(0, 8)}
                            </span>
                            <span className="max-w-48 truncate">{task.title}</span>
                          </Link>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>

                {!readOnly ? (
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    {isQuality && item.reviewPhase === "pending_review" ? (
                      <>
                        <Button
                          type="button"
                          size="xs"
                          disabled={decideReviewMutation.isPending}
                          onClick={() =>
                            decideReviewMutation.mutate({
                              recordRequirementId: item.id,
                              decision: "approved",
                            })
                          }
                        >
                          <Check className="h-3 w-3" />
                          Approve
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={decideReviewMutation.isPending}
                          onClick={() => {
                            setReviewNoteForId(reviewNoteForId === item.id ? null : item.id);
                            setReviewNoteText("");
                          }}
                        >
                          Request changes
                        </Button>
                      </>
                    ) : null}

                    {isQuality &&
                    (item.reviewPhase === "not_requested" ||
                      item.reviewPhase === "stale" ||
                      item.reviewPhase === "changes_requested" ||
                      item.reviewPhase === null) &&
                    item.outcome === "unmet" ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={requestReviewMutation.isPending}
                        onClick={() => requestReviewMutation.mutate(item.id)}
                      >
                        <RotateCcw className="h-3 w-3" />
                        {item.isStaleReview ? "Re-request review" : "Request review"}
                      </Button>
                    ) : null}

                    {canSkip ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="text-muted-foreground"
                        disabled={markNotApplicableMutation.isPending}
                        onClick={() => markNotApplicableMutation.mutate(item)}
                      >
                        {item.overrideOutcome === "not_applicable" ? "Restore" : "Not applicable"}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {reviewNoteForId === item.id ? (
                <form
                  className="mt-1 flex items-center gap-1.5 pl-6"
                  onSubmit={(event) => {
                    event.preventDefault();
                    decideReviewMutation.mutate({
                      recordRequirementId: item.id,
                      decision: "changes_requested",
                      note: reviewNoteText.trim() || "Changes requested",
                    });
                  }}
                >
                  <Input
                    value={reviewNoteText}
                    onChange={(event) => setReviewNoteText(event.target.value)}
                    placeholder="What needs to change?"
                    aria-label="Changes requested note"
                    className="h-7 text-xs"
                  />
                  <Button type="submit" size="xs" variant="outline" disabled={decideReviewMutation.isPending}>
                    Send
                  </Button>
                </form>
              ) : null}
            </li>
          );
        })}
      </ul>

      {decideReviewMutation.error || requestReviewMutation.error || markNotApplicableMutation.error ? (
        <p role="alert" className="text-xs text-destructive">
          {
            describeError(
              decideReviewMutation.error ??
                requestReviewMutation.error ??
                markNotApplicableMutation.error,
            ).body
          }
        </p>
      ) : null}
    </section>
  );
}

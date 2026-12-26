import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Database, ListChecks, Maximize2, Pencil, RotateCcw } from "lucide-react";
import type {
  RecordRequirementDto,
  RequirementDto,
  RequirementKind,
  RequirementStrength,
} from "@paperclipai/shared";
import { coordinationApi } from "@/api/coordination";
import { describeError } from "@/api/errors";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { PageSkeleton } from "@/components/PageSkeleton";
import { QueryErrorState, QueryView, useQueryView } from "@/components/QueryView";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SelectPopover } from "@/components/ui/select";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams } from "@/lib/router";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import {
  AskPrimaryAgentInput,
  ChecklistStatusGlyph,
  CoordinationMarkdownSection,
  SkillNameChip,
  VisualRuleCard,
} from "./CoordinationShared";

export function RequirementInspectPopover({
  companyId,
  requirement,
  trigger,
  onOpenDatabase,
}: {
  companyId: string;
  requirement: RequirementDto;
  trigger: ReactNode;
  onOpenDatabase?: (databaseId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(requirement.title);
  const [strength, setStrength] = useState<RequirementStrength>(requirement.strength);
  const [editingGuidance, setEditingGuidance] = useState(false);

  const updateMutation = useMutation({
    mutationFn: (patch: { title?: string; strength?: RequirementStrength; description?: string | null }) =>
      coordinationApi.updateRequirement(companyId, requirement.id, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.coordination.all });
    },
  });

  const handleTitleBlur = () => {
    const trimmed = title.trim();
    if (trimmed && trimmed !== requirement.title) {
      updateMutation.mutate({ title: trimmed });
    } else {
      setTitle(requirement.title);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setTitle(requirement.title);
          setStrength(requirement.strength);
          setEditingGuidance(false);
        }
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        collisionPadding={16}
        className={cn(
          "flex max-h-(--sz-calc-20) w-104 max-w-(--sz-calc-4) flex-col gap-0 overflow-hidden p-0",
          ANALYTICS_WORK_CONTENT_CLASS,
        )}
      >
        <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/60 px-4 pt-3.5 pb-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="font-mono text-xs text-muted-foreground">{requirement.key}</span>
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              onBlur={handleTitleBlur}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              aria-label="Requirement title"
              className="h-8 text-base font-medium md:text-sm"
            />
          </div>
          <Button asChild variant="ghost" size="icon-xs">
            <Link
              to={`/requirements/${encodeURIComponent(requirement.id)}`}
              aria-label="Open requirement page"
              title="Open full requirement page"
              onClick={() => setOpen(false)}
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </Link>
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-3.5">
          {requirement.ownerDatabaseId || requirement.ownerDatabasePath ? (
            <div className="flex items-center justify-between gap-3 rounded-md bg-muted/40 px-2.5 py-2 text-xs">
              <span className="shrink-0 text-muted-foreground">On database</span>
              {onOpenDatabase && requirement.ownerDatabaseId ? (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenDatabase(requirement.ownerDatabaseId!);
                  }}
                  className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline"
                >
                  <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{requirement.ownerDatabaseName ?? requirement.ownerDatabasePath}</span>
                  {requirement.ownerDatabasePath ? (
                    <span className="truncate font-mono text-muted-foreground">
                      ({requirement.ownerDatabasePath})
                    </span>
                  ) : null}
                </button>
              ) : (
                <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                  <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{requirement.ownerDatabaseName ?? requirement.ownerDatabasePath}</span>
                  {requirement.ownerDatabasePath ? (
                    <span className="truncate font-mono text-muted-foreground">
                      ({requirement.ownerDatabasePath})
                    </span>
                  ) : null}
                </span>
              )}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">Policy level</span>
            <SelectPopover
              aria-label="Requirement policy level"
              value={strength}
              onValueChange={(val) => {
                const next = val as RequirementStrength;
                setStrength(next);
                updateMutation.mutate({ strength: next });
              }}
              options={[
                { value: "required", label: "Required" },
                { value: "expected", label: "Expected (skippable with reason)" },
                { value: "optional", label: "Optional" },
              ]}
              className="h-7 w-auto px-2.5 py-1 text-xs"
            />
          </div>

          <VisualRuleCard rule={requirement.structuredRule}>
            <AskPrimaryAgentInput
              companyId={companyId}
              compact
              placeholder="Ask agent to change stages, relations, or conditions…"
              ariaLabel="Ask Primary Agent to change requirement condition"
              contextLines={[
                `target_type: requirement`,
                `requirement_id: ${requirement.id} (key: ${requirement.key})`,
                ...(requirement.ownerDatabasePath
                  ? [`database: ${requirement.ownerDatabasePath} (id: ${requirement.ownerDatabaseId ?? ""})`]
                  : []),
                ...(requirement.ownerResponsibilityId
                  ? [`responsibility_id: ${requirement.ownerResponsibilityId}`]
                  : []),
                `current_rule: ${requirement.humanRuleSummary}`,
              ]}
              onSent={() => setOpen(false)}
            />
          </VisualRuleCard>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">Guidance</span>
              {!editingGuidance ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  onClick={() => setEditingGuidance(true)}
                >
                  <Pencil className="h-3 w-3" />
                  Edit Markdown
                </Button>
              ) : null}
            </div>

            <CoordinationMarkdownSection
              value={requirement.description ?? ""}
              ariaLabel="Requirement guidance Markdown"
              saveLabel="Save guidance"
              editing={editingGuidance}
              onEditingChange={setEditingGuidance}
              saving={updateMutation.isPending}
              minHeightClass="min-h-28"
              emptyLabel="No guidance written yet."
              onSave={(next) => updateMutation.mutateAsync({ description: next })}
            />
          </div>

          {updateMutation.error ? (
            <p role="alert" className="text-xs text-destructive">
              {describeError(updateMutation.error).body}
            </p>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function RecordRequirementsSection({
  companyId,
  recordId,
  recordGeneration,
  documentRevision,
  readOnly = false,
  className,
}: {
  companyId: string;
  recordId: string;
  recordGeneration?: number;
  documentRevision?: number | null;
  readOnly?: boolean;
  className?: string;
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
  const requirementsView = useQueryView(requirementsQuery);

  const versionToken = `${recordId}:${recordGeneration ?? ""}:${documentRevision ?? ""}`;
  const prevVersionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!recordsEnabled || !companyId || !recordId) return;
    if (prevVersionRef.current !== null && prevVersionRef.current !== versionToken) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.coordination.recordRequirements(companyId, recordId),
      });
    }
    prevVersionRef.current = versionToken;
  }, [recordsEnabled, companyId, recordId, versionToken, queryClient]);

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
  if (!recordsEnabled) return null;
  if (requirementsView.kind === "error" && items.length === 0) {
    return (
      <section
        aria-label="Plan & requirements"
        className={cn("flex flex-col gap-2.5 rounded-lg border border-border/70 bg-muted/15 p-3.5", className)}
      >
        <QueryErrorState
          size="inline"
          error={requirementsQuery.error}
          action="load plan requirements"
          onRetry={requirementsView.retry}
          retrying={requirementsView.isFetching}
        />
      </section>
    );
  }
  if (items.length === 0) return null;

  const resolvedCount = items.filter((item) => item.outcome !== "unmet").length;

  return (
    <section
      aria-label="Plan & requirements"
      className={cn("flex flex-col gap-2.5 rounded-lg border border-border/70 bg-muted/15 p-3.5", className)}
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

const REQUIREMENT_KIND_LABELS: Record<RequirementKind, string> = {
  existence: "Existence check",
  state: "Stage & relation readiness",
  quantity: "Quantity threshold",
  quality: "Review & sign-off",
  temporal: "Timing window",
};

function extractReferencedSkillSlugsFromMarkdown(markdown: string | null | undefined): string[] {
  if (!markdown) return [];
  const matches = new Set<string>();
  const re = /(?:^|[\s`(/])\/([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?=$|[\s`),.:;!?])/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    if (match[1]) matches.add(match[1]);
  }
  return [...matches];
}

export function RequirementDetail() {
  const { requirementId } = useParams<{ requirementId: string }>();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingGuidance, setEditingGuidance] = useState(false);

  const requirementQuery = useQuery({
    queryKey: queryKeys.coordination.requirement(
      selectedCompanyId ?? "__none__",
      requirementId ?? "__none__",
    ),
    queryFn: () => coordinationApi.getRequirement(selectedCompanyId!, requirementId!),
    enabled: Boolean(selectedCompanyId && requirementId),
  });

  const requirement = requirementQuery.data?.requirement;

  useEffect(() => {
    setBreadcrumbs([
      ...(requirement?.ownerResponsibilityId && requirement.ownerResponsibilityTitle
        ? [
            { label: "Dashboard", href: "/responsibilities" },
            {
              label: requirement.ownerResponsibilityTitle,
              href: `/responsibilities/${encodeURIComponent(requirement.ownerResponsibilityId)}`,
            },
          ]
        : [{ label: "Records", href: "/records" }]),
      { label: requirement?.title ?? "Requirement" },
    ]);
  }, [setBreadcrumbs, requirement]);

  const updateMutation = useMutation({
    mutationFn: (patch: {
      title?: string;
      strength?: RequirementStrength;
      description?: string | null;
    }) => coordinationApi.updateRequirement(selectedCompanyId!, requirementId!, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.coordination.requirement(selectedCompanyId!, requirementId!),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.coordination.all });
    },
  });

  const referencedSkills = useMemo(
    () => extractReferencedSkillSlugsFromMarkdown(requirement?.description),
    [requirement?.description],
  );

  if (!selectedCompanyId || !requirementId) return null;

  return (
    <QueryView
      query={requirementQuery}
      size="page"
      action="load this requirement"
      loading={<PageSkeleton variant="detail" />}
      notFound={
        <div className="mx-auto flex max-w-xl flex-col items-start gap-3 py-10">
          <h1 className="text-xl font-semibold text-foreground">Requirement not found</h1>
          <Button asChild variant="outline">
            <Link to="/records">Back to records</Link>
          </Button>
        </div>
      }
    >
      {({ requirement: req }) => (
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 pb-12">
          <header className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
              <span>{req.key}</span>
              <span>·</span>
              <span>{REQUIREMENT_KIND_LABELS[req.kind]}</span>
              <span>·</span>
              <span>
                {req.metRecordCount}/{req.activeRecordCount} active records met
              </span>
            </div>

            <div className="-mx-1.5">
              {editingTitle ? (
                <Input
                  value={titleDraft}
                  autoFocus
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onBlur={() => {
                    const trimmed = titleDraft.trim();
                    setEditingTitle(false);
                    if (trimmed && trimmed !== req.title) {
                      updateMutation.mutate({ title: trimmed });
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                    if (event.key === "Escape") setEditingTitle(false);
                  }}
                  aria-label="Requirement title"
                  className="h-10 px-1.5 py-0.5 text-2xl md:text-2xl font-semibold tracking-tight"
                />
              ) : (
                <h1
                  className="flex min-h-10 cursor-text items-center rounded-md border border-transparent px-1.5 py-0.5 text-2xl font-semibold tracking-tight text-foreground pointer-coarse:min-h-11"
                  onClick={() => {
                    setTitleDraft(req.title);
                    setEditingTitle(true);
                  }}
                >
                  {req.title}
                </h1>
              )}
            </div>
          </header>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="flex flex-col gap-5 lg:col-span-7">
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background px-3.5 py-2.5">
                <span className="text-xs font-medium text-muted-foreground">Policy level</span>
                <SelectPopover
                  aria-label="Requirement policy level"
                  value={req.strength}
                  onValueChange={(val) =>
                    updateMutation.mutate({ strength: val as RequirementStrength })
                  }
                  options={[
                    { value: "required", label: "Required" },
                    { value: "expected", label: "Expected (skippable with reason)" },
                    { value: "optional", label: "Optional" },
                  ]}
                  className="h-8 w-auto px-2.5 py-1 text-xs"
                />
              </div>

              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-foreground">Guidance</h2>
                  {!editingGuidance ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground"
                      onClick={() => setEditingGuidance(true)}
                    >
                      <Pencil className="h-3 w-3" />
                      Edit Markdown
                    </Button>
                  ) : null}
                </div>

                <CoordinationMarkdownSection
                  value={req.description ?? ""}
                  placeholder="Write human and agent guidance for satisfying or reviewing this requirement…"
                  ariaLabel="Requirement guidance Markdown"
                  saveLabel="Save guidance"
                  editing={editingGuidance}
                  onEditingChange={setEditingGuidance}
                  saving={updateMutation.isPending}
                  minHeightClass="min-h-56"
                  emptyLabel="No guidance written yet."
                  onSave={(next) => updateMutation.mutateAsync({ description: next })}
                />
              </section>

              {updateMutation.error ? (
                <p role="alert" className="text-xs text-destructive">
                  {describeError(updateMutation.error).body}
                </p>
              ) : null}
            </div>

            <aside className="flex flex-col gap-4 lg:col-span-5">
              <section className="flex flex-col gap-2 rounded-xl border border-border/80 bg-muted/20 p-3.5">
                <h2 className="text-xs font-medium text-foreground">Edit with agent</h2>
                <AskPrimaryAgentInput
                  companyId={selectedCompanyId}
                  placeholder="Ask agent to update this requirement, its rule, reviewer, or guidance…"
                  ariaLabel="Ask primary agent to edit this requirement"
                  contextLines={[
                    `target_type: requirement`,
                    `requirement_id: ${req.id} (key: ${req.key})`,
                    ...(req.ownerDatabasePath
                      ? [`database: ${req.ownerDatabasePath} (id: ${req.ownerDatabaseId ?? ""})`]
                      : []),
                    ...(req.ownerResponsibilityId
                      ? [`responsibility_id: ${req.ownerResponsibilityId}`]
                      : []),
                    `current_rule: ${req.humanRuleSummary}`,
                  ]}
                />
              </section>

              {req.ownerDatabasePath || req.ownerDatabaseName ? (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background px-3.5 py-2.5 text-xs">
                  <span className="shrink-0 text-muted-foreground">On database</span>
                  {req.ownerDatabasePath ? (
                    <Link
                      to={`/records/${req.ownerDatabasePath}`}
                      className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline"
                    >
                      <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">
                        {req.ownerDatabaseName ?? req.ownerDatabasePath}
                      </span>
                      <span className="truncate font-mono text-muted-foreground">
                        ({req.ownerDatabasePath})
                      </span>
                    </Link>
                  ) : (
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                      <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{req.ownerDatabaseName}</span>
                    </span>
                  )}
                </div>
              ) : null}

              <VisualRuleCard rule={req.structuredRule} title="Enforced rule" />

              {referencedSkills.length > 0 ? (
                <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-background p-3.5">
                  <h2 className="text-xs font-medium text-muted-foreground">Skills referenced</h2>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {referencedSkills.map((slug) => (
                      <SkillNameChip
                        key={slug}
                        slug={slug}
                        tooltip={`Referenced in "${req.title}" guidance`}
                      />
                    ))}
                  </div>
                </section>
              ) : null}
            </aside>
          </div>
        </div>
      )}
    </QueryView>
  );
}

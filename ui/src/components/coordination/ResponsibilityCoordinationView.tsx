import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronRight,
  Database,
  Gauge,
  Lock,
  MoreHorizontal,
  Pencil,
  Repeat,
  Users,
} from "lucide-react";
import type { RequirementDto, ResponsibilityAccessMode } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { coordinationApi } from "@/api/coordination";
import { describeError } from "@/api/errors";
import { responsibilitiesApi } from "@/api/responsibilities";
import { AgentAvatar } from "@/components/AgentAvatar";
import { PageSkeleton } from "@/components/PageSkeleton";
import { QueryView, isQueryViewSettled, useQueryView } from "@/components/QueryView";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { MetricGlance } from "@/components/responsibilities/MetricGlance";
import { EditBarDialog, RecordReading } from "@/components/responsibilities/ResponsibilityBarCard";
import { ResponsibilityHealthBadge } from "@/components/responsibilities/ResponsibilityHealthBadge";
import { IssueStatusBadge } from "@/components/StatusBadge";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useNavigate } from "@/lib/router";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import {
  DatabaseCoordinationDrawerContent,
  RecordCoordinationDrawerContent,
  RoutineCoordinationDrawerContent,
} from "./CoordinationDrawers";
import {
  AskPrimaryAgentInput,
  CoordinationMarkdownSection,
  ResizableSlideOverDrawer,
  SkillNameChip,
} from "./CoordinationShared";

type DrawerTarget =
  | { kind: "routine"; routineId: string }
  | { kind: "database"; databaseId: string }
  | { kind: "record"; recordId: string; returnDatabaseId?: string | null };

export function ResponsibilityCoordinationView({
  responsibilityId,
  companyId,
}: {
  responsibilityId: string;
  companyId: string;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { setBreadcrumbs } = useBreadcrumbs();

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingStandards, setEditingStandards] = useState(false);
  const [drawerTarget, setDrawerTarget] = useState<DrawerTarget | null>(null);
  const [reviewChangesId, setReviewChangesId] = useState<string | null>(null);
  const [reviewChangesNote, setReviewChangesNote] = useState("");
  const [accessDialogOpen, setAccessDialogOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [editBarOpen, setEditBarOpen] = useState(false);

  const overviewQuery = useQuery({
    queryKey: queryKeys.coordination.responsibilityOverview(responsibilityId),
    queryFn: () => coordinationApi.getResponsibilityOverview(responsibilityId),
    enabled: Boolean(responsibilityId && companyId),
  });
  const detailQuery = useQuery({
    queryKey: [...queryKeys.responsibilities.detail(responsibilityId), companyId],
    queryFn: () => responsibilitiesApi.get(responsibilityId),
    enabled: Boolean(responsibilityId && companyId && editBarOpen),
  });
  const overviewView = useQueryView(overviewQuery);
  usePageContentReady(!responsibilityId || !companyId || isQueryViewSettled(overviewView.kind));

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(companyId),
  });
  const agentsById = useMemo(
    () => new Map((agentsQuery.data ?? []).map((agent) => [agent.id, agent])),
    [agentsQuery.data],
  );

  const overview = overviewQuery.data;
  const respTitle = overview?.responsibility.title;
  const requirementsByDatabaseId = useMemo(() => {
    const map = new Map<string, RequirementDto[]>();
    for (const req of overview?.requirements ?? []) {
      if (!req.ownerDatabaseId) continue;
      const list = map.get(req.ownerDatabaseId);
      if (list) list.push(req);
      else map.set(req.ownerDatabaseId, [req]);
    }
    return map;
  }, [overview?.requirements]);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Dashboard", href: "/responsibilities" },
      ...(respTitle ? [{ label: respTitle }] : []),
    ]);
  }, [setBreadcrumbs, respTitle]);

  const refreshOverview = () => {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.coordination.responsibilityOverview(responsibilityId),
    });
    void queryClient.invalidateQueries({ queryKey: queryKeys.responsibilities.all });
  };

  const updateResponsibilityMutation = useMutation({
    mutationFn: (patch: { title?: string; status?: "active" | "let_go" }) =>
      responsibilitiesApi.update(responsibilityId, patch),
    onSuccess: refreshOverview,
  });

  const saveStandardsMutation = useMutation({
    mutationFn: (markdown: string) =>
      coordinationApi.putResponsibilityStandards(responsibilityId, { markdown }),
    onSuccess: refreshOverview,
  });

  const decideReviewMutation = useMutation({
    mutationFn: (input: {
      recordRequirementId: string;
      decision: "approved" | "changes_requested";
      note?: string | null;
    }) =>
      coordinationApi.decideRecordReview(companyId, input.recordRequirementId, {
        decision: input.decision,
        note: input.note ?? null,
      }),
    onSuccess: () => {
      setReviewChangesId(null);
      setReviewChangesNote("");
      refreshOverview();
    },
  });

  const updateAccessModeMutation = useMutation({
    mutationFn: (accessMode: ResponsibilityAccessMode) =>
      coordinationApi.putResponsibilityPermissions(responsibilityId, {
        accessMode,
      }),
    onSuccess: () => {
      setAccessDialogOpen(false);
      refreshOverview();
    },
  });

  const deleteResponsibilityMutation = useMutation({
    mutationFn: () => responsibilitiesApi.remove(responsibilityId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.responsibilities.all });
      navigate("/responsibilities");
    },
  });

  return (
    <QueryView
      query={overviewQuery}
      size="page"
      action="load this responsibility"
      loading={<PageSkeleton variant="detail" />}
      notFound={
        <div className="mx-auto flex max-w-xl flex-col items-start gap-3 py-10">
          <h1 className="text-xl font-semibold text-foreground">
            This responsibility is not available
          </h1>
          <p className="text-sm text-muted-foreground">
            It may have been deleted, or you do not have access to it.
          </p>
          <Button asChild variant="outline">
            <Link to="/responsibilities">Back to the dashboard</Link>
          </Button>
        </div>
      }
    >
      {(data) => {
        if (data.responsibility.companyId !== companyId) {
          return (
            <div className="mx-auto flex max-w-xl flex-col items-start gap-3 py-10">
              <h1 className="text-xl font-semibold text-foreground">
                This responsibility belongs to another organization
              </h1>
              <Button asChild variant="outline">
                <Link to="/responsibilities">Back to the dashboard</Link>
              </Button>
            </div>
          );
        }

        const { responsibility, routines, databases, requirements, skills, pendingReviews, tasks } =
          data;
        const canEdit = responsibility.effectivePermissions.edit;
        const canManage = responsibility.effectivePermissions.manage;

        const selectedRoutine =
          drawerTarget?.kind === "routine"
            ? routines.find((r) => r.id === drawerTarget.routineId) ?? null
            : null;
        const selectedDatabase =
          drawerTarget?.kind === "database"
            ? databases.find((d) => d.id === drawerTarget.databaseId) ?? null
            : null;
        const returnDatabase =
          drawerTarget?.kind === "record" && drawerTarget.returnDatabaseId
            ? databases.find((d) => d.id === drawerTarget.returnDatabaseId) ?? null
            : null;

        return (
          <>
            <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 pb-12">
              {/* Header: Area breadcrumb, Title (no top-right pencil), single-line Status toggle, Kebab menu */}
              <header className="flex flex-col gap-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    {responsibility.areaTitle ? (
                      <span className="text-xs font-medium text-muted-foreground">
                        {responsibility.areaTitle}
                      </span>
                    ) : null}

                    <div className="-mx-1.5">
                      {editingTitle && canEdit ? (
                        <Input
                          value={titleDraft}
                          autoFocus
                          onChange={(event) => setTitleDraft(event.target.value)}
                          onBlur={() => {
                            const trimmed = titleDraft.trim();
                            setEditingTitle(false);
                            if (trimmed && trimmed !== responsibility.title) {
                              updateResponsibilityMutation.mutate({ title: trimmed });
                            }
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") event.currentTarget.blur();
                            if (event.key === "Escape") setEditingTitle(false);
                          }}
                          aria-label="Responsibility title"
                          className="h-10 px-1.5 py-0.5 text-2xl md:text-2xl font-semibold tracking-tight"
                        />
                      ) : (
                        <h1
                          className="flex min-h-10 cursor-text items-center rounded-md border border-transparent px-1.5 py-0.5 text-2xl font-semibold tracking-tight text-foreground pointer-coarse:min-h-11"
                          onClick={() => {
                            if (!canEdit) return;
                            setTitleDraft(responsibility.title);
                            setEditingTitle(true);
                          }}
                        >
                          {responsibility.title}
                        </h1>
                      )}
                    </div>
                  </div>

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Responsibility options"
                      >
                        <MoreHorizontal className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {canEdit ? (
                        <DropdownMenuItem onClick={() => setEditBarOpen(true)}>
                          <Gauge className="h-3.5 w-3.5" />
                          <span>{responsibility.evaluation ? "Edit the bar…" : "Set the bar…"}</span>
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuItem onClick={() => setAccessDialogOpen(true)}>
                        {responsibility.accessMode === "restricted" ? (
                          <Lock className="h-3.5 w-3.5" />
                        ) : (
                          <Users className="h-3.5 w-3.5" />
                        )}
                        <span>Access &amp; permissions…</span>
                      </DropdownMenuItem>
                      {canManage ? (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            className="text-destructive focus:text-destructive"
                            onClick={() => setConfirmDeleteOpen(true)}
                          >
                            Delete responsibility…
                          </DropdownMenuItem>
                        </>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>

                {/* Single-line Status toggle */}
                <div className="flex items-center gap-3 text-xs">
                  <span className="text-muted-foreground">Status</span>
                  <div className="inline-flex items-center gap-2">
                    <ToggleSwitch
                      aria-label="Toggle responsibility active state"
                      checked={responsibility.active}
                      disabled={!canEdit || updateResponsibilityMutation.isPending}
                      onCheckedChange={(checked: boolean) =>
                        updateResponsibilityMutation.mutate({
                          status: checked ? "active" : "let_go",
                        })
                      }
                    />
                    <span className="font-medium text-foreground">
                      {responsibility.active ? "Active" : "Paused"}
                    </span>
                  </div>
                  {responsibility.accessMode === "restricted" ? (
                    <span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-muted-foreground">
                      <Lock className="h-3 w-3" aria-hidden="true" />
                      Restricted
                    </span>
                  ) : null}
                </div>

                <AskPrimaryAgentInput
                  companyId={companyId}
                  placeholder={`Ask agent to add routines, link databases, or adjust rules for ${responsibility.title}…`}
                  ariaLabel="Ask primary agent to update this responsibility"
                  contextLines={[
                    `target_type: responsibility`,
                    `responsibility_id: ${responsibility.id} (title: ${responsibility.title})`,
                  ]}
                />
              </header>

              {/* Needs your review queue */}
              {pendingReviews.length > 0 ? (
                <section
                  aria-label="Needs your review"
                  className="flex flex-col gap-2.5 rounded-xl border border-border bg-muted/20 p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-foreground">Needs your review</h2>
                    <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                      {pendingReviews.length}
                    </span>
                  </div>

                  <ul className="divide-y divide-border/60">
                    {pendingReviews.map((review) => (
                      <li
                        key={review.recordRequirementId}
                        className="flex flex-col gap-2 py-3 first:pt-1 last:pb-0.5"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <button
                              type="button"
                              onClick={() =>
                                setDrawerTarget({
                                  kind: "record",
                                  recordId: review.recordId,
                                  returnDatabaseId: review.databaseId,
                                })
                              }
                              className="text-left text-sm font-medium text-foreground underline-offset-4 hover:underline"
                            >
                              {review.recordTitle} · {review.requirementTitle}
                            </button>
                            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              <span className="font-mono">{review.databasePath}</span>
                              {review.unblocksTaskIds.length > 0 ? (
                                <span>
                                  · Unblocks {review.unblocksTaskIds.length}{" "}
                                  {review.unblocksTaskIds.length === 1 ? "task" : "tasks"}
                                </span>
                              ) : null}
                              {review.note ? <span>· “{review.note}”</span> : null}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              disabled={decideReviewMutation.isPending}
                              onClick={() =>
                                decideReviewMutation.mutate({
                                  recordRequirementId: review.recordRequirementId,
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
                                setReviewChangesId(
                                  reviewChangesId === review.recordRequirementId
                                    ? null
                                    : review.recordRequirementId,
                                );
                                setReviewChangesNote("");
                              }}
                            >
                              Request changes
                            </Button>
                          </div>
                        </div>

                        {reviewChangesId === review.recordRequirementId ? (
                          <form
                            className="flex items-center gap-1.5"
                            onSubmit={(event) => {
                              event.preventDefault();
                              decideReviewMutation.mutate({
                                recordRequirementId: review.recordRequirementId,
                                decision: "changes_requested",
                                note: reviewChangesNote.trim() || "Changes requested",
                              });
                            }}
                          >
                            <Input
                              value={reviewChangesNote}
                              onChange={(event) => setReviewChangesNote(event.target.value)}
                              placeholder="What changes are needed?"
                              aria-label="Request changes note"
                              className="h-8 text-xs"
                            />
                            <Button
                              type="submit"
                              size="xs"
                              variant="outline"
                              disabled={decideReviewMutation.isPending}
                            >
                              Send
                            </Button>
                          </form>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {/* Standards (MarkdownEditor) */}
              <section aria-label="Standards" className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-foreground">Standards</h2>
                    {responsibility.standardsRevisionNumber > 0 ? (
                      <span className="font-mono text-xs text-muted-foreground">
                        v{responsibility.standardsRevisionNumber}
                      </span>
                    ) : null}
                  </div>
                  {canEdit && !editingStandards ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground"
                      onClick={() => setEditingStandards(true)}
                    >
                      <Pencil className="h-3 w-3" />
                      Edit
                    </Button>
                  ) : null}
                </div>

                <CoordinationMarkdownSection
                  value={responsibility.standardsMarkdown}
                  placeholder="Write shared standards, voice, quality bar, and escalation rules for every routine and task under this responsibility…"
                  ariaLabel="Responsibility standards Markdown"
                  saveLabel="Save standards"
                  editing={editingStandards}
                  onEditingChange={setEditingStandards}
                  saving={saveStandardsMutation.isPending}
                  emptyLabel="No shared standards written yet."
                  onSave={(next) => saveStandardsMutation.mutateAsync(next)}
                />
              </section>

              {/* Routines */}
              <section aria-label="Routines" className="flex flex-col gap-2">
                <h2 className="text-sm font-semibold text-foreground">Routines</h2>
                {routines.length > 0 ? (
                  <ul className="divide-y divide-border/60 rounded-xl border border-border/80 bg-background">
                    {routines.map((routine) => {
                      const agent = routine.assigneeAgentId
                        ? agentsById.get(routine.assigneeAgentId)
                        : null;
                      return (
                        <li key={routine.id}>
                          <button
                            type="button"
                            onClick={() =>
                              setDrawerTarget({ kind: "routine", routineId: routine.id })
                            }
                            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/30"
                          >
                            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <div className="flex items-center gap-2">
                                <Repeat
                                  className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                                <span className="truncate text-sm font-medium text-foreground">
                                  {routine.title}
                                </span>
                                {!routine.active ? (
                                  <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                                    Paused
                                  </span>
                                ) : null}
                              </div>
                              <span className="truncate pl-5.5 text-xs text-muted-foreground">
                                {routine.triggerSummary} · {routine.nextOrLastRunSummary}
                              </span>
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              {agent ? (
                                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                  <AgentAvatar agent={agent} size={16} />
                                  <span>{agent.name}</span>
                                </span>
                              ) : null}
                              <ChevronRight
                                className="h-4 w-4 text-muted-foreground"
                                aria-hidden="true"
                              />
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/70 px-4 py-3 text-xs text-muted-foreground">
                    No routines filed under this responsibility yet.
                  </p>
                )}
              </section>

              {/* Databases */}
              <section aria-label="Databases" className="flex flex-col gap-2">
                <h2 className="text-sm font-semibold text-foreground">Databases</h2>
                {databases.length > 0 ? (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {databases.map((db) => {
                      const dbReqCount = requirementsByDatabaseId.get(db.id)?.length ?? 0;
                      return (
                        <button
                          key={db.id}
                          type="button"
                          onClick={() => setDrawerTarget({ kind: "database", databaseId: db.id })}
                          className="flex flex-col gap-1.5 rounded-xl border border-border/80 bg-background p-3.5 text-left transition-colors hover:bg-muted/30"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
                              <Database
                                className="h-4 w-4 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                              <span className="truncate">{db.name}</span>
                            </span>
                            <ChevronRight
                              className="h-4 w-4 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <span className="font-mono">{db.path}</span>
                            <span>· {db.recordCount} records</span>
                            {dbReqCount > 0 ? (
                              <span>
                                · {dbReqCount}{" "}
                                {dbReqCount === 1 ? "requirement" : "requirements"}
                              </span>
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/70 px-4 py-3 text-xs text-muted-foreground">
                    No Record Databases linked yet.
                  </p>
                )}
              </section>

              {/* Skills (aggregated from routines & standards — short chips with tooltips, no add button) */}
              {skills.length > 0 ? (
                <section aria-label="Skills" className="flex flex-col gap-2">
                  <h2 className="text-sm font-semibold text-foreground">Skills</h2>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {skills.map((skill) => {
                      const usedIn =
                        skill.usedInRoutineTitles.length > 0
                          ? `Used in: ${skill.usedInRoutineTitles.join(", ")}`
                          : skill.inStandards
                            ? "Referenced in Standards"
                            : null;
                      const tooltip = [skill.description, usedIn].filter(Boolean).join(" — ");
                      return (
                        <SkillNameChip
                          key={skill.slug}
                          slug={skill.slug}
                          tooltip={tooltip || skill.name}
                        />
                      );
                    })}
                  </div>
                </section>
              ) : null}

              {/* Optional Evaluation (only rendered when configured!) */}
              {responsibility.evaluation ? (
                <section
                  aria-label="Evaluation"
                  className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-background p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Gauge className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                      <h2 className="text-sm font-semibold text-foreground">Evaluation</h2>
                    </div>
                    <div className="flex items-center gap-2">
                      {canEdit ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="text-muted-foreground"
                          onClick={() => setEditBarOpen(true)}
                        >
                          <Pencil className="h-3 w-3" />
                          Edit bar
                        </Button>
                      ) : null}
                      <ResponsibilityHealthBadge health={responsibility.evaluation.health} />
                    </div>
                  </div>
                  {responsibility.evaluation.metricSummary ? (
                    <MetricGlance
                      metric={responsibility.evaluation.metricSummary}
                      health={responsibility.evaluation.health}
                      now={new Date()}
                    />
                  ) : (
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {responsibility.evaluation.name}
                      </span>
                      <div className="flex items-baseline gap-2 font-mono text-sm">
                        <span className="font-semibold text-foreground">
                          {responsibility.evaluation.valueLabel}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          Target: {responsibility.evaluation.targetLabel}
                        </span>
                      </div>
                    </div>
                  )}
                  {canEdit && responsibility.evaluation.metricSummary ? (
                    <div className="border-t border-border/60 pt-2.5">
                      <RecordReading
                        responsibility={{
                          id: responsibility.id,
                          metricKind: responsibility.evaluation.metricSummary.kind,
                          metricUnit: responsibility.evaluation.metricSummary.unit,
                          metricCurrent: responsibility.evaluation.metricSummary.current,
                        }}
                      />
                    </div>
                  ) : null}
                </section>
              ) : null}

              {/* Work (active & waiting tasks) */}
              <section aria-label="Work" className="flex flex-col gap-2">
                <h2 className="text-sm font-semibold text-foreground">Work</h2>
                {tasks.length > 0 ? (
                  <ul className="divide-y divide-border/60 rounded-xl border border-border/80 bg-background">
                    {tasks.map((task) => {
                      const agent = task.assigneeAgentId
                        ? agentsById.get(task.assigneeAgentId)
                        : null;
                      return (
                        <li
                          key={task.id}
                          className="flex flex-col gap-1 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <Link
                              to={`/issues/${encodeURIComponent(task.identifier ?? task.id)}`}
                              className="inline-flex min-w-0 items-center gap-2 text-sm font-medium text-foreground hover:underline"
                            >
                              <IssueStatusBadge status={task.status} />
                              <span className="font-mono text-xs text-muted-foreground">
                                {task.identifier ?? task.id.slice(0, 8)}
                              </span>
                              <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{task.title}</span>
                            </Link>
                            {task.waitingReasons.length > 0 ? (
                              <span className="pl-6 text-xs text-muted-foreground">
                                Waiting on: {task.waitingReasons.join(" · ")}
                              </span>
                            ) : null}
                          </div>
                          {agent ? (
                            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                              <AgentAvatar agent={agent} size={16} />
                              <span>{agent.name}</span>
                            </span>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="rounded-lg border border-dashed border-border/70 px-4 py-3 text-xs text-muted-foreground">
                    No active or waiting tasks right now.
                  </p>
                )}
              </section>

              {updateResponsibilityMutation.error ||
              saveStandardsMutation.error ||
              decideReviewMutation.error ? (
                <p role="alert" className="text-xs text-destructive">
                  {
                    describeError(
                      updateResponsibilityMutation.error ??
                        saveStandardsMutation.error ??
                        decideReviewMutation.error,
                    ).body
                  }
                </p>
              ) : null}
            </div>

            {/* Persistent-width ResizableSlideOverDrawer shared across Routine, Database, and Record inspections */}
            <ResizableSlideOverDrawer
              open={Boolean(drawerTarget)}
              onOpenChange={(open) => {
                if (!open) setDrawerTarget(null);
              }}
              title={
                selectedRoutine?.title ??
                selectedDatabase?.name ??
                "Record details"
              }
              headerLabel={
                selectedRoutine
                  ? "Routine"
                  : selectedDatabase
                    ? `Database · ${selectedDatabase.path}`
                    : "Record"
              }
              onBack={
                drawerTarget?.kind === "record" && returnDatabase
                  ? () =>
                      setDrawerTarget({
                        kind: "database",
                        databaseId: returnDatabase.id,
                      })
                  : undefined
              }
              backLabel={returnDatabase ? returnDatabase.name : undefined}
              fullPageHref={
                selectedRoutine
                  ? `/routines/${encodeURIComponent(selectedRoutine.id)}`
                  : selectedDatabase
                    ? `/records/${selectedDatabase.path}`
                    : drawerTarget?.kind === "record"
                      ? `/records/item/${encodeURIComponent(drawerTarget.recordId)}`
                      : undefined
              }
              expandLabel={
                selectedRoutine
                  ? "Open full routine page"
                  : selectedDatabase
                    ? "Open full database page"
                    : "Open full record page"
              }
            >
              {selectedRoutine ? (
                <RoutineCoordinationDrawerContent
                  companyId={companyId}
                  responsibilityId={responsibility.id}
                  routine={selectedRoutine}
                />
              ) : selectedDatabase ? (
                <DatabaseCoordinationDrawerContent
                  companyId={companyId}
                  responsibilityId={responsibility.id}
                  databaseSummary={selectedDatabase}
                  standingRequirements={requirementsByDatabaseId.get(selectedDatabase.id) ?? []}
                  onOpenRecord={(recordId) =>
                    setDrawerTarget({
                      kind: "record",
                      recordId,
                      returnDatabaseId: selectedDatabase.id,
                    })
                  }
                />
              ) : drawerTarget?.kind === "record" ? (
                <RecordCoordinationDrawerContent
                  companyId={companyId}
                  recordId={drawerTarget.recordId}
                  onClosedOrArchived={() => setDrawerTarget(null)}
                />
              ) : null}
            </ResizableSlideOverDrawer>

            {/* Access & permissions modal (from kebab menu) */}
            <Dialog
              open={accessDialogOpen}
              onOpenChange={(open) => {
                setAccessDialogOpen(open);
                if (!open) updateAccessModeMutation.reset();
              }}
            >
              <DialogContent className="sm:max-w-md">
                <DialogHeader>
                  <DialogTitle>Access &amp; permissions</DialogTitle>
                  <DialogDescription>
                    Control whether everyone in the company can collaborate on{" "}
                    <strong>{responsibility.title}</strong> or restrict edits to explicit members
                    and agents.
                  </DialogDescription>
                </DialogHeader>
                {updateAccessModeMutation.error ? (
                  <p
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    {updateAccessModeMutation.error instanceof Error
                      ? updateAccessModeMutation.error.message
                      : "Failed to update access settings. Please try again."}
                  </p>
                ) : null}
                <div className="flex flex-col gap-2 py-2">
                  {(["company_open", "restricted"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      disabled={!canManage || updateAccessModeMutation.isPending}
                      onClick={() => updateAccessModeMutation.mutate(mode)}
                      className={`flex items-start justify-between gap-3 rounded-lg border p-3 text-left text-xs transition-colors ${
                        responsibility.accessMode === mode
                          ? "border-foreground bg-muted/40"
                          : "border-border hover:bg-muted/20"
                      }`}
                    >
                      <div className="flex flex-col gap-0.5">
                        <span className="font-medium text-foreground">
                          {mode === "company_open" ? "Company open" : "Restricted"}
                        </span>
                        <span className="text-muted-foreground">
                          {mode === "company_open"
                            ? "All company members and agents can read, edit standards, and coordinate work."
                            : "Only the responsibility owner and granted principals can edit."}
                        </span>
                      </div>
                      {responsibility.accessMode === mode ? (
                        <Check className="h-4 w-4 shrink-0 text-foreground" />
                      ) : null}
                    </button>
                  ))}
                </div>
                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setAccessDialogOpen(false)}
                  >
                    Close
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            {/* Edit bar dialog */}
            {canEdit && editBarOpen ? (
              <EditBarDialog
                key={detailQuery.data ? "loaded" : "fallback"}
                responsibility={
                  detailQuery.data ?? {
                    id: responsibility.id,
                    title: responsibility.title,
                    standard: null,
                    metricKind: responsibility.evaluation?.metricSummary?.kind ?? "volume",
                    metricName:
                      responsibility.evaluation?.metricSummary?.name ??
                      responsibility.evaluation?.name ??
                      null,
                    metricUnit: responsibility.evaluation?.metricSummary?.unit ?? null,
                    metricTarget: responsibility.evaluation?.metricSummary?.target ?? null,
                    metricLow: responsibility.evaluation?.metricSummary?.low ?? null,
                    metricHigh: responsibility.evaluation?.metricSummary?.high ?? null,
                    metricDirection: responsibility.evaluation?.metricSummary?.direction ?? "at_least",
                    metricCurrent: responsibility.evaluation?.metricSummary?.current ?? null,
                  }
                }
                open={editBarOpen}
                onOpenChange={setEditBarOpen}
              />
            ) : null}

            {/* Delete confirmation dialog */}
            <AlertDialog
              open={confirmDeleteOpen}
              onOpenChange={(open) => {
                setConfirmDeleteOpen(open);
                if (!open) deleteResponsibilityMutation.reset();
              }}
            >
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete {responsibility.title}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This removes the responsibility. Filed routines, databases, and tasks stay in
                    your company.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                {deleteResponsibilityMutation.error ? (
                  <p
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    {deleteResponsibilityMutation.error instanceof Error
                      ? deleteResponsibilityMutation.error.message
                      : "Failed to delete responsibility. Please try again."}
                  </p>
                ) : null}
                <AlertDialogFooter className="items-center sm:justify-between">
                  <AlertDialogCancel>Keep it</AlertDialogCancel>
                  <Button
                    variant="destructive"
                    disabled={deleteResponsibilityMutation.isPending}
                    onClick={() => deleteResponsibilityMutation.mutate()}
                  >
                    {deleteResponsibilityMutation.isPending
                      ? "Deleting…"
                      : "Delete responsibility"}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        );
      }}
    </QueryView>
  );
}

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Kanban, ListChecks, Pencil, Table2 } from "lucide-react";
import type {
  CompanyRecord,
  RequirementDto,
  ResponsibilityCoordinationDatabaseSummary,
  ResponsibilityCoordinationRoutineSummary,
} from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { projectsApi } from "@/api/projects";
import { recordsApi, useRecordDetailMutations } from "@/api/records";
import { routinesApi } from "@/api/routines";
import { AgentAvatar } from "@/components/AgentAvatar";
import { InlineEntitySelector, type InlineEntityOption } from "@/components/InlineEntitySelector";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { RecordBoardView } from "@/components/records/RecordBoardView";
import { RecordDetailContent } from "@/components/records/RecordDetailContent";
import { RecordTableView } from "@/components/records/RecordTableView";
import {
  resolveRecordDatabaseView,
  resolveVisibleColumnsForView,
} from "@/components/records/record-utils";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import {
  buildCompanyUserLabelMap,
  buildMarkdownMentionOptions,
} from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import {
  AskPrimaryAgentInput,
  CoordinationMarkdownSection,
  RuleSegmentsLine,
  SkillNameChip,
} from "./CoordinationShared";
import { RequirementInspectPopover } from "./RecordRequirementsSection";

export function RoutineCoordinationDrawerContent({
  companyId,
  responsibilityId,
  routine,
}: {
  companyId: string;
  responsibilityId: string;
  routine: ResponsibilityCoordinationRoutineSummary;
}) {
  const queryClient = useQueryClient();
  const [titleDraft, setTitleDraft] = useState(routine.title);
  const [editingInstructions, setEditingInstructions] = useState(false);

  useEffect(() => {
    setTitleDraft(routine.title);
    setEditingInstructions(false);
  }, [routine.id, routine.title]);

  const detailQuery = useQuery({
    queryKey: queryKeys.routines.detail(routine.id),
    queryFn: () => routinesApi.get(routine.id),
    enabled: Boolean(routine.id),
  });

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(companyId),
  });

  const projectsQuery = useQuery({
    queryKey: queryKeys.projects.list(companyId),
    queryFn: () => projectsApi.list(companyId),
    enabled: Boolean(companyId),
  });

  const agentOptions = useMemo<InlineEntityOption[]>(
    () =>
      (agentsQuery.data ?? [])
        .filter((agent) => agent.status !== "terminated")
        .map((agent) => ({
          id: agent.id,
          label: agent.name,
          searchText: `${agent.name} ${agent.role ?? ""} ${agent.title ?? ""}`,
        })),
    [agentsQuery.data],
  );

  const agentsById = useMemo(
    () => new Map((agentsQuery.data ?? []).map((agent) => [agent.id, agent])),
    [agentsQuery.data],
  );

  const projectOptions = useMemo<InlineEntityOption[]>(
    () =>
      (projectsQuery.data ?? [])
        .filter((project) => !project.archivedAt)
        .map((project) => ({
          id: project.id,
          label: project.name,
          searchText: project.name,
        })),
    [projectsQuery.data],
  );

  const updateRoutineMutation = useMutation({
    mutationFn: (patch: {
      title?: string;
      description?: string | null;
      status?: "active" | "paused";
      assigneeAgentId?: string | null;
      projectId?: string | null;
    }) =>
      routinesApi.update(routine.id, {
        ...patch,
        ...(detailQuery.data?.latestRevisionId
          ? { baseRevisionId: detailQuery.data.latestRevisionId }
          : {}),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.routines.detail(routine.id) });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.coordination.responsibilityOverview(responsibilityId),
      });
    },
  });

  const currentAgentId = detailQuery.data?.assigneeAgentId ?? routine.assigneeAgentId ?? "";
  const currentProjectId = detailQuery.data?.projectId ?? routine.projectId ?? "";
  const isActive = (detailQuery.data?.status ?? routine.status) === "active";
  const currentInstructions = detailQuery.data?.description ?? routine.description ?? "";

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-2.5">
        <Input
          value={titleDraft}
          onChange={(event) => setTitleDraft(event.target.value)}
          onBlur={() => {
            const trimmed = titleDraft.trim();
            if (trimmed && trimmed !== routine.title) {
              updateRoutineMutation.mutate({ title: trimmed });
            } else {
              setTitleDraft(routine.title);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          aria-label="Routine title"
          className="h-9 text-base font-semibold"
        />

        <div className="flex items-center justify-between gap-3 rounded-md border border-border/70 bg-muted/20 px-3 py-2">
          <div className="flex items-center gap-2 text-xs">
            <span className="font-medium text-foreground">{isActive ? "Active" : "Paused"}</span>
            <span className="text-muted-foreground">· {routine.nextOrLastRunSummary}</span>
          </div>
          <ToggleSwitch
            aria-label="Toggle routine active state"
            checked={isActive}
            disabled={updateRoutineMutation.isPending}
            onCheckedChange={(checked: boolean) =>
              updateRoutineMutation.mutate({ status: checked ? "active" : "paused" })
            }
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 border-y border-border/60 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-muted-foreground">Default agent</span>
          <InlineEntitySelector
            value={currentAgentId}
            options={agentOptions}
            placeholder="Select agent"
            noneLabel="No agent"
            searchPlaceholder="Search agents…"
            emptyMessage="No agents found"
            disablePortal
            onChange={(nextId) =>
              updateRoutineMutation.mutate({ assigneeAgentId: nextId || null })
            }
            renderTriggerValue={(option) => {
              const agent = option ? agentsById.get(option.id) : null;
              return agent ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <AgentAvatar agent={agent} size={16} />
                  <span>{agent.name}</span>
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {option?.label ?? "Select agent"}
                </span>
              );
            }}
            className="h-8 rounded-md border border-border bg-background px-2.5 text-xs"
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-muted-foreground">Project</span>
          <InlineEntitySelector
            value={currentProjectId}
            options={projectOptions}
            placeholder="No project"
            noneLabel="No project"
            noneAtTop
            searchPlaceholder="Search projects…"
            emptyMessage="No projects found"
            disablePortal
            onChange={(nextId) => updateRoutineMutation.mutate({ projectId: nextId || null })}
            className="h-8 rounded-md border border-border bg-background px-2.5 text-xs"
          />
        </div>
      </div>

      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">When this runs</h3>
        <div className="flex flex-col gap-2.5 rounded-lg border border-border/80 bg-muted/25 p-3">
          <RuleSegmentsLine segments={routine.whenThisRunsSegments} />
          {routine.eventTriggers.length > 0 ? (
            <ul className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
              {routine.eventTriggers.map((ev) => (
                <li key={ev.id} className="flex flex-wrap items-center">
                  <RuleSegmentsLine segments={ev.whenThisRunsSegments} />
                </li>
              ))}
            </ul>
          ) : null}
          <AskPrimaryAgentInput
            companyId={companyId}
            compact
            placeholder="Ask agent to change schedule or record/review triggers…"
            ariaLabel="Ask agent to change when this routine runs"
            contextLines={[
              `target_type: routine`,
              `routine_id: ${routine.id} (title: ${routine.title})`,
              `responsibility_id: ${responsibilityId}`,
              `current_trigger: ${routine.triggerSummary}`,
            ]}
          />
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">Instructions</h3>
          {!editingInstructions ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              onClick={() => setEditingInstructions(true)}
            >
              <Pencil className="h-3 w-3" />
              Edit Markdown
            </Button>
          ) : null}
        </div>
        <CoordinationMarkdownSection
          value={currentInstructions}
          ariaLabel="Routine instructions Markdown"
          saveLabel="Save instructions"
          editing={editingInstructions}
          onEditingChange={setEditingInstructions}
          saving={updateRoutineMutation.isPending}
          minHeightClass="min-h-36"
          emptyLabel="No instructions written yet."
          onSave={(next) => updateRoutineMutation.mutateAsync({ description: next })}
        />
      </section>

      {routine.skillSlugs.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">Skills used</h3>
          <div className="flex flex-wrap items-center gap-1.5">
            {routine.skillSlugs.map((slug) => (
              <SkillNameChip
                key={slug}
                slug={slug}
                tooltip={`Referenced in "${routine.title}"`}
              />
            ))}
          </div>
        </section>
      ) : null}

      {routine.recentTasks.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">Recent tasks</h3>
          <ul className="divide-y divide-border/60 rounded-lg border border-border/70">
            {routine.recentTasks.map((task) => (
              <li key={task.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                <Link
                  to={`/issues/${encodeURIComponent(task.identifier ?? task.id)}`}
                  className="flex min-w-0 items-center gap-2 font-medium text-foreground hover:underline"
                >
                  <IssueStatusBadge status={task.status} />
                  <span className="font-mono text-muted-foreground">
                    {task.identifier ?? task.id.slice(0, 8)}
                  </span>
                  <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{task.title}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {updateRoutineMutation.error ? (
        <p role="alert" className="text-xs text-destructive">
          {describeError(updateRoutineMutation.error).body}
        </p>
      ) : null}
    </div>
  );
}

export function DatabaseCoordinationDrawerContent({
  companyId,
  responsibilityId,
  databaseSummary,
  standingRequirements,
  onOpenRecord,
}: {
  companyId: string;
  responsibilityId: string;
  databaseSummary: ResponsibilityCoordinationDatabaseSummary;
  standingRequirements: RequirementDto[];
  onOpenRecord: (recordId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [activeViewId, setActiveViewId] = useState<string>("__default__");
  const [mutationError, setMutationError] = useState<string | null>(null);

  useEffect(() => {
    setActiveViewId("__default__");
    setMutationError(null);
  }, [databaseSummary.id]);

  const dbDetailQuery = useQuery({
    queryKey: queryKeys.records.database(companyId, databaseSummary.path),
    queryFn: () => recordsApi.getDatabase(companyId, databaseSummary.path),
    enabled: Boolean(companyId && databaseSummary.path),
  });
  const dbQueryView = useQueryView(dbDetailQuery);

  const resolvedView = useMemo(() => {
    if (!dbDetailQuery.data) return null;
    return resolveRecordDatabaseView({
      urlViewParam: activeViewId === "__default__" ? null : activeViewId,
      storedViewToken: null,
      savedViews: dbDetailQuery.data.views,
    });
  }, [dbDetailQuery.data, activeViewId]);

  const activeSavedView = resolvedView?.kind === "saved" ? resolvedView.view : null;
  const activeLayout = resolvedView
    ? resolvedView.kind === "saved"
      ? resolvedView.view.layout
      : resolvedView.layout
    : "table";

  const boardGroupColumn = useMemo(() => {
    const cols = dbDetailQuery.data?.columns ?? [];
    const activeCols = cols.filter((c) => c.archivedAt == null);
    if (activeLayout !== "board") return null;
    if (activeSavedView?.groupByColumnId) {
      const explicit = activeCols.find((c) => c.id === activeSavedView.groupByColumnId);
      if (explicit) return explicit;
    }
    return (
      activeCols.find((c) => c.kind === "status") ??
      activeCols.find((c) => c.kind === "select") ??
      null
    );
  }, [dbDetailQuery.data, activeLayout, activeSavedView]);

  const recordsQuery = useQuery({
    queryKey: [
      ...queryKeys.records.database(companyId, databaseSummary.path),
      "coordination-drawer-rows",
      activeSavedView?.id ?? "__default__",
    ],
    queryFn: () =>
      recordsApi.queryRecords(companyId, databaseSummary.path, {
        filters: activeSavedView?.filters ?? [],
        sorts: activeSavedView?.sorts?.length
          ? activeSavedView.sorts
          : [{ field: "position", direction: "asc" }],
        limit: 50,
      }),
    enabled: Boolean(companyId && databaseSummary.path && dbDetailQuery.data),
  });
  const recordsQueryView = useQueryView(recordsQuery);

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(companyId),
  });
  const membersQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: () => accessApi.listUserDirectory(companyId),
    enabled: Boolean(companyId),
  });

  const agentLabels = useMemo(
    () => new Map((agentsQuery.data ?? []).map((a) => [a.id, a.name])),
    [agentsQuery.data],
  );
  const userLabels = useMemo(
    () => buildCompanyUserLabelMap(membersQuery.data?.users),
    [membersQuery.data],
  );

  const updatePropertyMutation = useMutation({
    mutationFn: (input: { record: CompanyRecord; columnKey: string; value: unknown }) =>
      recordsApi.updateRecord(companyId, input.record.id, {
        properties: { [input.columnKey]: input.value },
        expectedGeneration: input.record.generation,
      }),
    onSuccess: () => {
      setMutationError(null);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.records.database(companyId, databaseSummary.path),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.coordination.responsibilityOverview(responsibilityId),
      });
    },
    onError: (err) => {
      setMutationError(describeError(err).body);
    },
  });

  const dbDetail = dbDetailQuery.data;
  const views = dbDetail?.views ?? databaseSummary.savedViews;
  const canUpdate = dbDetail?.effectivePermissions?.update !== false;

  const visibleColumns = useMemo(() => {
    if (!dbDetail) return [];
    const activeColumns = dbDetail.columns.filter((col) => col.archivedAt == null);
    return resolveVisibleColumnsForView({
      activeColumns,
      layout: activeLayout,
      visibleColumnIds: activeSavedView?.visibleColumnIds,
      groupByColumnId: activeLayout === "board" ? boardGroupColumn?.id : null,
    });
  }, [dbDetail, activeLayout, activeSavedView, boardGroupColumn]);

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{databaseSummary.name}</h2>
        {databaseSummary.description ? (
          <p className="mt-0.5 text-xs text-muted-foreground">{databaseSummary.description}</p>
        ) : null}
      </div>

      <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/15 p-3">
        <div className="flex items-center gap-2">
          <ListChecks className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          <h3 className="text-xs font-medium text-foreground">Requirements</h3>
        </div>

        {standingRequirements.length > 0 ? (
          <ul className="divide-y divide-border/60">
            {standingRequirements.map((req) => (
              <li key={req.id} className="flex items-center justify-between gap-2 py-2 first:pt-1">
                <RequirementInspectPopover
                  companyId={companyId}
                  requirement={req}
                  trigger={
                    <button
                      type="button"
                      className="min-w-0 truncate text-left text-xs font-medium text-foreground underline-offset-4 hover:underline"
                    >
                      {req.title}
                    </button>
                  }
                />
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground capitalize">
                  {req.strength}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">
            No standing requirements attached to this database yet.
          </p>
        )}

        <AskPrimaryAgentInput
          companyId={companyId}
          compact
          placeholder={`Ask agent to add or change requirements on ${databaseSummary.name}…`}
          ariaLabel={`Ask agent to edit requirements on ${databaseSummary.name}`}
          contextLines={[
            `target_type: database_requirements`,
            `database: ${databaseSummary.path} (id: ${databaseSummary.id})`,
            `responsibility_id: ${responsibilityId}`,
          ]}
        />
      </section>

      {views.length > 0 ? (
        <div
          role="tablist"
          aria-label="Database views"
          className="flex flex-wrap items-center gap-1 border-b border-border/70 pb-2"
        >
          {views.map((view) => {
            const isSelected =
              activeSavedView?.id === view.id ||
              (activeViewId === "__default__" && view.isDefault);
            return (
              <button
                key={view.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => setActiveViewId(view.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  isSelected
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                {view.layout === "board" ? (
                  <Kanban className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{view.name}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {mutationError ? (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {mutationError}
        </p>
      ) : null}

      {dbDetailQuery.isLoading || recordsQuery.isLoading ? (
        <div className="space-y-2.5">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : dbQueryView.kind === "error" ? (
        <QueryErrorState
          size="panel"
          error={dbDetailQuery.error}
          action="load database"
          onRetry={dbQueryView.retry}
          retrying={dbQueryView.isFetching}
        />
      ) : recordsQueryView.kind === "error" && !recordsQuery.data ? (
        <QueryErrorState
          size="panel"
          error={recordsQuery.error}
          action="load database records"
          onRetry={recordsQueryView.retry}
          retrying={recordsQueryView.isFetching}
        />
      ) : dbDetail && resolvedView ? (
        activeLayout === "board" && boardGroupColumn ? (
          <RecordBoardView
            records={recordsQuery.data?.records ?? []}
            columns={visibleColumns}
            allColumns={dbDetail.columns}
            groupByColumn={boardGroupColumn}
            viewSettings={activeSavedView?.settings}
            readOnly={!canUpdate}
            userLabels={userLabels}
            agentLabels={agentLabels}
            onOpenRecord={onOpenRecord}
            onMoveRecord={(record, nextOptionKey) =>
              updatePropertyMutation.mutate({
                record,
                columnKey: boardGroupColumn.key,
                value: nextOptionKey,
              })
            }
          />
        ) : (
          <RecordTableView
            records={recordsQuery.data?.records ?? []}
            columns={visibleColumns}
            companyId={companyId}
            primaryTitleLabel={dbDetail.singularName || "Title"}
            readOnly={!canUpdate}
            userLabels={userLabels}
            agentLabels={agentLabels}
            onOpenRecord={onOpenRecord}
            onUpdateProperty={(record, columnKey, value) =>
              updatePropertyMutation.mutate({ record, columnKey, value })
            }
          />
        )
      ) : null}
    </div>
  );
}

export function RecordCoordinationDrawerContent({
  companyId,
  recordId,
  onClosedOrArchived,
}: {
  companyId: string;
  recordId: string;
  onClosedOrArchived: () => void;
}) {
  const recordQuery = useQuery({
    queryKey: queryKeys.records.detail(companyId, recordId),
    queryFn: () => recordsApi.getRecord(companyId, recordId),
    enabled: Boolean(companyId && recordId),
  });
  const recordView = useQueryView(recordQuery);

  const dbPath = recordQuery.data?.databasePath ?? "";
  const dbQuery = useQuery({
    queryKey: queryKeys.records.database(companyId, dbPath),
    queryFn: () => recordsApi.getDatabase(companyId, dbPath),
    enabled: Boolean(companyId && dbPath),
  });

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(companyId),
  });
  const membersQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: () => accessApi.listUserDirectory(companyId),
    enabled: Boolean(companyId),
  });

  const agentLabels = useMemo(
    () => new Map((agentsQuery.data ?? []).map((a) => [a.id, a.name])),
    [agentsQuery.data],
  );
  const userLabels = useMemo(
    () => buildCompanyUserLabelMap(membersQuery.data?.users),
    [membersQuery.data],
  );
  const mentions = useMemo(
    () => buildMarkdownMentionOptions({ agents: agentsQuery.data, members: membersQuery.data?.users }),
    [agentsQuery.data, membersQuery.data],
  );

  const mutations = useRecordDetailMutations({
    companyId,
    record: recordQuery.data,
    onArchivedChange: (archived) => {
      if (archived) onClosedOrArchived();
    },
  });

  if (recordQuery.isLoading || dbQuery.isLoading) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  if (recordView.kind === "error") {
    return (
      <QueryErrorState
        size="panel"
        error={recordQuery.error}
        action="load record"
        onRetry={recordView.retry}
        retrying={recordView.isFetching}
      />
    );
  }

  if (!recordQuery.data || !dbQuery.data) return null;

  return (
    <RecordDetailContent
      mode="drawer"
      companyId={companyId}
      record={recordQuery.data}
      database={dbQuery.data}
      columns={dbQuery.data.columns}
      userLabels={userLabels}
      agentLabels={agentLabels}
      mentions={mentions}
      pending={mutations.pending}
      uploadingFiles={mutations.uploadingFiles}
      error={mutations.error}
      conflictError={mutations.conflictError}
      onReloadConflict={mutations.reloadConflict}
      onUpdateTitle={mutations.updateTitle}
      onUpdateRecordKey={mutations.updateRecordKey}
      onUpdateProperty={(_rec, colKey, val) => mutations.updateProperty(colKey, val)}
      onUploadPropertyFiles={(_rec, colKey, files) => mutations.uploadPropertyFiles(colKey, files)}
      onRemovePropertyAttachment={(_rec, colKey, assetId) =>
        mutations.removePropertyAttachment(colKey, assetId)
      }
      onUpdatePropertyAttachmentMetadata={(_rec, colKey, attachmentId, metadata, expectedGeneration) =>
        mutations.updatePropertyAttachmentMetadata(colKey, attachmentId, metadata, expectedGeneration)
      }
      onUploadInlineAttachment={mutations.uploadInlineAttachment}
      onRemoveInlineAttachment={mutations.removeInlineAttachment}
      onLinkRelation={mutations.linkRelation}
      onUnlinkRelation={mutations.unlinkRelation}
      onLinkTask={mutations.linkTask}
      onUnlinkTask={mutations.unlinkTask}
      onSaveDocumentBody={mutations.saveDocumentBody}
      onToggleArchive={mutations.toggleArchive}
    />
  );
}

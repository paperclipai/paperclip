import { TriggersPausedBanner } from "@/components/settings/TriggersPausedBanner";
import { useRoutineListView } from "../hooks/useRoutineListView";
import { routineFilterKeys } from "../lib/routine-list-view";
import { buildRoutineFilterOptions, selectRoutineRows } from "../lib/routine-list-data";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useNavigate, useSearchParams } from "@/lib/router";
import { Bot, Box, Folder, Plus, Repeat, Sparkles } from "lucide-react";
import {
  LOOP_TRIGGER_ORDER,
  LoopRow,
  LoopRowActions,
  LoopsColumnHeader,
  LoopsEmpty,
  LoopsGroupHeader,
  LoopsHeader,
  countRecentRuns,
  isMyLoop,
  loopTriggerKind,
  type LoopTriggerKind,
  type LoopsScope,
} from "@/components/loops/LoopsList";
import { useResolvedViewerId } from "@/hooks/useResolvedViewerId";
import { routinesApi } from "../api/routines";
import { foldersApi } from "../api/folders";
import { agentsApi } from "../api/agents";
import { accessApi } from "../api/access";
import { issuesApi } from "../api/issues";
import { heartbeatsApi } from "../api/heartbeats";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useToastActions } from "../context/ToastContext";
import { buildCompanyUserProfileMap } from "../lib/company-members";
import { cn } from "../lib/utils";
import { hasBlockingShortcutDialog, isKeyboardShortcutTextInputTarget } from "@/lib/keyboardShortcuts";
import { queryKeys } from "../lib/queryKeys";
import { retryTransientOnly } from "../lib/query-client";
import { groupBy } from "../lib/groupBy";
import { createIssueDetailLocationState } from "../lib/issueDetailBreadcrumb";
import { collectLiveIssueIds } from "../lib/liveIssueIds";
import { EmptyState } from "../components/EmptyState";
import { IssuesList } from "../components/IssuesList";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { describeError } from "../api/errors";
import { PageTabBar } from "../components/PageTabBar";
import { nextRoutineStatus } from "../components/RoutineList";
import {
  RoutineRunVariablesDialog,
  type RoutineRunDialogSubmitData,
} from "../components/RoutineRunVariablesDialog";
import { Button } from "@/components/ui/button";
import type { RoutineGroupBy } from "@/lib/routine-list-view";
import { auditSectionHref } from "./audit/audit-navigation";
import { RoutineCreateDialog } from "../components/routine-page/RoutineCreateDialog";
import { routinePath } from "../components/routine-page/routine-routes";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";
import { useStreamlinedUiEnabled } from "../hooks/useStreamlinedUiEnabled";
import type { RoutineListItem } from "@paperclipai/shared";
import type { FolderListItem } from "@paperclipai/shared";
import { Tabs } from "@/components/ui/tabs";
import {
  AllUnfiledBanner,
  DeleteFolderDialog,
  FolderChip,
  FolderFormDialog,
  FolderRail,
  MobileFolderSheet,
  MoveToMenu,
  folderSearchValue,
  normalizeFolderSelection,
  type FolderSelection,
} from "../components/folders/FolderControls";
import { useUpdateIssueMutation } from "../hooks/useUpdateIssueMutation";

type RoutinesTab = "routines" | "runs";

type RoutineGroup = {
  key: string;
  label: string | null;
  items: RoutineListItem[];
};

const builtInRoutineGroupKey = "__built_in_routines";


type RoutineFolderGroupMeta = { name: string; position?: number | null };

export function buildRoutineGroups(
  routines: RoutineListItem[],
  groupByValue: RoutineGroupBy,
  projectById: Map<string, { name: string }>,
  agentById: Map<string, { name: string }>,
  folderById: Map<string, RoutineFolderGroupMeta>,
): RoutineGroup[] {
  if (groupByValue === "none") {
    return [{ key: "__all", label: null, items: routines }];
  }

  if (groupByValue === "folder") {
    const groups = groupBy(routines, (routine) => routine.folderId ?? "__unfiled");
    return Object.keys(groups)
      .sort((left, right) => {
        if (left === "__unfiled" || right === "__unfiled") {
          if (left === right) return 0;
          return left === "__unfiled" ? 1 : -1;
        }

        const leftFolder = folderById.get(left);
        const rightFolder = folderById.get(right);
        const leftPosition = Number.isFinite(leftFolder?.position) ? leftFolder!.position! : Number.POSITIVE_INFINITY;
        const rightPosition = Number.isFinite(rightFolder?.position) ? rightFolder!.position! : Number.POSITIVE_INFINITY;
        const positionCompare = leftPosition - rightPosition;
        if (positionCompare !== 0) return positionCompare;

        const labelCompare = (leftFolder?.name ?? "Unknown folder").localeCompare(
          rightFolder?.name ?? "Unknown folder",
          undefined,
          { sensitivity: "base" },
        );
        return labelCompare || left.localeCompare(right);
      })
      .map((key) => ({
        key,
        label: key === "__unfiled" ? "Unfiled" : (folderById.get(key)?.name ?? "Unknown folder"),
        items: groups[key]!,
      }));
  }

  if (groupByValue === "project") {
    const groups = groupBy(routines, (routine) => routine.projectId ?? "__no_project");
    return Object.keys(groups)
      .sort((left, right) => {
        const leftLabel = left === "__no_project" ? "No project" : (projectById.get(left)?.name ?? "Unknown project");
        const rightLabel = right === "__no_project" ? "No project" : (projectById.get(right)?.name ?? "Unknown project");
        return leftLabel.localeCompare(rightLabel);
      })
      .map((key) => ({
        key,
        label: key === "__no_project" ? "No project" : (projectById.get(key)?.name ?? "Unknown project"),
        items: groups[key]!,
      }));
  }

  const groups = groupBy(routines, (routine) => routine.assigneeAgentId ?? "__unassigned");
  return Object.keys(groups)
    .sort((left, right) => {
      const leftLabel = left === "__unassigned" ? "Unassigned" : (agentById.get(left)?.name ?? "Unknown agent");
      const rightLabel = right === "__unassigned" ? "Unassigned" : (agentById.get(right)?.name ?? "Unknown agent");
      return leftLabel.localeCompare(rightLabel);
    })
    .map((key) => ({
      key,
      label: key === "__unassigned" ? "Unassigned" : (agentById.get(key)?.name ?? "Unknown agent"),
      items: groups[key]!,
    }));
}

export function isBuiltInRoutine(routine: Pick<RoutineListItem, "originKind">) {
  return routine.originKind === "built_in_agent_bundle";
}

export function buildRoutineSections(
  routines: RoutineListItem[],
  groupByValue: RoutineGroupBy,
  projectById: Map<string, { name: string }>,
  agentById: Map<string, { name: string }>,
  folderById: Map<string, { name: string }>,
): RoutineGroup[] {
  const builtInRoutines = routines.filter(isBuiltInRoutine);
  const customRoutines = routines.filter((routine) => !isBuiltInRoutine(routine));
  const customGroups = buildRoutineGroups(customRoutines, groupByValue, projectById, agentById, folderById)
    .filter((group) => group.items.length > 0)
    .map((group) => (
      builtInRoutines.length > 0 && groupByValue === "none" && group.key === "__all"
        ? { ...group, label: "Custom loops" }
        : group
    ));

  if (builtInRoutines.length === 0) return customGroups;

  return [
    ...customGroups,
    {
      key: builtInRoutineGroupKey,
      label: "Built-in loops",
      items: builtInRoutines,
    },
  ];
}

/** Runs read per loop to count the last 30 days; a full page shows as "100+". */
const LOOP_RUNS_PAGE_SIZE = 100;

const GROUP_ICONS = { folder: Folder, project: Box, assignee: Bot, none: Repeat } as const;

export function Routines() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { pushToast } = useToastActions();
  const [folderDialogOpen, setFolderDialogOpen] = useState(false);
  const [folderDialogTarget, setFolderDialogTarget] = useState<FolderListItem | null>(null);
  const [deleteFolderTarget, setDeleteFolderTarget] = useState<FolderListItem | null>(null);
  const [mobileFoldersOpen, setMobileFoldersOpen] = useState(false);
  const [moveAfterCreateIds, setMoveAfterCreateIds] = useState<string[]>([]);
  const [runningRoutineId, setRunningRoutineId] = useState<string | null>(null);
  const [statusMutationRoutineId, setStatusMutationRoutineId] = useState<string | null>(null);
  const [runDialogRoutine, setRunDialogRoutine] = useState<RoutineListItem | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [createFolderId, setCreateFolderId] = useState<string | null>(null);
  const { enabled: streamlinedUiEnabled } = useStreamlinedUiEnabled();
  const legacyRunsRequested = searchParams.get("tab") === "runs";
  const activeTab: RoutinesTab = !streamlinedUiEnabled && legacyRunsRequested ? "runs" : "routines";
  const [routineViewState, updateRoutineView] = useRoutineListView(selectedCompanyId);
  const query = routineViewState.query;
  const folderSelection = normalizeFolderSelection(searchParams.get("folder"));
  const scope: LoopsScope = searchParams.get("scope") === "mine" ? "mine" : "all";
  const [triggerFilter, setTriggerFilter] = useState<LoopTriggerKind[]>([]);
  const [showDisabled, setShowDisabled] = useState(true);
  const searchRef = useRef<HTMLInputElement>(null);
  const { userId: viewerId } = useResolvedViewerId({ enabled: !!selectedCompanyId });

  useEffect(() => {
    setBreadcrumbs([{ label: "Loops" }]);
  }, [setBreadcrumbs]);

  const routinesQuery = useQuery({
    queryKey: queryKeys.routines.list(selectedCompanyId!),
    queryFn: () => routinesApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: routines, isLoading } = routinesQuery;
  const routinesView = useQueryView(routinesQuery);
  const foldersQuery = useQuery({
    queryKey: queryKeys.folders.list(selectedCompanyId!, "routine"),
    queryFn: ({ signal }) => foldersApi.list(selectedCompanyId!, "routine", { signal, timeoutMs: 15_000 }),
    // Keep first reveal bounded by the request deadline; the page offers Retry.
    retry: retryTransientOnly(0),
    enabled: !!selectedCompanyId,
  });
  const { data: routineFolders, isLoading: foldersLoading } = foldersQuery;
  const foldersView = useQueryView(foldersQuery);
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: projects } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!, { includeArchived: true }),
    enabled: !!selectedCompanyId,
  });
  const companyMembersQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(selectedCompanyId!),
    queryFn: () => accessApi.listUserDirectory(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: companyMembers } = companyMembersQuery;
  const companyMembersView = useQueryView(companyMembersQuery);
  const recentRunsQuery = useQuery({
    queryKey: [...queryKeys.issues.list(selectedCompanyId!), "routine-executions"],
    queryFn: () => issuesApi.list(selectedCompanyId!, { originKind: "routine_execution" }),
    enabled: !!selectedCompanyId && !streamlinedUiEnabled && activeTab === "runs",
  });
  const { data: routineExecutionIssues, isLoading: recentRunsLoading } = recentRunsQuery;
  const recentRunsView = useQueryView(recentRunsQuery);
  const liveRunsQueryKey = queryKeys.liveRuns(selectedCompanyId!);
  const sharedLiveRuns = useSharedPollingQuery({
    companyId: selectedCompanyId,
    resourceKey: "live-runs",
    queryKey: liveRunsQueryKey,
    enabled: !!selectedCompanyId && !streamlinedUiEnabled && activeTab === "runs",
    refetchInterval: false,
    leaderOnly: true,
  });
  const { data: liveRuns, dataUpdatedAt: liveRunsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(selectedCompanyId!),
    enabled: sharedLiveRuns.enabled,
    refetchInterval: sharedLiveRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);
  // Runs (30d): the list carries only the last run, so each loop's recent runs are read once and cached.
  const recentRunQueries = useQueries({
    queries: (routines ?? []).map((routine) => ({
      queryKey: [...queryKeys.routines.runs(routine.id), "recent", LOOP_RUNS_PAGE_SIZE] as const,
      queryFn: () => routinesApi.listRuns(routine.id, LOOP_RUNS_PAGE_SIZE),
      staleTime: 5 * 60_000,
      retry: retryTransientOnly(0),
    })),
  });
  const recentRunsById = new Map<string, { count: number; capped: boolean }>();
  (routines ?? []).forEach((routine, index) => {
    const runs = recentRunQueries[index]?.data;
    if (!runs) return;
    const count = countRecentRuns(runs);
    recentRunsById.set(routine.id, { count, capped: runs.length >= LOOP_RUNS_PAGE_SIZE && count === runs.length });
  });

  const createFolder = useMutation({
    mutationFn: (payload: { name: string; color: string | null }) =>
      foldersApi.create(selectedCompanyId!, { kind: "routine", ...payload }),
    onSuccess: async (folder) => {
      setFolderDialogOpen(false);
      setFolderDialogTarget(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.folders.list(selectedCompanyId!, "routine") });
      if (moveAfterCreateIds.length > 0) {
        const ids = moveAfterCreateIds;
        setMoveAfterCreateIds([]);
        try {
          await Promise.all(ids.map((itemId) =>
            foldersApi.moveItem(selectedCompanyId!, { kind: "routine", itemId, folderId: folder.id })
          ));
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(selectedCompanyId!) }),
            queryClient.invalidateQueries({ queryKey: queryKeys.folders.list(selectedCompanyId!, "routine") }),
          ]);
        } catch (moveError) {
          pushToast({
            title: "Folder created, move failed",
            body: describeError(moveError, { action: "move the selected loops" }).body,
            tone: "error",
          });
          return;
        }
      } else {
        setFolderSelection(folder.id);
      }
      pushToast({ title: "Folder created", body: folder.name, tone: "success" });
    },
    onError: (mutationError) => {
      pushToast({
        title: "Failed to save folder",
        body: describeError(mutationError, { action: "save the folder" }).body,
        tone: "error",
      });
    },
  });
  const updateFolder = useMutation({
    mutationFn: ({ folderId, payload }: { folderId: string; payload: { name?: string; color?: string | null } }) =>
      foldersApi.update(selectedCompanyId!, folderId, payload),
    onSuccess: async () => {
      setFolderDialogOpen(false);
      setFolderDialogTarget(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.folders.list(selectedCompanyId!, "routine") });
    },
    onError: (mutationError) => {
      pushToast({
        title: "Folder save failed",
        body: describeError(mutationError, { action: "update the folder" }).body,
        tone: "error",
      });
    },
  });
  const deleteFolder = useMutation({
    mutationFn: (folderId: string) => foldersApi.delete(selectedCompanyId!, folderId),
    onSuccess: async (_, folderId) => {
      if (folderSelection === folderId) setFolderSelection("all");
      setDeleteFolderTarget(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(selectedCompanyId!) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.folders.list(selectedCompanyId!, "routine") }),
      ]);
      pushToast({ title: "Folder deleted", body: "Items moved to Unfiled.", tone: "success" });
    },
    onError: (mutationError) => {
      pushToast({
        title: "Folder delete failed",
        body: describeError(mutationError, { action: "delete the folder" }).body,
        tone: "error",
      });
    },
  });
  const moveRoutineToFolder = useMutation({
    mutationFn: ({ itemId, folderId }: { itemId: string; folderId: string | null }) =>
      foldersApi.moveItem(selectedCompanyId!, { kind: "routine", itemId, folderId }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(selectedCompanyId!) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.folders.list(selectedCompanyId!, "routine") }),
      ]);
    },
    onError: (mutationError) => {
      pushToast({
        title: "Move failed",
        body: describeError(mutationError, { action: "move the loop" }).body,
        tone: "error",
      });
    },
  });
  const updateRoutineStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) => routinesApi.update(id, { status }),
    onMutate: ({ id }) => {
      setStatusMutationRoutineId(id);
    },
    onSuccess: async (_, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(selectedCompanyId!) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.routines.detail(variables.id) }),
      ]);
    },
    onSettled: () => {
      setStatusMutationRoutineId(null);
    },
    onError: (mutationError) => {
      pushToast({
        title: "Failed to update loop",
        body: describeError(mutationError, { action: "update the loop" }).body,
        tone: "error",
      });
    },
  });

  const runRoutine = useMutation({
    mutationFn: ({ id, data }: { id: string; data?: RoutineRunDialogSubmitData }) => routinesApi.run(id, {
      ...(data?.variables && Object.keys(data.variables).length > 0 ? { variables: data.variables } : {}),
      ...(data?.assigneeAgentId !== undefined ? { assigneeAgentId: data.assigneeAgentId } : {}),
      ...(data?.projectId !== undefined ? { projectId: data.projectId } : {}),
      ...(data?.executionWorkspaceId !== undefined ? { executionWorkspaceId: data.executionWorkspaceId } : {}),
      ...(data?.executionWorkspacePreference !== undefined
        ? { executionWorkspacePreference: data.executionWorkspacePreference }
        : {}),
      ...(data?.executionWorkspaceSettings !== undefined
        ? { executionWorkspaceSettings: data.executionWorkspaceSettings }
        : {}),
    }),
    onMutate: ({ id }) => {
      setRunningRoutineId(id);
    },
    onSuccess: async (_, { id }) => {
      setRunDialogRoutine(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(selectedCompanyId!) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.routines.detail(id) }),
      ]);
    },
    onSettled: () => {
      setRunningRoutineId(null);
    },
    onError: (mutationError) => {
      pushToast({
        title: "Loop run failed",
        body: describeError(mutationError, { action: "start the loop run" }).body,
        tone: "error",
      });
    },
  });

  const agentById = useMemo(
    () => new Map((agents ?? []).map((agent) => [agent.id, agent])),
    [agents],
  );
  const projectById = useMemo(
    () => new Map((projects ?? []).map((project) => [project.id, project])),
    [projects],
  );
  const folderById = useMemo(
    () => new Map((routineFolders?.folders ?? []).map((folder) => [folder.id, folder])),
    [routineFolders],
  );
  const userById = useMemo(() => buildCompanyUserProfileMap(companyMembers?.users), [companyMembers]);
  const filterOptions = useMemo(() => buildRoutineFilterOptions({ projects: projects ?? [], agents: agents ?? [], userById, routines: routines ?? [] }), [projects, agents, userById, routines]);
  const { visibleRoutines, sortedRoutines, railFolderResult } = useMemo(
    () => selectRoutineRows(routines ?? [], routineViewState, routineFolders, folderSelection),
    [routines, routineViewState, routineFolders, folderSelection],
  );
  const liveIssueIds = useMemo(
    () => collectLiveIssueIds(liveRuns, routineExecutionIssues),
    [liveRuns, routineExecutionIssues],
  );
  const recentRunsIssueLinkState = useMemo(
    () => createIssueDetailLocationState("Recent Runs", "/routines?tab=runs", "issues"),
    [],
  );
  const updateIssue = useUpdateIssueMutation({
    companyId: selectedCompanyId,
    invalidateKeys: selectedCompanyId ? [[...queryKeys.issues.list(selectedCompanyId), "routine-executions"]] : [],
  });

  function handleLegacyTabChange(tab: string) {
    const nextTab: RoutinesTab = tab === "runs" ? "runs" : "routines";
    startTransition(() => {
      navigate(nextTab === "runs" ? "/routines?tab=runs" : "/routines");
    });
  }
  const effectiveGroupBy = routineViewState.groupBy === "folder" && !routineFolders ? "none" : routineViewState.groupBy;
  const triggerKinds = useMemo(
    () => LOOP_TRIGGER_ORDER.filter((kind) => (routines ?? []).some((routine) => loopTriggerKind(routine) === kind)),
    [routines],
  );
  const loopRows = useMemo(
    () => sortedRoutines.filter((routine) =>
      (scope === "all" || isMyLoop(routine, viewerId))
      && (showDisabled || routine.status === "active")
      && (triggerFilter.length === 0 || triggerFilter.includes(loopTriggerKind(routine)))),
    [scope, showDisabled, sortedRoutines, triggerFilter, viewerId],
  );
  const routineSections = useMemo(
    () => buildRoutineSections(loopRows, effectiveGroupBy, projectById, agentById, folderById),
    [agentById, folderById, projectById, effectiveGroupBy, loopRows],
  );
  const hiddenFiltersActive = routineViewState.statuses.length > 0
    || routineViewState.responsibleUsers.length > 0
    || routineViewState.origins.length > 0;
  const loopFiltersActive = routineFilterKeys.some((key) => routineViewState[key].length > 0)
    || triggerFilter.length > 0
    || !showDisabled
    || scope === "mine";

  function setScope(next: LoopsScope) {
    setSearchParams((current) => {
      const params = new URLSearchParams(current);
      if (next === "mine") params.set("scope", "mine");
      else params.delete("scope");
      return params;
    });
  }

  function clearLoopFilters() {
    setTriggerFilter([]);
    setShowDisabled(true);
    updateRoutineView({ query: "", projects: [], agents: [], statuses: [], responsibleUsers: [], origins: [] });
  }
  const hasRoutineFolders = (routineFolders?.folders.length ?? 0) > 0;
  const showFolderRail = routineViewState.groupBy === "folder" && hasRoutineFolders;

  function setFolderSelection(selection: FolderSelection) {
    setSearchParams((current) => {
      const params = new URLSearchParams(current);
      const value = folderSearchValue(selection);
      if (value) params.set("folder", value);
      else params.delete("folder");
      return params;
    });
  }

  function openCreateFolder(moveItemIds: string[] = []) {
    setMoveAfterCreateIds(moveItemIds);
    setFolderDialogTarget(null);
    setFolderDialogOpen(true);
  }

  const openCreateRoutine = useCallback(() => {
    setCreateFolderId(folderSelection === "all" || folderSelection === "unfiled" ? null : folderSelection);
    setComposerOpen(true);
  }, [folderSelection]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      if (isKeyboardShortcutTextInputTarget(event.target) || hasBlockingShortcutDialog()) return;
      if (event.key === "n" && selectedCompanyId) {
        event.preventDefault();
        openCreateRoutine();
      } else if (event.key === "/" && searchRef.current) {
        event.preventDefault();
        searchRef.current.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [openCreateRoutine, selectedCompanyId]);

  function handleRunNow(routine: RoutineListItem) {
    setRunDialogRoutine(routine);
  }

  function handleToggleEnabled(routine: RoutineListItem, enabled: boolean) {
    if (!enabled && !routine.assigneeAgentId) {
      pushToast({
        title: "Default agent required",
        body: "Set a default agent before turning this loop on.",
        tone: "warn",
      });
      return;
    }
    updateRoutineStatus.mutate({
      id: routine.id,
      status: nextRoutineStatus(routine.status, !enabled),
    });
  }

  function handleToggleArchived(routine: RoutineListItem) {
    updateRoutineStatus.mutate({
      id: routine.id,
      status: routine.status === "archived" ? "active" : "archived",
    });
  }

  if (!selectedCompanyId) {
    return <EmptyState placement="upper" icon={Repeat} message="Select an organization to view loops." />;
  }

  if (streamlinedUiEnabled && legacyRunsRequested) {
    return <Navigate to={auditSectionHref("runs", {})} replace />;
  }

  // Keep loaded routines on screen through a failed refetch; only a real
  // failure, or an outage before the first load, replaces the page.
  const waitingForFolders = activeTab === "routines" && routineViewState.groupBy === "folder"
    && (foldersLoading || foldersView.kind === "reconnecting");
  if (isLoading || routinesView.kind === "reconnecting" || waitingForFolders) {
    return <PageSkeleton variant="issues-list" />;
  }

  if (!streamlinedUiEnabled && activeTab === "runs") {
    return (
      <div className="min-w-0 max-w-full space-y-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">Loops</h1>
            <p className="text-sm text-muted-foreground">
              Recurring work definitions that materialize into auditable execution tasks.
            </p>
          </div>
          <Button onClick={openCreateRoutine}>
            <Plus className="mr-2 h-4 w-4" />
            Create loop
          </Button>
        </div>
        <Tabs value={activeTab} onValueChange={handleLegacyTabChange}>
          <PageTabBar
            align="start"
            value={activeTab}
            onValueChange={handleLegacyTabChange}
            items={[
              { value: "routines", label: "Loops" },
              { value: "runs", label: "Recent runs" },
            ]}
          />
        </Tabs>
        <IssuesList
          issues={routineExecutionIssues ?? []}
          isLoading={recentRunsLoading || recentRunsView.kind === "reconnecting"}
          error={recentRunsView.kind === "error" ? (recentRunsView.error as Error) : null}
          onRetry={recentRunsView.retry}
          retrying={recentRunsView.isFetching}
          agents={agents}
          projects={projects}
          liveIssueIds={liveIssueIds}
          viewStateKey="paperclip:routine-recent-runs-view"
          issueLinkState={recentRunsIssueLinkState}
          onUpdateIssue={(id, data) => updateIssue.mutate({ id, data })}
        />
      </div>
    );
  }

  const emptyList = loopRows.length === 0;
  const GroupIcon = GROUP_ICONS[effectiveGroupBy];
  return (
    <div className={cn("min-w-0 max-w-full space-y-4", emptyList && "empty-state-page")}>
      <TriggersPausedBanner />
      <Link className="inline-flex text-sm text-muted-foreground underline-offset-4 hover:underline" to="/company/settings/triggers">
        View triggers
      </Link>
      <LoopsHeader
        scope={scope}
        onScopeChange={setScope}
        query={query}
        onQueryChange={(next) => updateRoutineView({ query: next })}
        searchRef={searchRef}
        triggerKinds={triggerKinds}
        triggerFilter={triggerFilter}
        onTriggerFilterChange={setTriggerFilter}
        projectOptions={filterOptions.projects}
        projectFilter={routineViewState.projects}
        onProjectFilterChange={(projects) => updateRoutineView({ projects })}
        agentOptions={filterOptions.agents}
        agentFilter={routineViewState.agents}
        onAgentFilterChange={(agents) => updateRoutineView({ agents })}
        hiddenFiltersActive={hiddenFiltersActive}
        onClearFilters={clearLoopFilters}
        groupBy={routineViewState.groupBy}
        onGroupByChange={(groupBy) => updateRoutineView({ groupBy, collapsedGroups: [] })}
        sortField={routineViewState.sortField}
        onSortFieldChange={(sortField) => updateRoutineView({ sortField, sortDir: sortField === "title" ? "asc" : "desc" })}
        showDisabled={showDisabled}
        onShowDisabledChange={setShowDisabled}
        tasksHref="/issues?view=all&originKind=routine_execution&sortField=created&sortDir=desc"
        onNewLoop={openCreateRoutine}
      />

      {!streamlinedUiEnabled ? (
        <Tabs value={activeTab} onValueChange={handleLegacyTabChange}>
          <PageTabBar
            align="start"
            value={activeTab}
            onValueChange={handleLegacyTabChange}
            items={[
              { value: "routines", label: "Loops" },
              { value: "runs", label: "Recent runs" },
            ]}
          />
        </Tabs>
      ) : null}

      {routineViewState.groupBy === "folder" && routineFolders ? (
        <div className="md:hidden">
          <FolderChip
            result={railFolderResult}
            selection={folderSelection}
            allLabel="All loops"
            onClick={() => setMobileFoldersOpen(true)}
          />
        </div>
      ) : null}

      {selectedCompanyId ? (
        <RoutineCreateDialog
          companyId={selectedCompanyId}
          open={composerOpen}
          onOpenChange={setComposerOpen}
          folderId={createFolderId}
        />
      ) : null}

      {routinesView.kind === "error" ? (
        <QueryErrorState
          error={routinesView.error}
          action="load loops"
          onRetry={routinesView.retry}
          retrying={routinesView.isFetching}
        />
      ) : null}

      {companyMembersView.kind === "error" ? (
        <QueryErrorState error={companyMembersView.error} action="load responsible people" size="inline"
          onRetry={companyMembersView.retry} retrying={companyMembersView.isFetching} />
      ) : null}

      {routineViewState.groupBy === "folder" && foldersView.kind === "error" ? (
        <QueryErrorState error={foldersView.error} action="load loop folders"
          onRetry={foldersView.retry} retrying={foldersView.isFetching} />
      ) : null}

      <div className={cn("min-w-0 max-w-full", showFolderRail && "flex gap-4", emptyList && "flex flex-1")}>
          {showFolderRail ? (
            <FolderRail
              result={railFolderResult}
              selection={folderSelection}
              allLabel="All loops"
              itemLabelPlural="loops"
              loading={foldersLoading}
              onSelect={setFolderSelection}
              onCreate={() => openCreateFolder()}
              onRename={(folder, name) => updateFolder.mutate({ folderId: folder.id, payload: { name } })}
              onEdit={(folder) => {
                setFolderDialogTarget(folder);
                setFolderDialogOpen(true);
              }}
              onDelete={setDeleteFolderTarget}
            />
          ) : null}
          <div className={cn("min-w-0 max-w-full flex-1", emptyList && "flex flex-col")}>
          {routineViewState.groupBy === "folder" && routineFolders && !hasRoutineFolders && !foldersLoading && visibleRoutines.length > 0 ? (
            <AllUnfiledBanner
              storageKey={`paperclip:routines-folder-nudge:${selectedCompanyId ?? "none"}`}
              itemLabelPlural="loops"
              onCreateFolder={() => openCreateFolder()}
            />
          ) : null}
          {visibleRoutines.length === 0 && !routineViewState.statuses.length ? (
            <LoopsEmpty message="No active loops." actionLabel="New loop" onAction={openCreateRoutine} />
          ) : loopRows.length === 0 ? (
            <LoopsEmpty
              message={query.trim()
                ? `No loops match “${query.trim()}”.`
                : loopFiltersActive || folderSelection === "all" ? "No loops match these filters." : "This folder is empty."}
              onClear={loopFiltersActive ? () => { clearLoopFilters(); setScope("all"); } : undefined}
              actionLabel={folderSelection !== "all" ? "New loop in this folder" : undefined}
              onAction={openCreateRoutine}
            />
          ) : (
            <div className="flex min-w-0 max-w-full flex-col">
              <LoopsColumnHeader />
              {routineSections.map((group) => {
                const isOpen = !routineViewState.collapsedGroups.includes(group.key);
                const isBuiltIn = group.key === builtInRoutineGroupKey;
                const folderGroup = effectiveGroupBy === "folder" && !isBuiltIn;
                return (
                  <section key={group.key} aria-label={group.label ?? "Loops"} className="flex min-w-0 max-w-full flex-col">
                    {group.label ? (
                      <LoopsGroupHeader
                        label={group.label}
                        count={group.items.length}
                        icon={isBuiltIn ? Sparkles : GroupIcon}
                        open={isOpen}
                        onOpenChange={(open) => {
                          updateRoutineView({
                            collapsedGroups: open
                              ? routineViewState.collapsedGroups.filter((item) => item !== group.key)
                              : [...routineViewState.collapsedGroups, group.key],
                          });
                        }}
                        createLabel={folderGroup ? (group.key === "__unfiled" ? "New loop" : `New loop in ${group.label}`) : undefined}
                        onCreate={folderGroup ? () => {
                          setCreateFolderId(group.key === "__unfiled" ? null : group.key);
                          setComposerOpen(true);
                        } : undefined}
                      />
                    ) : null}
                    {isOpen ? (
                      <div role="list" aria-label={group.label ?? "Loops"} className="flex min-w-0 max-w-full flex-col">
                      {group.items.map((routine) => {
                        const profile = routine.responsibleUserId ? userById.get(routine.responsibleUserId) : null;
                        const recentRuns = recentRunsById.get(routine.id);
                        return (
                        <LoopRow
                          key={routine.id}
                          routine={routine}
                          href={`/routines/${routine.id}`}
                          owner={profile
                            ? { name: profile.label, image: profile.image }
                            : routine.responsibleUserId ? { name: "Former member" } : null}
                          recentRuns={recentRuns?.count ?? null}
                          recentRunsCapped={recentRuns?.capped}
                          actions={
                        <LoopRowActions
                          routine={routine}
                          href={`/routines/${routine.id}`}
                          running={runningRoutineId === routine.id}
                          statusPending={statusMutationRoutineId === routine.id}
                          onRunNow={() => handleRunNow(routine)}
                          onToggleEnabled={() => handleToggleEnabled(routine, routine.status === "active")}
                          onToggleArchived={() => handleToggleArchived(routine)}
                          extraMenuItems={
                            <MoveToMenu
                              folders={routineFolders?.folders ?? []}
                              currentFolderId={routine.folderId ?? null}
                              onMove={(folderId) => {
                                const previousFolderId = routine.folderId ?? null;
                                moveRoutineToFolder.mutate({ itemId: routine.id, folderId });
                                pushToast({
                                  title: "Loop moved",
                                  body: folderId
                                    ? `Moved "${routine.title}" to ${routineFolders?.folders.find((folder) => folder.id === folderId)?.name ?? "folder"}.`
                                    : `Moved "${routine.title}" to Unfiled.`,
                                  tone: "success",
                                  action: {
                                    label: "Undo",
                                    onClick: () => moveRoutineToFolder.mutate({ itemId: routine.id, folderId: previousFolderId }),
                                  },
                                });
                              }}
                              onCreateAndMove={() => openCreateFolder([routine.id])}
                            />
                          }
                        />
                          }
                        />
                        );
                      })}
                      </div>
                    ) : null}
                  </section>
                );
              })}
            </div>
          )}
          </div>
        </div>

      <FolderFormDialog
        open={folderDialogOpen}
        kind="routine"
        folder={folderDialogTarget}
        pending={createFolder.isPending || updateFolder.isPending}
        onOpenChange={setFolderDialogOpen}
        onSubmit={(payload) => {
          if (folderDialogTarget) updateFolder.mutate({ folderId: folderDialogTarget.id, payload });
          else createFolder.mutate(payload);
        }}
      />
      <DeleteFolderDialog
        open={deleteFolderTarget !== null}
        folder={deleteFolderTarget}
        itemLabelPlural="loops"
        pending={deleteFolder.isPending}
        onOpenChange={(open) => {
          if (!open) setDeleteFolderTarget(null);
        }}
        onConfirm={() => {
          if (deleteFolderTarget) deleteFolder.mutate(deleteFolderTarget.id);
        }}
      />
      <MobileFolderSheet
        open={mobileFoldersOpen}
        onOpenChange={setMobileFoldersOpen}
        result={railFolderResult}
        selection={folderSelection}
        allLabel="All loops"
        itemLabelPlural="Loops"
        onSelect={setFolderSelection}
        onCreate={() => openCreateFolder()}
      />

      <RoutineRunVariablesDialog
        open={runDialogRoutine !== null}
        onOpenChange={(next) => {
          if (!next) setRunDialogRoutine(null);
        }}
        companyId={selectedCompanyId}
        routineName={runDialogRoutine?.title ?? null}
        agents={agents ?? []}
        projects={projects ?? []}
        defaultProjectId={runDialogRoutine?.projectId ?? null}
        defaultAssigneeAgentId={runDialogRoutine?.assigneeAgentId ?? null}
        variables={runDialogRoutine?.variables ?? []}
        isPending={runRoutine.isPending}
        onSubmit={(data) => {
          if (!runDialogRoutine) return;
          runRoutine.mutate({ id: runDialogRoutine.id, data });
        }}
      />
    </div>
  );
}

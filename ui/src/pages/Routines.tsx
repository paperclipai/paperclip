import { useRoutineListView } from "../hooks/useRoutineListView";
import { routineFilterKeys } from "../lib/routine-list-view";
import { buildRoutineFilterOptions, selectRoutineRows } from "../lib/routine-list-data";
import { RoutineTable, RoutineTableGroup } from "../components/RoutineTable";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { startTransition, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "@/lib/router";
import { Plus, Repeat } from "lucide-react";
import { routinesApi } from "../api/routines";
import { foldersApi } from "../api/folders";
import {
  routineFoldersQueryOptions,
  routineListQueryOptions,
  routineLiveRunsQueryOptions,
  routineRecentRunsQueryOptions,
  routineUserDirectoryQueryOptions,
} from "../components/routine-page/routine-query-options";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useToastActions } from "../context/ToastContext";
import { buildCompanyUserProfileMap } from "../lib/company-members";
import { cn } from "../lib/utils";
import { queryKeys } from "../lib/queryKeys";
import { retryTransientOnly } from "../lib/query-client";
import { groupBy } from "../lib/groupBy";
import { createIssueDetailLocationState } from "../lib/issueDetailBreadcrumb";
import { collectLiveIssueIds } from "../lib/liveIssueIds";
import { EmptyState } from "../components/EmptyState";
import { TaskCollection } from "../components/TaskCollection";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { describeError } from "../api/errors";
import { PageTabBar } from "../components/PageTabBar";
import { RoutineTableRow, nextRoutineStatus } from "../components/RoutineList";
import { routineEditPath, routinePath } from "../components/routine-page/routine-routes";
import {
  RoutineRunVariablesDialog,
  type RoutineRunDialogSubmitData,
} from "../components/RoutineRunVariablesDialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { RoutinesToolbar, type RoutineGroupBy } from "@/components/RoutinesToolbar";
import { auditSectionHref } from "./audit/audit-navigation";
import { RoutineCreateDialog } from "../components/routine-page/RoutineCreateDialog";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";
import { useStreamlinedUiEnabled } from "../hooks/useStreamlinedUiEnabled";
import type { FolderListItem, FolderListResult, RoutineListItem } from "@paperclipai/shared";
import type { RoutineViewState } from "../lib/routine-list-view";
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
import { useRecordRoutineRunInRecents } from "@/hooks/useRecordRoutineRunInRecents";
import { experimentalSettingsQueryOptions } from "./records/records-queries";
import { RoutinesViewSwitch } from "../components/routines/RoutinesViewSwitch";
import { ConnectedRoutineTemplateStarterShelf } from "../components/routines/RoutineTemplateStarterShelf";
import { MinichatTrigger } from "../components/minichat/MinichatTrigger";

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
        ? { ...group, label: "Custom routines" }
        : group
    ));

  if (builtInRoutines.length === 0) return customGroups;

  return [
    ...customGroups,
    {
      key: builtInRoutineGroupKey,
      label: "Built-in routines",
      items: builtInRoutines,
    },
  ];
}

export function mergeRoutineSearchRows(
  routines: RoutineListItem[],
  serverMatches: readonly RoutineListItem[] | undefined,
  routineViewState: RoutineViewState,
  routineFolders: FolderListResult | undefined,
  folderSelection: string,
) {
  const base = selectRoutineRows(routines, routineViewState, routineFolders, folderSelection);
  if (!routineViewState.query.trim() || !serverMatches?.length) return base;
  const baseIds = new Set(base.sortedRoutines.map((routine) => routine.id));
  let hasExtra = false;
  for (const match of serverMatches) {
    if (!baseIds.has(match.id)) {
      hasExtra = true;
      break;
    }
  }
  if (!hasExtra) return base;
  const combinedMatchedIds = new Set(baseIds);
  for (const match of serverMatches) {
    combinedMatchedIds.add(match.id);
  }
  const merged = selectRoutineRows(
    routines.filter((routine) => combinedMatchedIds.has(routine.id)),
    { ...routineViewState, query: "" },
    routineFolders,
    folderSelection,
  );
  return {
    visibleRoutines: base.visibleRoutines,
    sortedRoutines: merged.sortedRoutines,
    railFolderResult: base.railFolderResult,
  };
}


export function Routines() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const location = useLocation();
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
  const [starterInspectorCompanyId, setStarterInspectorCompanyId] = useState<string | null>(null);
  const starterInspectorOpen = Boolean(selectedCompanyId && starterInspectorCompanyId === selectedCompanyId);
  const { enabled: streamlinedUiEnabled } = useStreamlinedUiEnabled();
  const legacyRunsRequested = searchParams.get("tab") === "runs";
  const activeTab: RoutinesTab = !streamlinedUiEnabled && legacyRunsRequested ? "runs" : "routines";
  const [routineViewState, updateRoutineView] = useRoutineListView(selectedCompanyId);
  const query = routineViewState.query;
  const folderSelection = normalizeFolderSelection(searchParams.get("folder"));

  useEffect(() => {
    setBreadcrumbs([{ label: "Routines" }]);
  }, [setBreadcrumbs]);

  const trimmedQuery = query.trim();
  const [debouncedQuery, setDebouncedQuery] = useState(trimmedQuery);
  useEffect(() => {
    if (trimmedQuery === "") {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmedQuery);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery]);
  const { data: experimentalSettings } = useQuery(experimentalSettingsQueryOptions());
  const enableInstallableRoutines = experimentalSettings?.enableInstallableRoutines === true;
  const routinesQuery = useQuery({
    ...routineListQueryOptions(selectedCompanyId!, { view: "list" }),
    enabled: !!selectedCompanyId,
  });
  const searchRoutinesQuery = useQuery({
    ...routineListQueryOptions(selectedCompanyId!, { view: "list", q: debouncedQuery }),
    enabled: !!selectedCompanyId && debouncedQuery.length > 0,
  });
  const searchRoutinesView = useQueryView(searchRoutinesQuery);
  const { data: routines, isLoading } = routinesQuery;
  const routinesView = useQueryView(routinesQuery);
  const foldersQuery = useQuery({
    ...routineFoldersQueryOptions(selectedCompanyId!, { timeoutMs: 15_000 }),
    // Keep first reveal bounded by the request deadline; the page offers Retry.
    retry: retryTransientOnly(0),
    enabled: !!selectedCompanyId,
  });
  const { data: routineFolders, isLoading: foldersLoading } = foldersQuery;
  const foldersView = useQueryView(foldersQuery);
  const { data: agents } = useQuery({
    ...companyAgentsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: projects } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!, { includeArchived: true }),
    enabled: !!selectedCompanyId,
  });
  const companyMembersQuery = useQuery({
    ...routineUserDirectoryQueryOptions(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: companyMembers } = companyMembersQuery;
  const companyMembersView = useQueryView(companyMembersQuery);
  const recentRunsQuery = useQuery({
    ...routineRecentRunsQueryOptions(selectedCompanyId!),
    enabled: !!selectedCompanyId && !streamlinedUiEnabled && activeTab === "runs",
  });
  const { data: routineExecutionIssues, isLoading: recentRunsLoading } = recentRunsQuery;
  const recentRunsView = useQueryView(recentRunsQuery);
  const waitingForFolders = activeTab === "routines"
    && routineViewState.groupBy === "folder"
    && routinesView.kind !== "error"
    && (foldersLoading || foldersView.kind === "reconnecting");
  const routinesPrimaryReady = !isLoading
    && !routinesQuery.isPending
    && routinesView.kind !== "loading"
    && routinesView.kind !== "reconnecting"
    && !waitingForFolders;
  const recentRunsReady = !recentRunsLoading
    && !recentRunsQuery.isPending
    && recentRunsView.kind !== "loading"
    && recentRunsView.kind !== "reconnecting";
  usePageContentReady(
    !selectedCompanyId || (activeTab === "runs" ? routinesPrimaryReady && recentRunsReady : routinesPrimaryReady),
    null,
    { enabled: Boolean(selectedCompanyId) && !(streamlinedUiEnabled && legacyRunsRequested) },
  );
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
    ...routineLiveRunsQueryOptions(selectedCompanyId!),
    enabled: sharedLiveRuns.enabled,
    refetchInterval: sharedLiveRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);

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
            body: describeError(moveError, { action: "move the selected routines" }).body,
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
        body: describeError(mutationError, { action: "move the routine" }).body,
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
        title: "Failed to update routine",
        body: describeError(mutationError, { action: "update the routine" }).body,
        tone: "error",
      });
    },
  });

  const recordRoutineRunInRecents = useRecordRoutineRunInRecents();
  const runRoutine = useMutation({
    mutationFn: ({ id, data }: { id: string; data?: RoutineRunDialogSubmitData }) => routinesApi.run(id, {
      ...(data?.variables && Object.keys(data.variables).length > 0 ? { variables: data.variables } : {}),
      ...(data?.assigneeAgentId !== undefined ? { assigneeAgentId: data.assigneeAgentId } : {}),
      ...(data?.assigneeAdapterOverrides !== undefined ? { assigneeAdapterOverrides: data.assigneeAdapterOverrides } : {}),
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
    onSuccess: async (run, { id }) => {
      recordRoutineRunInRecents(run);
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
        title: "Routine run failed",
        body: describeError(mutationError, { action: "start the routine run" }).body,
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
    () =>
      mergeRoutineSearchRows(
        routines ?? [],
        debouncedQuery.length > 0 && debouncedQuery === trimmedQuery ? searchRoutinesQuery.data : undefined,
        routineViewState,
        routineFolders,
        folderSelection,
      ),
    [routines, routineViewState, routineFolders, folderSelection, debouncedQuery, trimmedQuery, searchRoutinesQuery.data],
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
  const routineSections = useMemo(
    () => buildRoutineSections(sortedRoutines, effectiveGroupBy, projectById, agentById, folderById),
    [agentById, folderById, projectById, effectiveGroupBy, sortedRoutines],
  );
  const hasRoutineFolders = (routineFolders?.folders.length ?? 0) > 0;
  const canShowFolderRail = routineViewState.groupBy === "folder" && hasRoutineFolders;
  const showFolderRail = canShowFolderRail && !routineViewState.folderRailCollapsed;

  const activeFolderLabel = useMemo(() => {
    if (folderSelection === "all") return null;
    if (folderSelection === "unfiled") return "Unfiled";
    return folderById.get(folderSelection)?.name ?? null;
  }, [folderById, folderSelection]);

  const minichatTrigger = useMemo(
    () => (
      <MinichatTrigger
        context={{
          kind: "routine",
          kindLabel: "Routines",
          entityTitle: "Routines",
          pageUrl: `${location.pathname}${location.search}`,
          params: [
            {
              label: "View",
              value: activeTab === "runs" ? "Recent Runs" : "Routines overview",
            },
            { label: "Total", value: `${routines?.length ?? 0} routines` },
            { label: "Showing", value: `${sortedRoutines.length} routines` },
            ...(activeFolderLabel ? [{ label: "Folder", value: activeFolderLabel }] : []),
            ...(query.trim() ? [{ label: "Search", value: query.trim() }] : []),
          ],
        }}
      />
    ),
    [
      activeFolderLabel,
      activeTab,
      location.pathname,
      location.search,
      query,
      routines?.length,
      sortedRoutines.length,
    ],
  );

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

  function openCreateRoutine() {
    setCreateFolderId(folderSelection === "all" || folderSelection === "unfiled" ? null : folderSelection);
    setComposerOpen(true);
  }

  function handleRunNow(routine: RoutineListItem) {
    setRunDialogRoutine(routine);
  }

  function handleToggleEnabled(routine: RoutineListItem, enabled: boolean) {
    if (!enabled && !routine.assigneeAgentId) {
      pushToast({
        title: "Default agent required",
        body: "Set a default agent before enabling routine automation.",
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
    return <EmptyState placement="upper" icon={Repeat} message="Select an organization to view routines." />;
  }

  if (streamlinedUiEnabled && legacyRunsRequested) {
    return <Navigate to={auditSectionHref("runs", {})} replace />;
  }

  // Keep loaded routines on screen through a failed refetch; only a real
  // failure, or an outage before the first load, replaces the page.
  if (isLoading || routinesView.kind === "reconnecting" || waitingForFolders) {
    return <PageSkeleton variant="issues-list" />;
  }

  if (!streamlinedUiEnabled && activeTab === "runs") {
    return (
      <div className="min-w-0 max-w-full space-y-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">Routines</h1>
            <p className="text-sm text-muted-foreground">
              Recurring work definitions that materialize into auditable execution tasks.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <Button onClick={openCreateRoutine}>
              <Plus className="mr-2 h-4 w-4" />
              Create routine
            </Button>
            {minichatTrigger}
          </div>
        </div>
        <Tabs value={activeTab} onValueChange={handleLegacyTabChange}>
          <PageTabBar
            align="start"
            value={activeTab}
            onValueChange={handleLegacyTabChange}
            items={[
              { value: "routines", label: "Routines" },
              { value: "runs", label: "Recent Runs" },
            ]}
          />
        </Tabs>
        <TaskCollection
          companyId={selectedCompanyId}
          issues={routineExecutionIssues ?? []}
          isLoading={recentRunsLoading || recentRunsView.kind === "reconnecting"}
          error={recentRunsView.kind === "error" ? (recentRunsView.error as Error) : null}
          onRetry={recentRunsView.retry}
          retrying={recentRunsView.isFetching}
          agents={agents}
          projects={projects}
          liveIssueIds={liveIssueIds}
          collectionKey="routine-recent-runs"
          ariaLabel="Recent routine runs"
          issueLinkState={recentRunsIssueLinkState}
          enableRoutineTasksFilter={false}
          showNewTask={false}
          emptyMessage="No routine runs yet."
          onUpdateIssue={(id, data) => updateIssue.mutate({ id, data })}
        />
      </div>
    );
  }

  const emptyList = sortedRoutines.length === 0;
  return (
    <div className={cn("min-w-0 max-w-full space-y-6", emptyList && !enableInstallableRoutines && "empty-state-page")}>
      <h1 className="sr-only">Routines</h1>
      {enableInstallableRoutines ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <RoutinesViewSwitch activeView="mine" myRoutinesCount={routines?.length} />
        </div>
      ) : null}
      <RoutinesToolbar
        query={query} onQueryChange={query => updateRoutineView({ query })}
        sortField={routineViewState.sortField} sortDir={routineViewState.sortDir} groupBy={routineViewState.groupBy}
        onSortChange={(sortField, sortDir) => updateRoutineView({ sortField, sortDir })}
        onGroupChange={groupBy => updateRoutineView({ groupBy, collapsedGroups: [] })}
        onNewFolder={routineViewState.groupBy === "folder" && routineFolders && !hasRoutineFolders ? () => openCreateFolder() : undefined}
        onCreateRoutine={openCreateRoutine}
        filters={routineViewState} filterOptions={filterOptions} onFiltersChange={updateRoutineView}
        columns={routineViewState.columns} onColumnsChange={columns => updateRoutineView({ columns })}
        folderRailCollapsed={routineViewState.folderRailCollapsed}
        onToggleFolderRail={canShowFolderRail ? () => updateRoutineView({ folderRailCollapsed: !routineViewState.folderRailCollapsed }) : undefined}
        tasksHref="/issues?view=all&originKind=routine_execution&sortField=created&sortDir=desc"
        trailingAction={minichatTrigger}
      />

      {!streamlinedUiEnabled ? (
        <Tabs value={activeTab} onValueChange={handleLegacyTabChange}>
          <PageTabBar
            align="start"
            value={activeTab}
            onValueChange={handleLegacyTabChange}
            items={[
              { value: "routines", label: "Routines" },
              { value: "runs", label: "Recent Runs" },
            ]}
          />
        </Tabs>
      ) : null}

      {routineViewState.groupBy === "folder" && routineFolders ? (
        <div className="md:hidden">
          <FolderChip
            result={railFolderResult}
            selection={folderSelection}
            allLabel="All routines"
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
          action="load routines"
          onRetry={routinesView.retry}
          retrying={routinesView.isFetching}
        />
      ) : null}

      {debouncedQuery.length > 0 && searchRoutinesView.kind === "error" ? (
        <QueryErrorState
          error={searchRoutinesView.error}
          action="search routines"
          size="inline"
          onRetry={searchRoutinesView.retry}
          retrying={searchRoutinesView.isFetching}
        />
      ) : null}

      {companyMembersView.kind === "error" ? (
        <QueryErrorState error={companyMembersView.error} action="load responsible people" size="inline"
          onRetry={companyMembersView.retry} retrying={companyMembersView.isFetching} />
      ) : null}

      {routineViewState.groupBy === "folder" && foldersView.kind === "error" ? (
        <QueryErrorState error={foldersView.error} action="load routine folders"
          onRetry={foldersView.retry} retrying={foldersView.isFetching} />
      ) : null}

      <div className={cn("min-w-0 max-w-full", showFolderRail && "flex gap-4", emptyList && "flex flex-1")}>
          {showFolderRail ? (
            <FolderRail
              result={railFolderResult}
              selection={folderSelection}
              allLabel="All routines"
              itemLabelPlural="routines"
              loading={foldersLoading}
              onSelect={setFolderSelection}
              onCreate={() => openCreateFolder()}
              onRename={(folder, name) => updateFolder.mutate({ folderId: folder.id, payload: { name } })}
              onEdit={(folder) => {
                setFolderDialogTarget(folder);
                setFolderDialogOpen(true);
              }}
              onDelete={setDeleteFolderTarget}
              onCollapse={() => updateRoutineView({ folderRailCollapsed: true })}
            />
          ) : null}
          <div className={cn("min-w-0 max-w-full flex-1", emptyList && "flex flex-col")}>
          {routineViewState.groupBy === "folder" && routineFolders && !hasRoutineFolders && !foldersLoading && visibleRoutines.length > 0 ? (
            <AllUnfiledBanner
              storageKey={`paperclip:routines-folder-nudge:${selectedCompanyId ?? "none"}`}
              itemLabelPlural="routines"
              onCreateFolder={() => openCreateFolder()}
            />
          ) : null}
          {(visibleRoutines.length === 0 && !routineViewState.statuses.length) || (enableInstallableRoutines && starterInspectorOpen) ? (
            enableInstallableRoutines ? (
              <ConnectedRoutineTemplateStarterShelf
                key={selectedCompanyId}
                companyId={selectedCompanyId}
                agents={(agents ?? []).filter((agent) => agent.status !== "terminated")}
                projects={projects ?? []}
                onCreateCustomRoutine={openCreateRoutine}
                onInspectorOpenChange={(open) =>
                  setStarterInspectorCompanyId(open ? selectedCompanyId : null)
                }
              />
            ) : (
              <EmptyState placement="upper" message="No active routines." action="New routine" onAction={openCreateRoutine} />
            )
          ) : sortedRoutines.length === 0 ? (
            <EmptyState placement="upper"
              message={query.trim() ? "No routines match your search." : routineFilterKeys.some(key => routineViewState[key].length) || folderSelection === "all" ? "No routines match this view." : "This folder is empty."}
              action={folderSelection !== "all" ? "New routine in this folder" : undefined}
              onAction={openCreateRoutine}
            />
          ) : (
            <RoutineTable columns={routineViewState.columns} label="Routines" grouped>
              {routineSections.map((group) => {
                const isOpen = !routineViewState.collapsedGroups.includes(group.key);
                return (
                  <RoutineTableGroup
                    key={group.key}
                    label={group.label}
                    count={group.items.length}
                    open={isOpen}
                    onOpenChange={(open) => {
                      updateRoutineView({
                        collapsedGroups: open
                          ? routineViewState.collapsedGroups.filter((item) => item !== group.key)
                          : [...routineViewState.collapsedGroups, group.key],
                      });
                    }}
                  >
                    {group.items.map((routine) => (
                      <RoutineTableRow
                        key={routine.id}
                        routine={routine}
                        columns={routineViewState.columns}
                        userById={userById}
                        projectById={projectById}
                        agentById={agentById}
                        runningRoutineId={runningRoutineId}
                        statusMutationRoutineId={statusMutationRoutineId}
                        href={routinePath(routine.id)}
                        configureHref={routineEditPath(routine.id)}
                        runNowButton
                        divider={false}
                        onRunNow={handleRunNow}
                        onToggleEnabled={handleToggleEnabled}
                        onToggleArchived={handleToggleArchived}
                        extraMenuItems={
                          <MoveToMenu
                            folders={routineFolders?.folders ?? []}
                            currentFolderId={routine.folderId ?? null}
                            onMove={(folderId) => {
                              const previousFolderId = routine.folderId ?? null;
                              moveRoutineToFolder.mutate({ itemId: routine.id, folderId });
                              pushToast({
                                title: "Routine moved",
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
                    ))}
                  </RoutineTableGroup>
                );
              })}
            </RoutineTable>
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
        itemLabelPlural="routines"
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
        allLabel="All routines"
        itemLabelPlural="Routines"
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
        defaultAssigneeAdapterOverrides={runDialogRoutine?.assigneeAdapterOverrides ?? null}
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

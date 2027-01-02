import { uiRefresh } from "@/lib/ui-refresh";
import { CoordinatorConversationTasksPanel } from "@/components/coordinator/CoordinatorConversationTasksPanel";
import { CoordinatorProjectTasksPanel } from "@/components/coordinator/CoordinatorProjectTasksPanel";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { TextAttachmentContext } from "@/context/TextAttachmentContext";
import { TaskAttachmentPanel } from "./TaskAttachmentPanel";
import { focusPlanPane, scheduleTaskPaneScroll } from "./task-pane-focus";
import { useQueryView } from "@/components/QueryView";
import { useTaskBrowsers } from "@/hooks/useTaskBrowsers";
import { useChatInitialLoadSettled } from "@/hooks/useChatInitialLoadSettled";
import { notifyTaskPluginPanelClosed, taskPluginPanelActivationKey, taskPluginPanelId, type TaskPluginPanel } from "@/hooks/useTaskPluginPanels";
import { PluginSlotMount } from "@/plugins/slots";
import { TaskBrowserPanel } from "./TaskBrowserPanel";
import { TaskPanelTabIcon } from "./browse/TaskPanelTabIcon";
import { RightTaskPanel } from "./RightTaskPanel";
import type { RightTaskStackEntry } from "./right-task-types";
import { TaskPanelPeekContext, type TaskPanelPeek, type TaskPanelPeekTarget } from "@/context/TaskPanelPeekContext";
import { parseIssuePathIdFromPath } from "@/lib/issue-reference";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import {
  isArtifactReviewDocumentKey,
  type Issue,
  type IssueDocument,
  type IssueDocumentSummary,
} from "@paperclipai/shared";
import {
  Globe,
  AppWindow,
  Box,
  Database,
  FileCode2,
  FileText,
  FolderOpen,
  Lightbulb,
  ListChecks,
  ListTree,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { fileResourcesApi } from "@/api/file-resources";
import { IssueProperties } from "@/components/IssueProperties";
import { PROPERTIES_PANE_HEADER_SLOT_ID } from "@/components/PropertiesPanel";
import { WorkspaceFileBrowser } from "@/components/WorkspaceFileBrowser";
import { AgentTasksPanel } from "@/components/chat/AgentWorkPanels";
import { ChatArtifactsPanel } from "@/components/chat/ChatArtifactsPanel";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { IssuePropertiesArtifactsTab, type TaskDocumentEditorOptions } from "@/components/issue-properties/IssuePropertiesArtifactsTab";
import { ArtifactDropzone } from "@/components/artifacts/ArtifactDropzone";
import { ArtifactUploadButton } from "@/components/artifacts/ArtifactUploadControls";
import { useIssueArtifactUploads } from "@/hooks/useIssueArtifactUploads";
import { IssuePropertiesPlansTab } from "@/components/issue-properties/IssuePropertiesPlansTab";
import { TaskDetailSubtasksPanel } from "@/components/task-detail/TaskDetailRelationsPanel";
import {
  SidePanelLauncher,
  SidePanelToggleButton,
  SidePanelTabs,
  SidePanelMobileTabs,
  useScrollbarWhileScrolling,
  useSidePanelTabs,
  type SidePanelLauncherItem,
  type SidePanelLauncherSection,
  type SidePanelTabItem,
  type SidePanelTabRecord,
} from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import {
  FILE_VIEWER_NAVIGATE_OPTIONS,
  getCurrentFileViewerSearch,
  readBrowseStateFromSearch,
  readFileViewerStateFromSearch,
  shouldNavigateFileViewerSearch,
  writeBrowseStateToSearch,
  writeFileViewerStateToSearch,
  type FileViewerBrowseState,
  type FileViewerUrlState,
} from "@/context/FileViewerContext";
import { useIssueDocuments } from "@/hooks/useIssueDocuments";
import type { IssueExternalObjectGroup } from "@/hooks/useIssueExternalObjects";
import { useIssuePlanDocument } from "@/hooks/useIssuePlanDocument";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation, useNavigate } from "@/lib/router";
import {
  carryTaskPanelStateTo,
  readCarriedTaskPanelState,
  retireCarriedTaskPanelState,
  readTaskSidePanelState,
  taskPanelBrowserTab,
  taskPanelPluginTab,
  taskPanelAgentTasksTab,
  taskPanelArtifactsTab,
  taskPanelAttachmentTab,
  taskPanelDocumentTab,
  taskPanelFilesTab,
  taskPanelPropertiesTab,
  taskPanelRecordTab,
  taskPanelSkillTab,
  taskPanelSubtasksTab,
  taskPanelTaskTab,
  taskPanelWorkspaceFileTab,
  writeTaskSidePanelState,
  type TaskSidePanelTabPayload,
} from "@/lib/task-side-panel-state";
import { cn } from "@/lib/utils";
import { TaskDocumentPanel, TaskDocumentSourceLink } from "./TaskDocumentPanel";
import { parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import {
  CHAT_PANEL_TAB_QUERY_PARAM,
  hydrateChatPanelTab,
  parseChatPanelTabParam,
  readChatPanelTabFromSearch,
  resolveHashForChatPanelTab,
  serializeChatPanelTabParam,
  writeChatPanelTabToSearch,
  type ParsedChatPanelTab,
} from "@/lib/chat-tab-url";
import { TaskWorkspaceFilePanel } from "./TaskWorkspaceFilePanel";
import { TaskRecordPanel } from "./TaskRecordPanel";
import { TaskSkillPanel } from "./TaskSkillPanel";

export interface TaskSidePanelProps {
  issue: Issue;
  projectId?: string | null;
  documentEditor?: TaskDocumentEditorOptions;
  pluginPanels?: TaskPluginPanel[];
  pluginPanelsLoading?: boolean;
  openedPluginPanelKeys?: Set<string>;
  dismissedPluginPanelKeys?: Set<string>;
  /** Explicit user request to dock a plugin view into the side panel. */
  openPluginPanelRequest?: { panelId: string; requestId: number } | null;
  onPluginPanelRequestHandled?: (requestId: number) => void;
  /** Explicit user request to return a docked plugin tab to inline chat without closing the remote resource. */
  closePluginPanelRequest?: { panelId: string; requestId: number } | null;
  onClosePluginPanelRequestHandled?: (requestId: number) => void;
  /** Whether the side panel container is currently visible; hidden panels unmount plugin views so inline chat can own them exclusively. */
  visible?: boolean;
  /** Reports which plugin panel tab is currently active inside this mounted side panel. */
  onActivePluginPanelChange?: (panelId: string | null) => void;
  openBrowserId?: string | null;
  onBrowserOpened?: () => void;
  accountScope: string;
  childIssues?: Issue[];
  issueLinkState?: unknown;
  onAddSubIssue?: () => void;
  onUpdate: (data: Record<string, unknown>) => void;
  onFocusExecutionDecision?: () => void;
  inline?: boolean;
  mobile?: boolean;
  hasActiveRun?: boolean;
  externalObjects?: IssueExternalObjectGroup[];
  externalObjectsLoading?: boolean;
  externalObjectsError?: boolean;
  onRetryExternalObjects?: () => void;
  onCheckMonitorNow?: () => void;
  checkingMonitorNow?: boolean;
  fileTabsEnabled: boolean;
  documentDeepLink?: { requestId: number; documentKey: string; focusActivePlan?: boolean } | null;
  showDocumentSourceTask?: boolean;
  /** Sync the active side-panel tab with the `?tab=` URL query parameter (chat surfaces). */
  syncTabToUrl?: boolean;
  onArtifactVisibilityChange?: (showsArtifact: boolean) => void;
  /** A new durable output asks the host to reveal this tab once. */
  artifactsOpenRequestId?: number;
  onArtifactsOpened?: (requestId: number) => void;
  onRequestClose?: () => void;
  streamlinedTabs?: boolean;
  showSubtasksTab?: boolean;
  /** Optional related-work projection; the host still owns tab layout and state. */
  tasksTab?: {
    count: number;
    content: ReactNode;
    hasError?: boolean;
    isLoading?: boolean;
  };
  openTask?: { taskRef: string; title?: string | null; hash?: string | null; requestId: number } | null;
  onTaskOpened?: () => void;
  taskPeekEnabled?: boolean;
  onAttachmentOpened?: () => void;
  openAttachment?: { id: string; title: string; requestId: number } | null;
  openRecord?: { id: string; title?: string; requestId: number } | null;
  onRecordOpened?: () => void;
  openSkillId?: string | null;
  openSkillName?: string | null;
  onSkillOpened?: (skillId: string) => void;
}

const EMPTY_ISSUE_DOCUMENTS: IssueDocument[] = [];
const EMPTY_PLUGIN_PANELS: TaskPluginPanel[] = [];

function tabIcon(tab: SidePanelTabRecord<TaskSidePanelTabPayload>): ReactNode {
  switch (tab.payload.kind) {
    case "browser": return <Globe />;
    case "plugin-panel": return <AppWindow />;
    case "properties": return <SlidersHorizontal />;
    case "subtasks": return <ListTree />;
    case "artifacts": return <Box />;
    case "agent-tasks": return <ListChecks />;
    case "attachment": return <FileText />;
    case "record": return <Database />;
    case "task": return <TaskPanelTabIcon taskRef={tab.payload.taskRef} />;
    case "files-browser": return <FolderOpen />;
    case "workspace-file": return <FileCode2 />;
    case "issue-document": return tab.payload.documentKey === "plan" ? <Lightbulb /> : <FileText />;
  }
}

function insertSubtasksAfterProperties(
  tabs: SidePanelTabRecord<TaskSidePanelTabPayload>[],
) {
  if (tabs.some((tab) => tab.id === "subtasks")) return tabs;
  const propertiesIndex = tabs.findIndex((tab) => tab.id === "properties");
  const next = [...tabs];
  next.splice(propertiesIndex < 0 ? 0 : propertiesIndex + 1, 0, taskPanelSubtasksTab());
  return next;
}

function selectorForWorkspaceKind(kind: "execution_workspace" | "project_workspace") {
  return kind === "execution_workspace" ? "execution" as const : "project" as const;
}

/**
 * The desktop panel is rendered beside the route outlet, so task file routing
 * deliberately lives in this adapter instead of depending on provider ancestry.
 */
function useTaskSidePanelFileRouting() {
  const location = useLocation();
  const navigate = useNavigate();
  const state = useMemo(() => readFileViewerStateFromSearch(location.search), [location.search]);
  const browseState = useMemo(() => readBrowseStateFromSearch(location.search), [location.search]);
  const navigateSearch = useCallback((nextSearch: string, replace = false) => {
    if (!shouldNavigateFileViewerSearch(nextSearch, location.search, location.pathname)) return;
    navigate(
      { pathname: location.pathname, hash: location.hash, search: nextSearch },
      { ...FILE_VIEWER_NAVIGATE_OPTIONS, replace, state: location.state },
    );
  }, [location.hash, location.pathname, location.search, location.state, navigate]);

  const open = useCallback((ref: FileViewerUrlState, options?: {
    fromBrowse?: boolean;
    browseState?: Partial<FileViewerBrowseState>;
  }) => {
    const params = new URLSearchParams(writeFileViewerStateToSearch(location.search, ref));
    params.delete(CHAT_PANEL_TAB_QUERY_PARAM);
    if (options?.fromBrowse) {
      const previous = new URLSearchParams(location.search);
      params.set("browse", "1");
      const query = Object.prototype.hasOwnProperty.call(options.browseState ?? {}, "q")
        ? options.browseState?.q
        : previous.get("q");
      const folder = Object.prototype.hasOwnProperty.call(options.browseState ?? {}, "folderPath")
        ? options.browseState?.folderPath
        : previous.get("folder");
      if (query) params.set("q", query);
      else params.delete("q");
      if (folder) params.set("folder", folder);
      else params.delete("folder");
    }
    const nextSearch = params.toString() ? `?${params.toString()}` : "";
    navigateSearch(nextSearch);
  }, [location.search, navigateSearch]);

  const openBrowse = useCallback((options?: { q?: string }) => {
    const params = new URLSearchParams(location.search);
    params.delete(CHAT_PANEL_TAB_QUERY_PARAM);
    params.delete("file");
    params.delete("line");
    params.delete("column");
    params.delete("folder");
    params.set("browse", "1");
    if (options?.q) params.set("q", options.q);
    else params.delete("q");
    navigateSearch(params.toString() ? `?${params.toString()}` : "");
  }, [location.search, navigateSearch]);

  const updateBrowseState = useCallback((next: Partial<FileViewerBrowseState>) => {
    navigateSearch(writeBrowseStateToSearch(location.search, next), true);
  }, [location.search, navigateSearch]);

  const close = useCallback(() => {
    const currentSearch = getCurrentFileViewerSearch(location.search);
    const params = new URLSearchParams(writeFileViewerStateToSearch(currentSearch, null).replace(/^\?/, ""));
    params.delete("browse");
    params.delete("q");
    params.delete("folder");
    navigateSearch(params.toString() ? `?${params.toString()}` : "");
  }, [location.search, navigateSearch]);

  return {
    state,
    browse: browseState !== null,
    query: browseState?.q ?? null,
    folderPath: browseState?.folderPath ?? null,
    browseProjectId: browseState?.projectId ?? null,
    browseWorkspaceId: browseState?.workspaceId ?? null,
    open,
    openBrowse,
    updateBrowseState,
    close,
  };
}

export function TaskSidePanel(props: TaskSidePanelProps) {
  // Restoration happens once in the stateful host. A preference/account
  // change must replace that host before its persistence callback can write
  // the previous scope's tabs under the new scope's storage key.
  return <TaskSidePanelForScope key={JSON.stringify([props.accountScope, props.issue.companyId, props.issue.id, props.projectId ?? null])} {...props} />;
}

function TaskSidePanelForScope({
  pluginPanels = EMPTY_PLUGIN_PANELS,
  pluginPanelsLoading = false,
  openedPluginPanelKeys,
  dismissedPluginPanelKeys,
  openPluginPanelRequest,
  onPluginPanelRequestHandled,
  closePluginPanelRequest,
  onClosePluginPanelRequestHandled,
  visible = true,
  onActivePluginPanelChange,
  openBrowserId,
  onBrowserOpened,
  issue,
  projectId,
  documentEditor,
  accountScope,
  childIssues = [],
  issueLinkState,
  onAddSubIssue,
  onUpdate,
  onFocusExecutionDecision,
  inline = false,
  mobile = false,
  hasActiveRun = false,
  externalObjects,
  externalObjectsLoading,
  externalObjectsError,
  onRetryExternalObjects,
  onCheckMonitorNow,
  checkingMonitorNow = false,
  fileTabsEnabled,
  documentDeepLink,
  showDocumentSourceTask = false,
  syncTabToUrl = false,
  onArtifactVisibilityChange,
  artifactsOpenRequestId,
  onArtifactsOpened,
  onRequestClose,
  streamlinedTabs = false,
  showSubtasksTab = false,
  tasksTab,
  openAttachment,
  onAttachmentOpened,
  openRecord,
  onRecordOpened,
  openSkillId,
  openSkillName,
  onSkillOpened,
  openTask,
  onTaskOpened,
  taskPeekEnabled = false,
}: TaskSidePanelProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const handleScroll = useScrollbarWhileScrolling();
  // Agent Chat: agent chats swap the conversation issue's own panels for
  // agent-scoped ones — the agent's tasks lead, and Artifacts lists the
  // agent's output. With the flag off a chat keeps the issue's own panels.
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const { enabled: coordinatorWorkspaceEnabled } = useCoordinatorWorkspaceEnabled();
  const rightTaskStacksRef = useRef(new Map<string, RightTaskStackEntry[]>());
  const conversationAgentId = agentChatEnabled ? issue.conversationAgentId ?? null : null;
  const coordinatorChat = coordinatorWorkspaceEnabled && Boolean(conversationAgentId);
  const chatTaskStackRef = useRef<RightTaskStackEntry[] | undefined>(undefined);
  const [chatTaskOpens, setChatTaskOpens] = useState(0);
  const [taskTabHashKeys, setTaskTabHashKeys] = useState<Record<string, number>>({});
  const showRelatedTasks = showSubtasksTab && !conversationAgentId;
  const viewer = useTaskSidePanelFileRouting();
  const artifactUploads = useIssueArtifactUploads(issue);
  const { data: planDocument } = useIssuePlanDocument(issue.id);
  const carriedRef = useRef(taskPeekEnabled ? readCarriedTaskPanelState(issue) : null);
  const restoredRef = useRef((() => {
    const saved = readTaskSidePanelState(accountScope, issue.companyId, issue.id, fileTabsEnabled);
    return carriedRef.current
      ? { state: carriedRef.current, launcherOpen: false, userInteracted: true, autoPlanHandled: saved?.autoPlanHandled ?? false, updatedAt: Date.now() }
      : saved;
  })());
  const taskCount = tasksTab?.count ?? childIssues.length;
  const taskLabel = tasksTab ? "Tasks" : "Subtasks";
  const tasksLoading = showRelatedTasks && tasksTab?.isLoading === true;
  const initialSubtasksAvailableRef = useRef(showRelatedTasks && (taskCount > 0 || tasksTab?.hasError === true));
  const initialTasksLoadingRef = useRef(tasksLoading);
  const initialUrlTabRef = useRef<SidePanelTabRecord<TaskSidePanelTabPayload> | null>(
    syncTabToUrl
      ? (() => {
          const parsed = readChatPanelTabFromSearch(location.search);
          return parsed
            ? hydrateChatPanelTab(parsed, {
                conversationAgentId,
                coordinatorChat,
                fileTabsEnabled,
                subtasksAvailable: initialSubtasksAvailableRef.current,
                pluginPanels,
                resolveDocumentLabel: (documentKey, documentIssueId) => {
                  const doc = !documentIssueId || documentIssueId === issue.id
                    ? issue.documentSummaries?.find((candidate) => candidate.key === documentKey)
                    : undefined;
                  return doc ? documentDisplayTitle(doc) : documentKey === "plan" ? "Plan" : documentKey;
                },
              })
            : null;
        })()
      : null,
  );
  const subtasksDismissedRef = useRef(
    restoredRef.current?.userInteracted === true
      && restoredRef.current.state.tabs.length === 0,
  );
  const [launcherOpen, setLauncherOpen] = useState(
    initialUrlTabRef.current ? false : restoredRef.current?.launcherOpen ?? false,
  );
  const [paneHeaderSlot, setPaneHeaderSlot] = useState<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollPositionsRef = useRef(new Map<string, number>());
  const userInteractedRef = useRef(
    initialUrlTabRef.current ? true : restoredRef.current?.userInteracted ?? false,
  );
  const autoPlanHandledRef = useRef(restoredRef.current?.autoPlanHandled ?? false);
  const handledArtifactsRequestRef = useRef<number | undefined>(undefined);
  const handledDocumentRequestRef = useRef<number | undefined>(undefined);
  const initialState = useMemo(() => {
    const restored = restoredRef.current?.state;
    // The coordinator panel opens empty on demand, except a chat opens on
    // the tasks from that conversation.
    let tabs = coordinatorWorkspaceEnabled
      ? restoredRef.current?.userInteracted ? restored?.tabs ?? [] : conversationAgentId ? [taskPanelAgentTasksTab()] : []
      : restored?.tabs ?? (conversationAgentId
      ? [taskPanelAgentTasksTab()]
      : issue.conversationAgentId ? [taskPanelArtifactsTab()] : [taskPanelPropertiesTab()]);
    // A tab saved while Agent Chat was on has nothing to render without it;
    // a chat left with no tabs falls back to its Agent-Chat-off default.
    if (!conversationAgentId) {
      const kept = tabs.filter((tab) => tab.payload.kind !== "agent-tasks");
      if (!coordinatorWorkspaceEnabled && kept.length === 0 && tabs.length > 0 && issue.conversationAgentId) tabs = [taskPanelArtifactsTab()];
      else tabs = kept;
    }
    // Chats used to open on Artifacts by default; move an untouched default
    // onto the agent's tasks. An Artifacts tab the user chose to keep stays.
    if (!coordinatorWorkspaceEnabled && conversationAgentId && !restoredRef.current?.userInteracted
      && tabs.length === 1 && tabs[0]!.id === "artifacts") {
      tabs = [taskPanelAgentTasksTab()];
    }
    if (!initialSubtasksAvailableRef.current) {
      if (!initialTasksLoadingRef.current) tabs = tabs.filter((tab) => tab.payload.kind !== "subtasks");
    } else if (!coordinatorWorkspaceEnabled && !subtasksDismissedRef.current) {
      tabs = insertSubtasksAfterProperties(tabs);
    }
    const urlTab = initialUrlTabRef.current;
    if (urlTab) {
      const existingIndex = tabs.findIndex((tab) => tab.id === urlTab.id);
      if (existingIndex >= 0) {
        if (urlTab.payload.kind === "agent-tasks") {
          tabs = tabs.map((tab, index) => (index === existingIndex ? { ...tab, payload: urlTab.payload } : tab));
        }
      } else {
        tabs = [...tabs, urlTab];
      }
      return {
        tabs,
        activeTabId: urlTab.id,
      };
    }
    const requestedActive = restored?.activeTabId ?? "properties";
    return {
      tabs,
      activeTabId: tabs.some((tab) => tab.id === requestedActive)
        ? requestedActive
        : tabs[0]?.id ?? null,
    };
  }, []);

  const persist = useCallback((state: { tabs: SidePanelTabRecord<TaskSidePanelTabPayload>[]; activeTabId: string | null }) => {
    writeTaskSidePanelState(accountScope, issue.companyId, issue.id, {
      state,
      launcherOpen,
      userInteracted: userInteractedRef.current,
      autoPlanHandled: autoPlanHandledRef.current,
      updatedAt: Date.now(),
    });
  }, [accountScope, issue.companyId, issue.id, launcherOpen]);
  const controller = useSidePanelTabs<TaskSidePanelTabPayload>({ initialState, onStateChange: persist });
  const baseTabIdRef = useRef<string | null>(initialUrlTabRef.current ? null : initialState.activeTabId);
  const wasUrlDrivenRef = useRef<boolean>(Boolean(initialUrlTabRef.current));
  const lastWrittenSearchRef = useRef<string | null>(null);
  const pendingPluginTabRef = useRef<ParsedChatPanelTab | null>(
    syncTabToUrl && !initialUrlTabRef.current
      ? (() => {
          const parsed = readChatPanelTabFromSearch(location.search);
          return parsed?.kind === "plugin-panel" ? parsed : null;
        })()
      : null,
  );
  const projectChatAgentId = projectId ? (issue.conversationAgentId ?? null) : null;
  const syncTabUrl = useCallback((
    payload: TaskSidePanelTabPayload | null,
    options?: { replace?: boolean; clearFileViewerParams?: boolean },
  ) => {
    if (!syncTabToUrl) return;
    pendingPluginTabRef.current = null;
    const tabParam = payload ? serializeChatPanelTabParam(payload) : null;
    const nextSearch = writeChatPanelTabToSearch(location.search, tabParam, {
      clearFileViewerParams: options?.clearFileViewerParams,
      chatAgentId: projectChatAgentId,
    });
    const nextHash = resolveHashForChatPanelTab(location.hash, payload, issue.id);
    if (nextSearch === location.search && nextHash === location.hash) return;
    lastWrittenSearchRef.current = nextSearch;
    wasUrlDrivenRef.current = Boolean(tabParam);
    navigate(
      { pathname: location.pathname, search: nextSearch, hash: nextHash },
      { replace: options?.replace ?? false, preventScrollReset: true, state: location.state },
    );
  }, [syncTabToUrl, projectChatAgentId, issue.id, location.pathname, location.search, location.hash, location.state, navigate]);
  const syncTabUrlRef = useRef(syncTabUrl);
  syncTabUrlRef.current = syncTabUrl;
  useEffect(() => {
    if (!carriedRef.current) return;
    persist(initialState);
    retireCarriedTaskPanelState(issue);
  }, []);
  const needsFullDocumentsFallback =
    issue.documentSummaries === undefined &&
    (visible || inline) &&
    Boolean(
      launcherOpen ||
        !controller.activeTabId ||
        documentDeepLink ||
        controller.tabs.some((tab) => tab.payload.kind === "issue-document" || tab.payload.kind === "artifacts"),
    );
  const { data: documentsData } = useIssueDocuments(issue.id, { enabled: needsFullDocumentsFallback });
  const documents: readonly IssueDocumentSummary[] =
    issue.documentSummaries ?? documentsData ?? EMPTY_ISSUE_DOCUMENTS;
  const fullDocumentByKey = useMemo(
    () => new Map((documentsData ?? []).map((document) => [document.key, document])),
    [documentsData],
  );
  const localOpenedPluginPanels = useRef(new Set<string>());
  const openedPluginPanels = openedPluginPanelKeys ?? localOpenedPluginPanels.current;
  const localDismissedPluginPanels = useRef(new Set<string>());
  const dismissedPluginPanels = dismissedPluginPanelKeys ?? localDismissedPluginPanels.current;
  const pluginPanelKey = useCallback((panel: TaskPluginPanel) => taskPluginPanelActivationKey(panel, accountScope, issue), [accountScope, issue.companyId, issue.id]);
  useEffect(() => {
    const ids = new Set(pluginPanels.map(taskPluginPanelId));
    for (const tab of controller.tabs) {
      if (!pluginPanelsLoading && tab.payload.kind === "plugin-panel" && !ids.has(tab.id)) controller.closeTab(tab.id);
    }
    for (const panel of pluginPanels) {
      if (!panel.autoOpen || !panel.runId) continue;
      const key = pluginPanelKey(panel);
      if (dismissedPluginPanels.has(key)) continue;
      const firstArrival = !openedPluginPanels.has(key);
      openedPluginPanels.add(key);
      if (!firstArrival && controller.tabs.some(tab => tab.id === taskPluginPanelId(panel))) continue;
      if (firstArrival) setLauncherOpen(false);
      controller.openTab(taskPanelPluginTab(panel), firstArrival);
    }
  }, [dismissedPluginPanels, openedPluginPanels, pluginPanelKey, pluginPanels, pluginPanelsLoading, controller.tabs, controller.closeTab, controller.openTab]);
  const browsersQuery = useTaskBrowsers(issue.id, issue.companyId);
  const newestLiveBrowser = browsersQuery.data?.findLast((browser) => browser.status === "running" || browser.status === "idle");
  useEffect(() => {
    if (!openBrowserId) return;
    if (coordinatorWorkspaceEnabled) userInteractedRef.current = true;
    setLauncherOpen(false);
    const tab = taskPanelBrowserTab(openBrowserId);
    controller.openTab(tab);
    syncTabUrlRef.current(tab.payload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
  }, [openBrowserId, controller.openTab]);
  useEffect(() => {
    // Acknowledge only after selection and persistence commit. Clearing the
    // parent request earlier can replace the panel before its tab state lands.
    if (openBrowserId && controller.activeTabId === `browser:${openBrowserId}` &&
      readTaskSidePanelState(accountScope, issue.companyId, issue.id, fileTabsEnabled)?.state.activeTabId === controller.activeTabId) {
      onBrowserOpened?.();
    }
  }, [openBrowserId, controller.activeTabId, onBrowserOpened, accountScope, issue.companyId, issue.id, fileTabsEnabled]);
  const activeTab = controller.tabs.find((tab) => tab.id === controller.activeTabId) ?? null;
  const activeKind = activeTab?.payload.kind;
  const activePluginPanelId = activeKind === "plugin-panel" ? activeTab?.id ?? null : null;
  const mountedPluginPanelId = visible ? activePluginPanelId : null;
  useLayoutEffect(() => {
    if (!onActivePluginPanelChange || !mountedPluginPanelId) return;
    onActivePluginPanelChange(mountedPluginPanelId);
    return () => onActivePluginPanelChange(null);
  }, [onActivePluginPanelChange, mountedPluginPanelId]);
  const handledOpenPluginPanelRequestRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!openPluginPanelRequest || handledOpenPluginPanelRequestRef.current === openPluginPanelRequest.requestId) return;
    const panel = pluginPanels.find((candidate) => taskPluginPanelId(candidate) === openPluginPanelRequest.panelId);
    if (!panel) {
      if (!pluginPanelsLoading) {
        handledOpenPluginPanelRequestRef.current = openPluginPanelRequest.requestId;
        onPluginPanelRequestHandled?.(openPluginPanelRequest.requestId);
      }
      return;
    }
    handledOpenPluginPanelRequestRef.current = openPluginPanelRequest.requestId;
    if (coordinatorWorkspaceEnabled) userInteractedRef.current = true;
    setLauncherOpen(false);
    const tab = taskPanelPluginTab(panel);
    controller.openTab(tab);
    syncTabUrlRef.current(tab.payload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
    onPluginPanelRequestHandled?.(openPluginPanelRequest.requestId);
  }, [openPluginPanelRequest, pluginPanels, pluginPanelsLoading, coordinatorWorkspaceEnabled, controller.openTab, onPluginPanelRequestHandled]);
  const handledClosePluginPanelRequestRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!closePluginPanelRequest || handledClosePluginPanelRequestRef.current === closePluginPanelRequest.requestId) return;
    handledClosePluginPanelRequestRef.current = closePluginPanelRequest.requestId;
    const closedIndex = controller.tabs.findIndex((tab) => tab.id === closePluginPanelRequest.panelId);
    if (closedIndex >= 0) {
      const closingActive = closePluginPanelRequest.panelId === controller.activeTabId;
      const remaining = closingActive
        ? controller.tabs.filter((tab) => tab.id !== closePluginPanelRequest.panelId)
        : null;
      const nextActive = remaining ? (remaining[closedIndex] ?? remaining[closedIndex - 1] ?? null) : null;
      controller.closeTab(closePluginPanelRequest.panelId);
      if (closingActive && syncTabToUrl) {
        if (nextActive?.payload.kind === "workspace-file") {
          viewer.open(nextActive.payload);
        } else if (nextActive?.payload.kind === "files-browser") {
          viewer.openBrowse({ q: nextActive.payload.query ?? undefined });
        } else {
          syncTabUrlRef.current(nextActive?.payload ?? null, {
            replace: true,
            clearFileViewerParams: Boolean(viewer.state || viewer.browse),
          });
        }
      }
    }
    onClosePluginPanelRequestHandled?.(closePluginPanelRequest.requestId);
  }, [
    closePluginPanelRequest,
    controller.activeTabId,
    controller.tabs,
    controller.closeTab,
    onClosePluginPanelRequestHandled,
    syncTabToUrl,
    viewer.browse,
    viewer.open,
    viewer.openBrowse,
    viewer.state,
  ]);
  const showsArtifact = activeKind === "artifacts" || activeKind === "issue-document"
    || activeKind === "attachment" || activeKind === "workspace-file" || activeKind === "skill";
  useLayoutEffect(() => {
    if (!onArtifactVisibilityChange || !showsArtifact) return;
    onArtifactVisibilityChange(true);
    return () => onArtifactVisibilityChange(false);
  }, [onArtifactVisibilityChange, showsArtifact]);
  const hasArtifactUploadSlot = !conversationAgentId && !issue.id.startsWith("chat:")
    && controller.tabs.some((tab) => tab.payload.kind === "artifacts");
  const canUploadArtifacts = hasArtifactUploadSlot && activeTab?.payload.kind === "artifacts";
  const relatedTasksPresent = showRelatedTasks && (taskCount > 0 || tasksTab?.hasError === true);
  const subtasksAvailable = relatedTasksPresent;
  const hasSubtasksTab = controller.tabs.some((tab) => tab.id === "subtasks");

  useEffect(() => {
    if (!openSkillId) return;
    if (coordinatorWorkspaceEnabled) userInteractedRef.current = true;
    setLauncherOpen(false);
    const tab = taskPanelSkillTab(openSkillId, openSkillName ?? "Skill");
    controller.openTab(tab);
    syncTabUrlRef.current(tab.payload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
    onSkillOpened?.(openSkillId);
  }, [controller.openTab, onSkillOpened, openSkillId, openSkillName]);

  useEffect(() => {
    if (!subtasksAvailable) {
      if (tasksLoading) return;
      subtasksDismissedRef.current = false;
      if (hasSubtasksTab) controller.closeTab("subtasks");
      return;
    }
    if (relatedTasksPresent && !coordinatorWorkspaceEnabled && !hasSubtasksTab && !subtasksDismissedRef.current) {
      controller.resetTabs({
        tabs: insertSubtasksAfterProperties(controller.tabs),
        activeTabId: controller.activeTabId,
      });
    }
  }, [
    controller.activeTabId,
    controller.closeTab,
    controller.resetTabs,
    controller.tabs,
    hasSubtasksTab,
    subtasksAvailable,
    tasksLoading,
    relatedTasksPresent,
    coordinatorWorkspaceEnabled,
  ]);

  useEffect(() => {
    if (inline) {
      setPaneHeaderSlot(null);
      return;
    }
    setPaneHeaderSlot(document.getElementById(PROPERTIES_PANE_HEADER_SLOT_ID));
  }, [inline]);

  // Older clients persisted an empty Plan tab merely because the task was in
  // planning mode. Remove that stale tab once the plan lookup confirms there
  // is no document; a real plan will be opened by the materialization effect
  // below when it arrives.
  useEffect(() => {
    if (planDocument !== null || !controller.tabs.some((tab) => tab.id === "document:plan")) return;
    autoPlanHandledRef.current = false;
    controller.closeTab("document:plan");
  }, [controller.closeTab, controller.tabs, planDocument]);

  // Surface a newly materialized plan exactly once until the user takes manual
  // control of the tab set. Persisted empty/custom states therefore stay put.
  useEffect(() => {
    if (coordinatorWorkspaceEnabled || !planDocument || autoPlanHandledRef.current || userInteractedRef.current) return;
    autoPlanHandledRef.current = true;
    controller.openTab(taskPanelDocumentTab("plan", documentDisplayTitle(planDocument)));
  }, [controller.openTab, planDocument, coordinatorWorkspaceEnabled]);

  useEffect(() => {
    if (!documentDeepLink) {
      handledDocumentRequestRef.current = undefined;
      return;
    }
    if (handledDocumentRequestRef.current === documentDeepLink.requestId) return;
    const parsedTarget = parseDocumentAnnotationHash(location.hash);
    const target = parsedTarget?.documentKey === documentDeepLink.documentKey ? parsedTarget : null;
    const documentIssueId = target?.documentIssueId && target.documentIssueId !== issue.id ? target.documentIssueId : undefined;
    if (
      documentDeepLink.documentKey === "plan" &&
      planDocument === null && !target?.revisionId && !target?.revisionNumber && !documentIssueId
    ) return;
    const document = documentIssueId ? undefined : documents.find((candidate) => candidate.key === documentDeepLink.documentKey);
    const label = document ? documentDisplayTitle(document) : documentDeepLink.documentKey === "plan" ? "Plan" : documentDeepLink.documentKey;
    // A refresh must not replay a link after the user selects another tab.
    handledDocumentRequestRef.current = documentDeepLink.requestId;
    if (coordinatorWorkspaceEnabled) userInteractedRef.current = true;
    const tab = taskPanelDocumentTab(
      documentDeepLink.documentKey,
      label,
      target?.revisionId,
      documentIssueId,
      target?.revisionNumber,
    );
    if (documentDeepLink.focusActivePlan && documentDeepLink.documentKey === "plan" && tab.id === controller.activeTabId) focusPlanPane(bodyRef.current);
    controller.openTab(tab);
    syncTabUrlRef.current(tab.payload, { replace: true });
  }, [controller.activeTabId, controller.openTab, documentDeepLink, documents, planDocument, location.hash, issue.id]);

  // Existing URL-backed workspace links remain the external integration API.
  useEffect(() => {
    if (!fileTabsEnabled) return;
    if (viewer.state) {
      if (coordinatorWorkspaceEnabled) userInteractedRef.current = true;
      controller.openTab(taskPanelWorkspaceFileTab(viewer.state));
    } else if (viewer.browse) {
      if (coordinatorWorkspaceEnabled) userInteractedRef.current = true;
      controller.openTab(taskPanelFilesTab());
      controller.updateTab("files", {
        payload: {
          kind: "files-browser",
          query: viewer.query,
          folderPath: viewer.folderPath,
          projectId: viewer.browseProjectId,
          workspaceId: viewer.browseWorkspaceId,
        },
      });
    }
  }, [
    controller.openTab,
    controller.updateTab,
    fileTabsEnabled,
    viewer.browse,
    viewer.browseProjectId,
    viewer.browseWorkspaceId,
    viewer.folderPath,
    viewer.query,
    viewer.state,
  ]);

  useEffect(() => {
    if (artifactsOpenRequestId === undefined || handledArtifactsRequestRef.current === artifactsOpenRequestId) return;
    handledArtifactsRequestRef.current = artifactsOpenRequestId;
    // Background outputs add a discoverable tab without interrupting the
    // current document, file, or launcher. Opening the pane is a user action.
    if (!coordinatorWorkspaceEnabled) controller.openTab(taskPanelArtifactsTab(), false);
    onArtifactsOpened?.(artifactsOpenRequestId);
  }, [artifactsOpenRequestId, controller.openTab, onArtifactsOpened, coordinatorWorkspaceEnabled]);

  useEffect(() => {
    if (!openAttachment) return;
    userInteractedRef.current = true;
    setLauncherOpen(false);
    const tab = taskPanelAttachmentTab(openAttachment.id, openAttachment.title);
    controller.openTab(tab);
    if (syncTabToUrl) {
      syncTabUrlRef.current(tab.payload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
    } else if (viewer.state || viewer.browse) {
      viewer.close();
    }
    onAttachmentOpened?.();
  }, [controller.openTab, openAttachment, onAttachmentOpened, syncTabToUrl]);

  useEffect(() => {
    if (!openRecord) return;
    userInteractedRef.current = true;
    setLauncherOpen(false);
    const tab = taskPanelRecordTab(openRecord.id, openRecord.title);
    controller.openTab(tab);
    if (syncTabToUrl) {
      syncTabUrlRef.current(tab.payload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
    } else if (viewer.state || viewer.browse) {
      viewer.close();
    }
    onRecordOpened?.();
  }, [controller.openTab, openRecord, onRecordOpened, syncTabToUrl]);

  useEffect(() => {
    if (!openTask) return;
    userInteractedRef.current = true;
    setLauncherOpen(false);
    openTaskInPanelRef.current(openTask);
    onTaskOpened?.();
  }, [controller.openTab, openTask, onTaskOpened]);

  const prevSearchRef = useRef(location.search);
  useEffect(() => {
    if (!syncTabToUrl) return;
    const searchChanged = prevSearchRef.current !== location.search;
    prevSearchRef.current = location.search;

    if (searchChanged && lastWrittenSearchRef.current === location.search) {
      lastWrittenSearchRef.current = null;
      pendingPluginTabRef.current = null;
      return;
    }

    const rawTab = new URLSearchParams(location.search).get(CHAT_PANEL_TAB_QUERY_PARAM);
    if (!searchChanged) {
      if (!pendingPluginTabRef.current || pluginPanelsLoading) return;
      const hydrated = hydrateChatPanelTab(pendingPluginTabRef.current, {
        conversationAgentId,
        coordinatorChat,
        fileTabsEnabled,
        subtasksAvailable,
        pluginPanels,
      });
      pendingPluginTabRef.current = null;
      if (!hydrated) return;
      userInteractedRef.current = true;
      setLauncherOpen(false);
      wasUrlDrivenRef.current = true;
      controller.openTab(hydrated);
      return;
    }

    const selectFallbackTab = () => {
      const fallbackId =
        baseTabIdRef.current && controller.tabs.some((tab) => tab.id === baseTabIdRef.current)
          ? baseTabIdRef.current
          : controller.tabs[0]?.id ?? null;
      if (fallbackId) {
        controller.selectTab(fallbackId);
        if (fallbackId === "agent-tasks" && coordinatorChat) {
          chatTaskStackRef.current = undefined;
          controller.updateTab("agent-tasks", { payload: { kind: "agent-tasks" } });
        }
      }
    };

    if (rawTab === null) {
      pendingPluginTabRef.current = null;
      if (viewer.state || viewer.browse) return;
      if (wasUrlDrivenRef.current) {
        wasUrlDrivenRef.current = false;
        selectFallbackTab();
      }
      return;
    }

    const parsed = parseChatPanelTabParam(rawTab);
    if (!parsed) {
      pendingPluginTabRef.current = null;
      wasUrlDrivenRef.current = false;
      selectFallbackTab();
      return;
    }
    const hydrated = hydrateChatPanelTab(parsed, {
      conversationAgentId,
      coordinatorChat,
      fileTabsEnabled,
      subtasksAvailable,
      pluginPanels,
      resolveDocumentLabel: (documentKey, documentIssueId) => {
        const doc = !documentIssueId || documentIssueId === issue.id
          ? documents.find((candidate) => candidate.key === documentKey)
          : undefined;
        return doc ? documentDisplayTitle(doc) : documentKey === "plan" ? "Plan" : documentKey;
      },
    });
    if (!hydrated) {
      if (parsed.kind === "plugin-panel" && pluginPanelsLoading) {
        pendingPluginTabRef.current = parsed;
      } else {
        pendingPluginTabRef.current = null;
        wasUrlDrivenRef.current = false;
        selectFallbackTab();
      }
      return;
    }
    pendingPluginTabRef.current = null;
    userInteractedRef.current = true;
    setLauncherOpen(false);
    wasUrlDrivenRef.current = true;
    if (hydrated.payload.kind === "agent-tasks" && coordinatorChat) {
      chatTaskStackRef.current = undefined;
      controller.openTab(hydrated);
      controller.updateTab("agent-tasks", { payload: hydrated.payload });
      if (hydrated.payload.taskRef) {
        setChatTaskOpens((count) => count + 1);
      }
    } else {
      controller.openTab(hydrated);
    }
  }, [
    syncTabToUrl,
    location.search,
    pluginPanels,
    pluginPanelsLoading,
    conversationAgentId,
    coordinatorChat,
    fileTabsEnabled,
    subtasksAvailable,
    documents,
    issue.id,
    viewer.state,
    viewer.browse,
    controller.tabs,
    controller.openTab,
    controller.selectTab,
    controller.updateTab,
  ]);

  const chatChromeReady = useChatInitialLoadSettled();

  const recentFilesQuery = useQuery({
    queryKey: queryKeys.issues.fileResources(issue.id, {
      workspace: "auto",
      mode: "recent",
      limit: 5,
      offset: 0,
    }),
    queryFn: () => fileResourcesApi.list(issue.id, { workspace: "auto", mode: "recent", limit: 5, offset: 0 }),
    enabled: chatChromeReady && fileTabsEnabled && (launcherOpen || !activeTab),
    staleTime: 15_000,
  });

  const recentFilesView = useQueryView(recentFilesQuery);

  function markInteracted() {
    userInteractedRef.current = true;
    pendingPluginTabRef.current = null;
  }

  const activeChatTask = activeTab?.payload.kind === "agent-tasks" && coordinatorChat && activeTab.payload.taskRef
    ? {
        taskRef: activeTab.payload.taskRef,
        title: activeTab.payload.taskTitle ?? null,
        hash: activeTab.payload.taskHash ?? null,
      }
    : null;
  const scrollKey = activeChatTask ? `${controller.activeTabId}:task` : controller.activeTabId;

  function captureScroll() {
    if (scrollKey && bodyRef.current) {
      scrollPositionsRef.current.set(scrollKey, bodyRef.current.scrollTop);
    }
  }

  function selectTab(tabId: string) {
    captureScroll();
    markInteracted();
    controller.selectTab(tabId);
    const tab = controller.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return;
    if (tab.payload.kind === "workspace-file") {
      viewer.open(tab.payload);
    } else if (tab.payload.kind === "files-browser") {
      viewer.openBrowse({ q: tab.payload.query ?? undefined });
    } else if (syncTabToUrl) {
      syncTabUrl(tab.payload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
    } else if (viewer.state || viewer.browse) {
      viewer.close();
    }
  }

  useLayoutEffect(() => {
    const top = scrollPositionsRef.current.get(scrollKey ?? "") ?? 0;
    return scheduleTaskPaneScroll(bodyRef.current, top);
  }, [scrollKey]);
  useEffect(() => {
    if (activeTab) return;
    window.requestAnimationFrame(() => {
      bodyRef.current?.querySelector<HTMLInputElement>('input[aria-label="Search tabs and resources…"]')?.focus();
    });
  }, [activeTab]);

  function closeTab(tabId: string) {
    markInteracted();
    if (tabId === "subtasks") subtasksDismissedRef.current = true;
    const closedIndex = controller.tabs.findIndex((candidate) => candidate.id === tabId);
    const tab = closedIndex >= 0 ? controller.tabs[closedIndex] : undefined;
    if (tab?.payload.kind === "task") {
      rightTaskStacksRef.current.delete(tabId);
    }
    if (tab?.payload.kind === "plugin-panel") {
      const panel = pluginPanels.find(panel => taskPluginPanelId(panel) === tabId);
      if (panel) { dismissedPluginPanels.add(pluginPanelKey(panel)); notifyTaskPluginPanelClosed(panel, issue.id); }
    }
    const closingActive = tabId === controller.activeTabId;
    const remaining = closingActive ? controller.tabs.filter((candidate) => candidate.id !== tabId) : null;
    const nextActive = remaining ? (remaining[closedIndex] ?? remaining[closedIndex - 1] ?? null) : null;
    controller.closeTab(tabId);
    if (closingActive) {
      if (syncTabToUrl) {
        if (nextActive?.payload.kind === "workspace-file") {
          viewer.open(nextActive.payload);
        } else if (nextActive?.payload.kind === "files-browser") {
          viewer.openBrowse({ q: nextActive.payload.query ?? undefined });
        } else {
          syncTabUrl(nextActive?.payload ?? null, {
            replace: true,
            clearFileViewerParams: Boolean(viewer.state || viewer.browse),
          });
        }
      } else if (tab?.payload.kind === "workspace-file" || tab?.payload.kind === "files-browser") {
        viewer.close();
      }
    }
  }

  function carryTabsToOpenedTask(event: ReactMouseEvent<HTMLElement>) {
    if (!taskPeekEnabled || coordinatorChat || event.button !== 0 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!anchor || anchor.getAttribute("target") === "_blank" || anchor.hasAttribute("data-side-panel-click")) return;
    const taskRef = parseIssuePathIdFromPath(anchor.getAttribute("href"));
    if (!taskRef || taskRef === issue.id || taskRef === issue.identifier) return;
    carryTaskPanelStateTo(taskRef, { tabs: controller.tabs, activeTabId: controller.activeTabId }, issue);
  }

  function openTaskInPanel(target: TaskPanelPeekTarget) {
    captureScroll();
    markInteracted();
    let openedPayload: TaskSidePanelTabPayload;
    if (coordinatorChat) {
      chatTaskStackRef.current = undefined;
      setChatTaskOpens((count) => count + 1);
      controller.openTab(taskPanelAgentTasksTab());
      openedPayload = {
        kind: "agent-tasks",
        taskRef: target.taskRef,
        taskTitle: target.title ?? null,
        ...(target.hash ? { taskHash: target.hash } : {}),
      };
      controller.updateTab("agent-tasks", {
        payload: openedPayload,
      });
    } else {
      const tab = taskPanelTaskTab(target.taskRef, target.title, target.hash);
      openedPayload = tab.payload;
      if (target.hash) {
        rightTaskStacksRef.current.delete(tab.id);
        setTaskTabHashKeys((previous) => ({ ...previous, [tab.id]: (previous[tab.id] ?? 0) + 1 }));
      }
      controller.openTab(tab);
      if (target.hash) {
        controller.updateTab(tab.id, {
          payload: { kind: "task", taskRef: target.taskRef, hash: target.hash },
        });
      }
    }
    if (syncTabToUrl) {
      syncTabUrlRef.current(openedPayload, {
        replace: false,
        clearFileViewerParams: Boolean(viewer.state || viewer.browse),
      });
    } else if (viewer.state || viewer.browse) {
      viewer.close();
    }
  }
  function showChatTaskList() {
    chatTaskStackRef.current = undefined;
    const payload: TaskSidePanelTabPayload = { kind: "agent-tasks" };
    controller.updateTab("agent-tasks", { payload });
    syncTabUrlRef.current(payload, { replace: false });
  }
  const openTaskInPanelRef = useRef(openTaskInPanel);
  openTaskInPanelRef.current = openTaskInPanel;
  const taskPeek = useMemo<TaskPanelPeek | null>(() => taskPeekEnabled ? {
    open: (target) => openTaskInPanelRef.current(target),
    isOpen: (taskRef) => controller.tabs.some((tab) => tab.id === `task:${taskRef}`),
    currentTaskRefs: [issue.id, ...(issue.identifier ? [issue.identifier] : [])],
    opensOnClick: true,
  } : null, [taskPeekEnabled, controller.tabs, issue.id, issue.identifier]);

  function openDocument(document: Pick<IssueDocument, "key" | "title">) {
    markInteracted();
    const tab = taskPanelDocumentTab(document.key, documentDisplayTitle(document));
    controller.openTab(tab);
    syncTabUrl(tab.payload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
  }

  function openWorkspaceFile(ref: {
    path: string;
    workspace: "auto" | "execution" | "project";
    line?: number | null;
    column?: number | null;
    projectId?: string | null;
    workspaceId?: string | null;
  }) {
    markInteracted();
    const tab = taskPanelWorkspaceFileTab(ref);
    controller.openTab(tab);
    viewer?.open({
      ...ref,
      projectId: ref.projectId ?? null,
      workspaceId: ref.workspaceId ?? null,
      line: ref.line ?? null,
      column: ref.column ?? null,
    }, { fromBrowse: true });
  }

  const documentByKey = useMemo(() => new Map(documents.map((document) => [document.key, document])), [documents]);
  const visualTabs = useMemo<SidePanelTabItem[]>(() => controller.tabs.map((tab) => {
    const document = tab.payload.kind === "issue-document" && (!tab.payload.documentIssueId || tab.payload.documentIssueId === issue.id) ? documentByKey.get(tab.payload.documentKey) : null;
    const browserIndex = browsersQuery.data?.findIndex((browser) => tab.payload.kind === "browser" && (browser.id === tab.payload.browserId || browser.sessionId === tab.payload.browserId)) ?? -1;
    const browserLabel = browserIndex >= 0 && (browsersQuery.data?.length ?? 0) > 1 ? `Browser ${browserIndex + 1}` : null;
    return {
      id: tab.id,
      type: tab.type,
      label: browserLabel ?? (tab.payload.kind === "subtasks" && tasksTab ? "Tasks" : document ? documentDisplayTitle(document) : tab.label),
      ariaLabel: tab.payload.kind === "subtasks" ? taskLabel : tab.ariaLabel,
      closable: true,
      contentMode: tab.contentMode,
      icon: tabIcon(tab),
    };
  }), [controller.tabs, documentByKey, taskCount, taskLabel, tasksTab, browsersQuery.data, issue.id]);

  const launcherSections = useMemo<SidePanelLauncherSection[]>(() => {
    const primary: SidePanelLauncherItem[] = conversationAgentId ? [
      {
        id: "agent-tasks",
        label: "Tasks",
        description: projectId ? "Tasks in this project" : "Tasks this agent worked on",
        icon: <ListChecks />,
        alreadyOpen: controller.tabs.some((tab) => tab.id === "agent-tasks"),
      },
      { id: "artifacts", label: "Artifacts", description: projectId ? "Files in this project" : "Files this agent produced", icon: <Box />, alreadyOpen: controller.tabs.some((tab) => tab.id === "artifacts") },
      { id: "properties", label: "Properties", icon: <SlidersHorizontal />, alreadyOpen: controller.tabs.some((tab) => tab.id === "properties") },
    ] : [
      { id: "properties", label: "Properties", icon: <SlidersHorizontal />, alreadyOpen: controller.tabs.some((tab) => tab.id === "properties") },
      ...(subtasksAvailable ? [{ id: "subtasks", label: taskLabel, description: tasksTab?.hasError ? "Could not load related tasks" : tasksTab ? `${taskCount} ${taskCount === 1 ? "related task" : "related tasks"}` : `${taskCount} total`, icon: <ListTree />, alreadyOpen: controller.tabs.some((tab) => tab.id === "subtasks") }] : []),
      { id: "artifacts", label: "Artifacts", icon: <Box />, alreadyOpen: controller.tabs.some((tab) => tab.id === "artifacts") },
    ];
    for (const [index, browser] of (browsersQuery.data ?? []).entries()) {
      primary.push({ id: `browser:${browser.id}`, label: (browsersQuery.data?.length ?? 0) > 1 ? `Browser ${index + 1}` : "Browser", description: browser.status, icon: <Globe />, alreadyOpen: controller.tabs.some(tab => tab.id === `browser:${browser.id}`) });
    }
    for (const panel of pluginPanels) primary.push({ id: taskPluginPanelId(panel), label: panel.slot.displayName, icon: <AppWindow />, alreadyOpen: controller.tabs.some(tab => tab.id === taskPluginPanelId(panel)) });
    if (fileTabsEnabled) {
      primary.push({ id: "files", label: "Files", icon: <FolderOpen />, shortcut: "G F", alreadyOpen: controller.tabs.some((tab) => tab.id === "files") });
    }
    const documentItems: SidePanelLauncherItem[] = [
      ...(planDocument ? [{
        id: "document:plan",
        label: documentDisplayTitle(planDocument),
        description: `Revision ${planDocument.latestRevisionNumber ?? 1}`,
        icon: <Lightbulb />,
        alreadyOpen: controller.tabs.some((tab) => tab.id === "document:plan"),
      }] : []),
      ...documents
        .filter((document) => document.key !== "plan" && !isArtifactReviewDocumentKey(document.key))
        .sort((left, right) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime())
        .map((document) => ({
          id: `document:${document.key}`,
          label: documentDisplayTitle(document),
          description: `Revision ${document.latestRevisionNumber ?? 1}`,
          icon: <FileText />,
          alreadyOpen: controller.tabs.some((tab) => tab.id === `document:${document.key}`),
        })),
    ];
    const sections: SidePanelLauncherSection[] = [
      { id: "open", label: uiRefresh ? undefined : "Open", items: primary },
    ];
    if (documentItems.length > 0) {
      sections.push({ id: "documents", label: "Task documents", items: documentItems });
    }
    if (fileTabsEnabled) {
      const recentItems = recentFilesQuery.data?.state === "available"
        ? recentFilesQuery.data.items.filter((item) => item.kind === "file").slice(0, 5).map((item) => ({
            id: `recent-file:${item.workspaceId}:${item.relativePath}`,
            label: item.title,
            description: item.displayPath,
            searchText: item.relativePath,
            icon: <FileCode2 />,
          }))
        : [];
      sections.push({
        id: "recent-files",
        label: "Recent workspace files",
        items: recentItems,
        loading: recentFilesQuery.isLoading,
        error: recentFilesView.kind === "error" ? "Recent files are temporarily unavailable." : null,
      });
    }
    return sections;
  }, [pluginPanels, browsersQuery.data, conversationAgentId, projectId, taskCount, taskLabel, tasksTab, controller.tabs, documents, fileTabsEnabled, planDocument, recentFilesQuery.data, recentFilesView.kind, recentFilesQuery.isLoading, subtasksAvailable]);

  function selectLauncherItem(item: SidePanelLauncherItem) {
    captureScroll();
    markInteracted();
    let openedPayload: TaskSidePanelTabPayload | null = null;
    if (item.id.startsWith("browser:")) {
      const tab = taskPanelBrowserTab(item.id.slice(8));
      controller.openTab(tab);
      openedPayload = tab.payload;
    } else if (item.id.startsWith("plugin:")) {
      const panel = pluginPanels.find(panel => taskPluginPanelId(panel) === item.id);
      if (panel) {
        dismissedPluginPanels.delete(pluginPanelKey(panel));
        const tab = taskPanelPluginTab(panel);
        controller.openTab(tab);
        openedPayload = tab.payload;
      }
    } else if (item.id.startsWith("task:")) {
      const tab = taskPanelTaskTab(item.id.slice("task:".length), item.label);
      controller.openTab(tab);
      openedPayload = tab.payload;
    } else if (item.id === "properties") {
      const tab = taskPanelPropertiesTab();
      controller.openTab(tab);
      openedPayload = tab.payload;
    } else if (item.id === "subtasks") {
      subtasksDismissedRef.current = false;
      controller.resetTabs({
        tabs: insertSubtasksAfterProperties(controller.tabs),
        activeTabId: "subtasks",
      });
      openedPayload = { kind: "subtasks" };
    } else if (item.id === "artifacts") {
      const tab = taskPanelArtifactsTab();
      controller.openTab(tab);
      openedPayload = tab.payload;
    } else if (item.id === "agent-tasks") {
      const tab = taskPanelAgentTasksTab();
      controller.openTab(tab);
      openedPayload = tab.payload;
    } else if (item.id === "files") {
      controller.openTab(taskPanelFilesTab());
      viewer.openBrowse();
    } else if (item.id.startsWith("document:")) {
      const key = item.id.slice("document:".length);
      const tab = taskPanelDocumentTab(key, item.label);
      controller.openTab(tab);
      openedPayload = tab.payload;
    } else if (item.id.startsWith("recent-file:") && recentFilesQuery.data?.state === "available") {
      const recent = recentFilesQuery.data.items.find((candidate) =>
        item.id === `recent-file:${candidate.workspaceId}:${candidate.relativePath}`,
      );
      if (recent?.kind === "file") {
        openWorkspaceFile({
          path: recent.relativePath,
          workspace: selectorForWorkspaceKind(recent.workspaceKind),
          projectId: recent.projectId ?? null,
          workspaceId: recent.workspaceId,
        });
      }
    }
    if (openedPayload) {
      syncTabUrl(openedPayload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
    }
  }

  const launcherControl = (
    <SidePanelLauncher
      streamlined={uiRefresh}
      sections={launcherSections}
      onSelect={selectLauncherItem}
      presentation="popover"
      open={launcherOpen}
      onOpenChange={setLauncherOpen}
      trigger={(
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className={cn(
            "shrink-0 text-muted-foreground hover:text-foreground focus-visible:text-foreground",
            mobile
              ? "size-(--sz-44px) rounded-md"
              : streamlinedTabs
              ? "h-(--side-panel-tab-height) w-(--side-panel-tab-height) rounded-md"
              : "h-(--side-panel-tab-height) w-(--side-panel-tab-height) rounded-(--side-panel-control-radius)",
          )}
          aria-label="Open a new tab"
        >
          <Plus aria-hidden />
        </Button>
      )}
    />
  );
  const tabStrip = mobile ? (
    <SidePanelMobileTabs
      tabs={visualTabs}
      activeTabId={controller.activeTabId}
      onActiveTabChange={selectTab}
      onCloseTab={closeTab}
      addControl={launcherControl}
    />
  ) : (
    <SidePanelTabs
      tabs={visualTabs}
      activeTabId={controller.activeTabId}
      onActiveTabChange={selectTab}
      onCloseTab={closeTab}
      onReorderTabs={(ordered) => {
        markInteracted();
        controller.reorderTabs(ordered);
      }}
      addControl={launcherControl}
      appearance={streamlinedTabs ? "streamlined-task" : "default"}
    />
  );

  let content: ReactNode;
  if (!activeTab) {
    content = <SidePanelLauncher streamlined={uiRefresh} sections={launcherSections} onSelect={selectLauncherItem} />;
  } else if (activeTab.payload.kind === "browser") {
    content = null; // Mounted below independently of the selected tab.
  } else if (activeTab.payload.kind === "plugin-panel") {
    const panel = pluginPanels.find(panel => taskPluginPanelId(panel) === activeTab.id);
    content = panel && visible ? (
      <PluginSlotMount key={taskPluginPanelId(panel)} slot={panel.slot} context={{ companyId: issue.companyId, projectId: issue.projectId, entityId: panel.entityId, entityType: "agent" }} />
    ) : null;
  } else if (activeTab.payload.kind === "properties") {
    content = (
      <IssueProperties
        issue={issue}
        childIssues={childIssues}
        issueLinkState={issueLinkState}
        onAddSubIssue={onAddSubIssue}
        onUpdate={onUpdate}
        onFocusExecutionDecision={onFocusExecutionDecision}
        inline={inline}
        hasActiveRun={hasActiveRun}
        externalObjects={externalObjects}
        externalObjectsLoading={externalObjectsLoading}
        externalObjectsError={externalObjectsError}
        onRetryExternalObjects={onRetryExternalObjects}
        onCheckMonitorNow={onCheckMonitorNow}
        checkingMonitorNow={checkingMonitorNow}
        sidePanelContentOnly
      />
    );
  } else if (activeTab.payload.kind === "subtasks") {
    content = tasksTab?.content ?? (
      <TaskDetailSubtasksPanel
        items={childIssues}
        onAddSubtask={onAddSubIssue}
        issueLinkState={issueLinkState}
      />
    );
  } else if (activeTab.payload.kind === "agent-tasks") {
    content = conversationAgentId ? (
      coordinatorWorkspaceEnabled
        ? <>
            <div
              hidden={activeChatTask !== null}
              className={chatTaskOpens > 0 && !activeChatTask ? "chat-tasks-list-return" : undefined}
            >
              {projectId ? (
                <CoordinatorProjectTasksPanel
                  companyId={issue.companyId}
                  projectId={projectId}
                  conversationIssueId={issue.id}
                />
              ) : (
                <CoordinatorConversationTasksPanel
                  companyId={issue.companyId}
                  conversationIssueId={issue.id}
                />
              )}
            </div>
            {activeChatTask ? (
              <div
                key={`${activeChatTask.taskRef}:${chatTaskOpens}`}
                className="chat-tasks-detail-enter h-full min-h-0"
              >
                <RightTaskPanel
                  taskRef={activeChatTask.taskRef}
                  initialTitle={activeChatTask.title}
                  initialHash={activeChatTask.hash}
                  initialHashKey={chatTaskOpens}
                  initialStack={chatTaskStackRef.current}
                  onStackChange={(nextStack) => {
                    chatTaskStackRef.current = nextStack;
                  }}
                  centerTaskRefs={[issue.id, ...(issue.identifier ? [issue.identifier] : [])]}
                  parentCrumb={{ label: "Tasks", onSelect: showChatTaskList }}
                  opensTasksOnClick
                  onClose={showChatTaskList}
                />
              </div>
            ) : null}
          </>
        : (
            <AgentTasksPanel
              companyId={issue.companyId}
              agentId={conversationAgentId}
              projectId={projectId}
              excludeIssueId={issue.id}
            />
          )
    ) : null;
  } else if (activeTab.payload.kind === "artifacts" && conversationAgentId) {
    content = (
      <ChatArtifactsPanel
        companyId={issue.companyId}
        agentId={conversationAgentId}
        projectId={projectId}
        conversationIssue={issue}
        documentEditor={documentEditor}
        onOpenDocumentInTab={(doc) => {
          markInteracted();
          controller.openTab(
            taskPanelDocumentTab(
              doc.documentKey,
              doc.title,
              undefined,
              doc.issueId === issue.id ? undefined : doc.issueId,
            ),
          );
          if (viewer.state || viewer.browse) viewer.close();
        }}
      />
    );
  } else if (activeTab.payload.kind === "artifacts") {
    content = <TextAttachmentContext.Provider value={(id, title) => {
      markInteracted();
      const tab = taskPanelAttachmentTab(id, title);
      controller.openTab(tab);
      if (syncTabToUrl) {
        syncTabUrl(tab.payload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
      } else if (viewer.state || viewer.browse) {
        viewer.close();
      }
    }}><IssuePropertiesArtifactsTab issue={issue} documentEditor={documentEditor ?? {}} onOpenDocument={openDocument} uploadState={artifactUploads} /></TextAttachmentContext.Provider>;
  } else if (activeTab.payload.kind === "issue-document") {
    const { documentKey, revisionId, revisionNumber, documentIssueId } = activeTab.payload;
    const sourceTask = documentIssueId ?? issue.identifier ?? issue.id;
    const fromThisChat = Boolean(issue.conversationAgentId) && (!documentIssueId || documentIssueId === issue.id);
    const documentBody = documentKey === "plan" && !revisionId && revisionNumber == null && !documentIssueId ? (
      <IssuePropertiesPlansTab
        issue={issue}
        inline={inline}
        agentMap={documentEditor?.agentMap}
        userProfileMap={documentEditor?.userProfileMap}
        mentions={documentEditor?.mentions}
        documents={documents}
        onOpenDocument={openDocument}
      />
    ) : (
      <TaskDocumentPanel
        key={`${documentIssueId ?? issue.id}:${documentKey}:${revisionId ?? revisionNumber ?? "latest"}`}
        companyId={issue.companyId}
        issueId={documentIssueId ?? issue.id}
        documentKey={documentKey}
        revisionId={revisionId}
        revisionNumber={revisionNumber}
        documentIssueId={documentIssueId}
        currentIssueId={issue.id}
        initialDocument={!documentIssueId || documentIssueId === issue.id ? fullDocumentByKey.get(documentKey) : undefined}
        agentMap={documentEditor?.agentMap}
        userProfileMap={documentEditor?.userProfileMap}
        mentions={documentEditor?.mentions}
        documents={documents}
        onOpenDocument={openDocument}
        onDocumentDeleted={(key) => controller.closeTab(taskPanelDocumentTab(key, key).id)}
      />
    );
    content = showDocumentSourceTask && !fromThisChat ? (
      <div className="flex flex-col gap-4">
        <TaskDocumentSourceLink taskRef={sourceTask} />
        {documentBody}
      </div>
    ) : documentBody;
  } else if (activeTab.payload.kind === "attachment") {
    content = <TaskAttachmentPanel key={activeTab.payload.attachmentId} issueId={issue.id} attachmentId={activeTab.payload.attachmentId} />;
  } else if (activeTab.payload.kind === "task") {
    content = (
      <RightTaskPanel
        key={activeTab.id}
        taskRef={activeTab.payload.taskRef}
        initialTitle={activeTab.label}
        initialHash={activeTab.payload.hash ?? null}
        initialHashKey={taskTabHashKeys[activeTab.id] ?? 0}
        initialStack={rightTaskStacksRef.current.get(activeTab.id)}
        onStackChange={(nextStack) => {
          rightTaskStacksRef.current.set(activeTab.id, nextStack);
        }}
        centerTaskRefs={[issue.id, ...(issue.identifier ? [issue.identifier] : [])]}
        onClose={() => {
          closeTab(activeTab.id);
        }}
      />
    );
  } else if (activeTab.payload.kind === "record") {
    content = <TaskRecordPanel key={activeTab.payload.recordId} companyId={issue.companyId} recordId={activeTab.payload.recordId} />;
  } else if (activeTab.payload.kind === "skill") {
    content = <TaskSkillPanel companyId={issue.companyId} skillId={activeTab.payload.skillId} />;
  } else if (activeTab.payload.kind === "files-browser") {
    content = (
      <WorkspaceFileBrowser
        issueId={issue.id}
        companyId={issue.companyId}
        onOpen={openWorkspaceFile}
        onBrowseStateChange={(next) => {
          controller.updateTab(activeTab.id, {
            payload: {
              kind: "files-browser",
              query: next.q,
              folderPath: next.folderPath,
              projectId: next.projectId,
              workspaceId: next.workspaceId,
            },
          });
          viewer.updateBrowseState(next);
        }}
        initialQuery={activeTab.payload.query}
        initialFolderPath={activeTab.payload.folderPath}
        initialProjectId={activeTab.payload.projectId}
        initialWorkspaceId={activeTab.payload.workspaceId}
        active
        className="h-full min-h-0 p-3"
      />
    );
  } else {
    const filePayload = activeTab.payload;
    content = (
      <TaskWorkspaceFilePanel
        issueId={issue.id}
        payload={filePayload}
        onFallbackToProject={filePayload.workspace !== "project" && !filePayload.projectId && !filePayload.workspaceId
          ? () => openWorkspaceFile({ ...filePayload, workspace: "project" })
          : undefined}
      />
    );
  }

  const contentMode =
    activeChatTask ||
    activeTab?.payload.kind === "task" ||
    (activeTab?.payload.kind === "artifacts" && Boolean(conversationAgentId))
      ? "full-bleed"
      : activeTab?.contentMode ?? "full-bleed";
  const header = <>{tabStrip}{hasArtifactUploadSlot ? (
    // Keep the header footprint stable when selection changes. Hidden controls
    // retain their space but cannot receive focus or open the file picker.
    <div
      data-artifact-upload-slot
      className={cn("shrink-0", !canUploadArtifacts && "invisible")}
      aria-hidden={!canUploadArtifacts}
      inert={!canUploadArtifacts}
    >
      <ArtifactUploadButton onUpload={artifactUploads.upload} />
    </div>
  ) : null}</>;
  return (
    <ArtifactDropzone enabled={canUploadArtifacts} target={paneHeaderSlot?.closest<HTMLElement>("[data-presentation]")} onUpload={artifactUploads.upload}>
    <div className="flex h-full min-h-0 flex-col">
      <span className="sr-only" role="status" aria-live="polite">{artifactUploads.announcement}</span>
      {paneHeaderSlot ? createPortal(header, paneHeaderSlot) : (
        <div className="flex h-(--side-panel-header-height) shrink-0 items-center gap-1 border-b border-border px-2">
          {header}
          {onRequestClose ? (
            mobile ? (
              <Button variant="ghost" size="icon" className="size-(--sz-44px) shrink-0" aria-label="Close side panel" onClick={onRequestClose}>
                <X aria-hidden />
              </Button>
            ) : <SidePanelToggleButton open onToggle={onRequestClose} />
          ) : null}
        </div>
      )}
      <div
        ref={bodyRef}
        data-side-panel-content-viewport="true"
        onScroll={handleScroll}
        onClickCapture={carryTabsToOpenedTask}
        role={activeTab ? "tabpanel" : undefined}
        id={activeTab ? `side-panel-content-${activeTab.id}` : undefined}
        aria-labelledby={activeTab ? `side-panel-tab-${activeTab.id}` : undefined}
        className={cn(
          "min-h-0 flex-1",
          contentMode === "full-bleed" ? "overflow-hidden" : "overflow-auto",
          contentMode !== "full-bleed" && "scrollbar-while-scrolling",
          contentMode === "padded" && "p-4",
        )}
      >
        {controller.tabs.map(tab => tab.payload.kind === "browser" ? (
          <div key={tab.id} hidden={tab.id !== controller.activeTabId} className={cn("h-full min-h-0", tab.id !== controller.activeTabId && "hidden")}>
            <TaskBrowserPanel active={tab.id === controller.activeTabId} issueId={issue.id} browser={browsersQuery.data?.find(b => tab.payload.kind === "browser" && (b.id === tab.payload.browserId || b.sessionId === tab.payload.browserId))} accessError={browsersQuery.isError} onOpenActiveBrowser={newestLiveBrowser ? () => {
              markInteracted();
              const nextTab = taskPanelBrowserTab(newestLiveBrowser.id);
              controller.openTab(nextTab);
              syncTabUrl(nextTab.payload, { replace: false, clearFileViewerParams: Boolean(viewer.state || viewer.browse) });
            } : undefined} />
          </div>
        ) : null)}
        <TaskPanelPeekContext.Provider value={taskPeek}>
          {contentMode === "prose" ? (
            <div data-side-panel-prose-content="true" className="mx-auto w-full max-w-4xl px-6 py-4 has-[.document-editor]:max-w-none">
              {content}
            </div>
          ) : content}
        </TaskPanelPeekContext.Provider>
      </div>
    </div>
    </ArtifactDropzone>
  );
}

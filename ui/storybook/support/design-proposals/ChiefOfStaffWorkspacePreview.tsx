import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import {
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  FileText,
  ListTodo,
  Plus,
} from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { CommandPalette } from "@/components/CommandPalette";
import { CoordinatorChatPendingQuestion, useCoordinatorChatPendingQuestions } from "@/components/coordinator/CoordinatorChatPendingQuestions";
import { CoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { DesignPageShell } from "@/components/DesignPageShell";
import { DesignSidebar } from "@/components/DesignSidebar";
import { NewIssueDialog } from "@/components/NewIssueDialog";
import {
  SidePanelLauncher,
  SidePanelTabs,
  SidePanelToggleButton,
  SidePanelWindowControls,
  useSidePanelTabs,
  type SidePanelLauncherSection,
  type SidePanelTabItem,
  type SidePanelTabRecord,
} from "@/components/side-panel";
import { StatusIcon } from "@/components/StatusIcon";
import { TaskChatBubble, TaskTranscriptAgents } from "@/components/task-chat/TaskChatBubble";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useDialogActions } from "@/context/DialogContext";
import { queryKeys } from "@/lib/queryKeys";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { cn } from "@/lib/utils";
import { installFixtureApi } from "../capability-gaps/api";
import { DesignProposalAccess } from "./DesignProposalAccess";
import {
  ContextPanel,
  DocumentDetailPanel,
  FilesPanel,
  TaskAssigneeInline,
  TaskDetailPanel,
  TasksPanel,
  TeamPanel,
  isActiveStatus,
  type TaskStatusFilter,
} from "./ChiefOfStaffWorkspacePanels";
import {
  BLOCKED_DECISION_INTERACTION_ID,
  BLOCKED_SUBTASK_ID,
  CHIEF_OF_STAFF_CONVERSATION_ID,
  INITIAL_PROJECT_INSTRUCTIONS,
  chiefOfStaffAgent,
  createDelegatedTaskRecord,
  createInitialDelegatedTasks,
  createInitialMessages,
  getTaskAssigneeLabel,
  workspaceAgentMap,
  workspaceAgents,
  workspaceDocuments,
  workspacePendingDecisionAttention,
  workspacePendingDecisionInteraction,
  type DelegatedTaskRecord,
  type WorkspaceMessage,
} from "./chief-of-staff-workspace-data";

export type WorkspaceTabId = "tasks" | "context" | "files" | "team";

type WorkspacePanelPayload =
  | { kind: "tasks" }
  | { kind: "context" }
  | { kind: "files" }
  | { kind: "team" }
  | { kind: "task"; taskId: string }
  | { kind: "document"; documentId: string };

export interface ChiefOfStaffWorkspacePreviewProps {
  initialPanelOpen?: boolean;
  initialActiveTab?: WorkspaceTabId;
  needsAttention?: boolean;
  storageKeySuffix?: string;
}

const BUILTIN_TABS: Record<WorkspaceTabId, SidePanelTabRecord<WorkspacePanelPayload>> = {
  tasks: { id: "tasks", type: "tasks", label: "Tasks", closable: true, payload: { kind: "tasks" } },
  context: { id: "context", type: "context", label: "Context", closable: true, payload: { kind: "context" } },
  files: { id: "files", type: "files", label: "Files", closable: true, payload: { kind: "files" } },
  team: { id: "team", type: "team", label: "Team", closable: true, payload: { kind: "team" } },
};

const DEFAULT_TABS: SidePanelTabRecord<WorkspacePanelPayload>[] = [
  BUILTIN_TABS.tasks,
  BUILTIN_TABS.context,
  BUILTIN_TABS.files,
];

const VALID_ISSUE_STATUSES = new Set<Issue["status"]>([
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "blocked",
  "cancelled",
]);

const VALID_ISSUE_PRIORITIES = new Set<Issue["priority"]>(["critical", "high", "medium", "low"]);

function installChiefOfStaffWorkspaceFixtures({
  needsAttention = false,
  getTasks,
  onTaskCreated,
}: {
  needsAttention?: boolean;
  getTasks: () => DelegatedTaskRecord[];
  onTaskCreated: (record: DelegatedTaskRecord) => void;
}) {
  let interaction = { ...workspacePendingDecisionInteraction };

  return installFixtureApi([
    {
      path: "/api/workspace-preferences/me",
      read: () => ({
        userId: "user-board",
        coordinatorWorkspaceEnabled: true,
        updatedAt: new Date("2026-10-27T15:30:00.000Z").toISOString(),
      }),
    },
    {
      path: `/api/issues/${CHIEF_OF_STAFF_CONVERSATION_ID}/pending-questions`,
      read: () => (needsAttention && interaction.status === "pending" ? [workspacePendingDecisionAttention] : []),
    },
    {
      path: `/api/issues/${BLOCKED_SUBTASK_ID}/interactions`,
      read: () => (needsAttention ? [interaction] : []),
    },
    {
      path: `/api/issues/${BLOCKED_SUBTASK_ID}/interactions/${BLOCKED_DECISION_INTERACTION_ID}/respond`,
      method: "POST",
      read: ({ body }) => {
        interaction = {
          ...interaction,
          status: "answered",
          resolvedAt: new Date("2026-10-27T15:32:00.000Z"),
          result: {
            version: 1,
            answers: body.answers as NonNullable<typeof interaction.result>["answers"],
          },
        };
        return interaction;
      },
    },
    {
      path: /\/api\/companies\/[^/]+\/issues$/,
      method: "GET",
      read: ({ url }) => {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        return getTasks()
          .map((record) => record.issue)
          .filter((issue) => `${issue.identifier ?? ""} ${issue.title}`.toLowerCase().includes(q));
      },
    },
    {
      path: /\/api\/companies\/[^/]+\/issues$/,
      method: "POST",
      read: ({ body }) => {
        const currentTasks = getTasks();
        const nextNumber =
          currentTasks.reduce((highest, record) => Math.max(highest, record.issue.issueNumber ?? 500), 511) + 1;
        const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
        const rawDescription = typeof body.description === "string" ? body.description.trim() : "";
        const derivedTitle =
          rawTitle ||
          rawDescription
            .split(/\r?\n/)
            .map((line) => line.replace(/^#+\s*/, "").trim())
            .find(Boolean)
            ?.slice(0, 80) ||
          "Untitled delegated task";
        const rawStatus =
          typeof body.status === "string" && VALID_ISSUE_STATUSES.has(body.status as Issue["status"])
            ? (body.status as Issue["status"])
            : "todo";
        const rawPriority =
          typeof body.priority === "string" && VALID_ISSUE_PRIORITIES.has(body.priority as Issue["priority"])
            ? (body.priority as Issue["priority"])
            : "medium";
        const assigneeAgentId = typeof body.assigneeAgentId === "string" ? body.assigneeAgentId : null;
        const assigneeUserId = typeof body.assigneeUserId === "string" ? body.assigneeUserId : null;
        const parentId = typeof body.parentId === "string" ? body.parentId : null;

        const record = createDelegatedTaskRecord({
          number: nextNumber,
          title: derivedTitle,
          description: rawDescription || null,
          status: rawStatus,
          priority: rawPriority,
          assigneeAgentId,
          assigneeUserId,
          parentId,
        });
        onTaskCreated(record);
        return Response.json(record.issue, { status: 201 });
      },
    },
    {
      path: "/api/sidebar-preferences/me",
      method: "GET",
      read: () => ({ orderedIds: [], updatedAt: null }),
    },
    {
      path: /\/api\/companies\/[^/]+\/sidebar-preferences\/me$/,
      method: "GET",
      read: () => ({ orderedIds: [], updatedAt: null }),
    },
    {
      path: /\/api\/companies\/[^/]+\/agents$/,
      method: "GET",
      read: () => workspaceAgents,
    },
    {
      path: /\/api\/companies\/[^/]+\/skills$/,
      method: "GET",
      read: () => [],
    },
    {
      path: /\/api\/companies\/[^/]+\/routines$/,
      method: "GET",
      read: () => [],
    },
  ]);
}

function DelegatedTaskReferenceRow({
  record,
  subtaskStats,
  selected,
  onInspect,
}: {
  record: DelegatedTaskRecord;
  subtaskStats: { total: number; done: number };
  selected: boolean;
  onInspect: (taskId: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onInspect(record.issue.id)}
      data-testid={`chat-task-ref-${record.issue.identifier}`}
      className={cn(
        "group flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected
          ? "border-ring bg-muted text-foreground"
          : "border-border bg-card text-foreground hover:bg-muted/60",
      )}
    >
      <StatusIcon {...taskStatusIconProps(record.issue)} size="md" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{record.issue.identifier}</span>
          <span className="truncate text-sm text-foreground">{record.issue.title}</span>
        </span>
      </span>
      {subtaskStats.total > 0 ? (
        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
          {subtaskStats.done}/{subtaskStats.total}
        </span>
      ) : null}
      <span className="hidden shrink-0 items-center gap-1.5 sm:inline-flex">
        <TaskAssigneeInline record={record} className="text-xs text-muted-foreground" />
      </span>
      <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden />
    </button>
  );
}

function ChiefOfStaffWorkspaceContent({
  initialPanelOpen = true,
  initialActiveTab = "tasks",
  needsAttention = false,
  storageKeySuffix = "default",
}: ChiefOfStaffWorkspacePreviewProps) {
  const queryClient = useQueryClient();
  const { openNewIssue } = useDialogActions();
  const [panelOpen, setPanelOpen] = useState(initialPanelOpen);
  const [maximized, setMaximized] = useState(false);
  const [tasks, setTasks] = useState<DelegatedTaskRecord[]>(() => createInitialDelegatedTasks(needsAttention));
  const [messages, setMessages] = useState<WorkspaceMessage[]>(() => createInitialMessages(needsAttention));
  const [instructions, setInstructions] = useState(INITIAL_PROJECT_INSTRUCTIONS);
  const [taskFilter, setTaskFilter] = useState<TaskStatusFilter>("all");
  const [taskSearch, setTaskSearch] = useState("");
  const [collapsedParents, setCollapsedParents] = useState<Set<string>>(() => new Set());
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(needsAttention ? BLOCKED_SUBTASK_ID : null);
  const [draft, setDraft] = useState("");
  const [decisionResolved, setDecisionResolved] = useState(false);
  const sawPendingQuestionRef = useRef(false);
  const panelToggleRef = useRef<HTMLSpanElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const threadRootRef = useRef<HTMLDivElement>(null);
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const [fixturesReady, setFixturesReady] = useState(false);

  const handleTaskCreated = useRef((record: DelegatedTaskRecord) => {
    setTasks((previous) => [...previous, record]);
    if (record.issue.parentId) {
      setCollapsedParents((previous) => {
        if (!previous.has(record.issue.parentId!)) return previous;
        const next = new Set(previous);
        next.delete(record.issue.parentId!);
        return next;
      });
    }
  });

  useLayoutEffect(() => {
    const installed = installChiefOfStaffWorkspaceFixtures({
      needsAttention,
      getTasks: () => tasksRef.current,
      onTaskCreated: (record) => handleTaskCreated.current(record),
    });
    queryClient.removeQueries({ queryKey: ["issues", "pending-questions", CHIEF_OF_STAFF_CONVERSATION_ID] });
    queryClient.removeQueries({ queryKey: queryKeys.issues.interactions(BLOCKED_SUBTASK_ID) });
    setFixturesReady(true);
    return () => {
      installed.cleanup();
      queryClient.removeQueries({ queryKey: ["issues", "pending-questions", CHIEF_OF_STAFF_CONVERSATION_ID] });
      queryClient.removeQueries({ queryKey: queryKeys.issues.interactions(BLOCKED_SUBTASK_ID) });
    };
  }, [needsAttention, queryClient]);

  const pendingQuestions = useCoordinatorChatPendingQuestions(
    CHIEF_OF_STAFF_CONVERSATION_ID,
    needsAttention && fixturesReady,
  );

  useEffect(() => {
    if (!needsAttention || pendingQuestions.questions.length === 0) return;
    const scroller = threadRootRef.current?.closest<HTMLElement>("#design-page-content");
    const pendingNode = threadRootRef.current?.querySelector<HTMLElement>('[data-testid="cos-pending-decision"]');
    if (!scroller) return;
    const scrollToBottom = () => {
      scroller.scrollTop = scroller.scrollHeight;
    };
    scrollToBottom();
    if (!pendingNode || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(scrollToBottom);
    observer.observe(pendingNode);
    return () => observer.disconnect();
  }, [needsAttention, pendingQuestions.questions.length]);

  useEffect(() => {
    if (!needsAttention) return;
    if (pendingQuestions.questions.length > 0) {
      sawPendingQuestionRef.current = true;
      return;
    }
    if (sawPendingQuestionRef.current && pendingQuestions.isSuccess && !decisionResolved) {
      setDecisionResolved(true);
      setTasks((previous) =>
        previous.map((record) =>
          record.issue.id === BLOCKED_SUBTASK_ID || record.issue.id === "cos-task-505"
            ? {
                ...record,
                issue: { ...record.issue, status: "in_progress" },
                blockedReason: undefined,
                latestUpdate: "Decision confirmed in Chief of Staff chat; QAChecker resumed expired-grant verification.",
              }
            : record,
        ),
      );
      setMessages((previous) => [
        ...previous,
        {
          item: {
            id: "cos-msg-decision-resolved",
            kind: "message",
            author: "agent",
            authorName: chiefOfStaffAgent.name,
            agent: chiefOfStaffAgent,
            text: "Policy confirmed and relayed to **QAChecker**. `PAP-507` is unblocked and back **In progress**—I'll report back once expired-grant verification finishes.",
            createdAtIso: new Date("2026-10-27T15:32:00.000Z").toISOString(),
          },
          referencedTaskIds: [BLOCKED_SUBTASK_ID],
        },
      ]);
    }
  }, [needsAttention, pendingQuestions.questions.length, pendingQuestions.isSuccess, decisionResolved]);

  const initialTabs = useMemo(
    () => (initialActiveTab === "team" ? [...DEFAULT_TABS, BUILTIN_TABS.team] : DEFAULT_TABS),
    [initialActiveTab],
  );

  const controller = useSidePanelTabs<WorkspacePanelPayload>({
    initialState: {
      tabs: initialTabs,
      activeTabId: initialActiveTab,
    },
  });

  const activeTab = controller.tabs.find((tab) => tab.id === controller.activeTabId) ?? null;

  const taskMap = useMemo(() => new Map(tasks.map((record) => [record.issue.id, record])), [tasks]);

  const subtaskStatsByParent = useMemo(() => {
    const stats = new Map<string, { total: number; done: number }>();
    for (const record of tasks) {
      if (!record.issue.parentId) continue;
      const current = stats.get(record.issue.parentId) ?? { total: 0, done: 0 };
      current.total += 1;
      if (record.issue.status === "done") current.done += 1;
      stats.set(record.issue.parentId, current);
    }
    return stats;
  }, [tasks]);

  const activeCount = useMemo(() => tasks.filter((record) => isActiveStatus(record.issue.status)).length, [tasks]);
  const blockedCount = useMemo(() => tasks.filter((record) => record.issue.status === "blocked").length, [tasks]);
  const recentRootTasks = useMemo(() => tasks.filter((record) => !record.issue.parentId).map((record) => record.issue), [tasks]);

  const openBuiltinTab = (tabId: WorkspaceTabId) => {
    setPanelOpen(true);
    controller.openTab(BUILTIN_TABS[tabId]);
  };

  const openTaskTab = (taskId: string) => {
    const record = taskMap.get(taskId);
    if (!record) return;
    setSelectedTaskId(taskId);
    setPanelOpen(true);
    controller.openTab({
      id: `task:${record.issue.id}`,
      type: "task",
      label: record.issue.identifier ?? "Task",
      ariaLabel: `${record.issue.identifier ?? "Task"}: ${record.issue.title}`,
      closable: true,
      payload: { kind: "task", taskId: record.issue.id },
    });
  };

  const openDocumentTab = (documentId: string) => {
    const doc = workspaceDocuments.find((candidate) => candidate.id === documentId);
    if (!doc) return;
    setPanelOpen(true);
    controller.openTab({
      id: `doc:${doc.id}`,
      type: "document",
      label: doc.title,
      closable: true,
      payload: { kind: "document", documentId: doc.id },
    });
  };

  const closePanel = () => {
    setPanelOpen(false);
    setMaximized(false);
    requestAnimationFrame(() => panelToggleRef.current?.querySelector("button")?.focus());
  };

  const handleFilterChange = (next: TaskStatusFilter) => {
    setTaskFilter(next);
    if (next !== "all") setCollapsedParents(new Set());
  };

  const handleSearchQueryChange = (next: string) => {
    setTaskSearch(next);
    if (next.trim()) setCollapsedParents(new Set());
  };

  const handleToggleParent = (parentId: string) => {
    setCollapsedParents((previous) => {
      const next = new Set(previous);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  const handleStatusChange = (taskId: string, nextStatus: Issue["status"]) => {
    setTasks((previous) =>
      previous.map((record) =>
        record.issue.id === taskId ? { ...record, issue: { ...record.issue, status: nextStatus } } : record,
      ),
    );
  };

  const focusComposerWithPrompt = (prompt: string) => {
    setDraft(prompt);
    setMaximized(false);
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  const sendMessage = () => {
    const text = draft.trim();
    if (!text) return;
    const nowIso = new Date("2026-10-27T15:35:00.000Z").toISOString();
    const userMessageId = `cos-user-${Date.now()}`;
    const replyMessageId = `cos-reply-${Date.now() + 1}`;
    const replyText =
      blockedCount > 0
        ? `Got it—I noted your direction ("${text}") and queued an update for the team. Once the pending decision on \`PAP-507\` is confirmed, **QAChecker** and **CodexCoder** will run the remaining checks in parallel.`
        : `Got it—I passed that direction along to the team. **CodexCoder** is wrapping \`PAP-502\` while **Mina Design** has \`PAP-503\` ready in review. You can inspect any subtask in the **Tasks** tab on the right.`;

    setMessages((previous) => [
      ...previous,
      {
        item: {
          id: userMessageId,
          kind: "message",
          author: "human",
          authorName: "Riley Board",
          isCurrentUser: true,
          text,
          createdAtIso: nowIso,
        },
      },
      {
        item: {
          id: replyMessageId,
          kind: "message",
          author: "agent",
          authorName: chiefOfStaffAgent.name,
          agent: chiefOfStaffAgent,
          text: replyText,
          createdAtIso: nowIso,
        },
        referencedTaskIds: blockedCount > 0 ? [BLOCKED_SUBTASK_ID] : ["cos-task-502", "cos-task-503"],
      },
    ]);
    setDraft("");
  };

  const handleComposerSubmit = (event: FormEvent) => {
    event.preventDefault();
    sendMessage();
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  };

  const projectedTabs: SidePanelTabItem[] = useMemo(() => {
    return controller.tabs.map((tab) => {
      if (tab.payload.kind === "task") {
        const record = taskMap.get(tab.payload.taskId);
        return {
          ...tab,
          icon: record ? <StatusIcon {...taskStatusIconProps(record.issue)} size="sm" /> : <ListTodo aria-hidden />,
        };
      }
      if (tab.payload.kind === "document") {
        return { ...tab, icon: <FileText aria-hidden /> };
      }
      return tab;
    });
  }, [controller.tabs, taskMap]);

  const launcherSections: SidePanelLauncherSection[] = useMemo(() => {
    const openIds = new Set(controller.tabs.map((tab) => tab.id));
    return [
      {
        id: "workspace-tabs",
        label: "Workspace panels",
        items: (["tasks", "context", "files", "team"] as WorkspaceTabId[]).map((tabId) => ({
          id: tabId,
          label: BUILTIN_TABS[tabId].label,
          description:
            tabId === "tasks"
              ? `${tasks.length} delegated tasks and subtasks`
              : tabId === "context"
                ? "Standing instructions and team roster"
                : tabId === "files"
                  ? `${workspaceDocuments.length} shared briefs and specs`
                  : "Tasks grouped by assigned specialist agent",
          alreadyOpen: openIds.has(tabId),
        })),
      },
      {
        id: "delegated-tasks",
        label: "Delegated tasks",
        items: tasks.slice(0, 6).map((record) => ({
          id: `task:${record.issue.id}`,
          label: `${record.issue.identifier} · ${record.issue.title}`,
          description: getTaskAssigneeLabel(record),
          icon: <StatusIcon {...taskStatusIconProps(record.issue)} size="sm" />,
          alreadyOpen: openIds.has(`task:${record.issue.id}`),
        })),
      },
      {
        id: "project-files",
        label: "Project files",
        items: workspaceDocuments.map((doc) => ({
          id: `doc:${doc.id}`,
          label: doc.title,
          description: `${doc.category} · ${doc.filename}`,
          icon: <FileText className="size-3.5" aria-hidden />,
          alreadyOpen: openIds.has(`doc:${doc.id}`),
        })),
      },
    ];
  }, [controller.tabs, tasks]);

  const handleLauncherSelect = ({ id }: { id: string }) => {
    if (id === "tasks" || id === "context" || id === "files" || id === "team") {
      openBuiltinTab(id);
      return;
    }
    if (id.startsWith("task:")) {
      openTaskTab(id.slice("task:".length));
      return;
    }
    if (id.startsWith("doc:")) {
      openDocumentTab(id.slice("doc:".length));
    }
  };

  const renderActivePanel = () => {
    if (!activeTab) {
      return <SidePanelLauncher sections={launcherSections} onSelect={handleLauncherSelect} />;
    }

    let body: ReactNode = null;
    switch (activeTab.payload.kind) {
      case "tasks":
        body = (
          <TasksPanel
            tasks={tasks}
            selectedTaskId={selectedTaskId}
            filter={taskFilter}
            onFilterChange={handleFilterChange}
            searchQuery={taskSearch}
            onSearchQueryChange={handleSearchQueryChange}
            collapsedParents={collapsedParents}
            onToggleParent={handleToggleParent}
            onSelectTask={openTaskTab}
            onStatusChange={handleStatusChange}
            onCreateTask={() => openNewIssue()}
          />
        );
        break;
      case "context":
        body = <ContextPanel instructions={instructions} onSaveInstructions={setInstructions} tasks={tasks} />;
        break;
      case "files":
        body = <FilesPanel documents={workspaceDocuments} onOpenDocument={openDocumentTab} />;
        break;
      case "team":
        body = <TeamPanel tasks={tasks} onSelectTask={openTaskTab} />;
        break;
      case "task": {
        const record = taskMap.get(activeTab.payload.taskId);
        body = record ? (
          <TaskDetailPanel
            task={record}
            allTasks={tasks}
            onSelectTask={openTaskTab}
            onStatusChange={handleStatusChange}
            onAskChiefOfStaff={focusComposerWithPrompt}
          />
        ) : (
          <p className="text-sm text-muted-foreground">Task unavailable in fixture state.</p>
        );
        break;
      }
      case "document": {
        const { documentId } = activeTab.payload;
        const doc = workspaceDocuments.find((candidate) => candidate.id === documentId);
        body = doc ? (
          <DocumentDetailPanel
            document={doc}
            onReferenceInChat={(targetDoc) =>
              focusComposerWithPrompt(
                `Review "${targetDoc.title}" (${targetDoc.filename}) and confirm whether any subtasks need adjustment.`,
              )
            }
          />
        ) : (
          <p className="text-sm text-muted-foreground">Document unavailable in fixture state.</p>
        );
        break;
      }
    }

    return (
      <div
        role="tabpanel"
        id={`side-panel-content-${activeTab.id}`}
        aria-labelledby={`side-panel-tab-${activeTab.id}`}
        tabIndex={0}
        className={cn("space-y-4", maximized && "mx-auto max-w-3xl")}
      >
        {body}
      </div>
    );
  };

  return (
    <CoordinatorPresentation.Provider value>
      <TaskTranscriptAgents.Provider value={workspaceAgentMap}>
        <DesignPageShell
          title="Chief of Staff"
          sidebarStorageKey={`paperclip.design-proposal.chief-of-staff.${storageKeySuffix}.width`}
          sidebar={<DesignSidebar recentTasks={recentRootTasks} onNewTask={() => openNewIssue()} />}
          headerActions={
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => openBuiltinTab("tasks")}
                className="gap-1.5 text-muted-foreground hover:text-foreground"
                aria-label="Open delegated tasks panel"
              >
                <ListTodo className="size-3.5" aria-hidden />
                <span className="font-mono text-xs tabular-nums">
                  {activeCount} active{blockedCount > 0 ? ` · ${blockedCount} blocked` : ""}
                </span>
              </Button>
              <span ref={panelToggleRef}>
                <SidePanelToggleButton
                  open={panelOpen}
                  highlightWhenOpen={false}
                  onToggle={() => (panelOpen ? closePanel() : setPanelOpen(true))}
                />
              </span>
            </div>
          }
          rightSidebarTitle="Workspace context"
          rightSidebarMaximized={maximized}
          rightSidebarHeader={
            <SidePanelTabs
              tabs={projectedTabs}
              activeTabId={controller.activeTabId}
              onActiveTabChange={controller.selectTab}
              onCloseTab={controller.closeTab}
              onReorderTabs={controller.reorderTabs}
              appearance="streamlined-task"
              addControl={
                <SidePanelLauncher
                  sections={launcherSections}
                  onSelect={handleLauncherSelect}
                  presentation="popover"
                  trigger={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="h-(--side-panel-tab-height) w-(--side-panel-tab-height) shrink-0 rounded-md text-muted-foreground hover:text-foreground focus-visible:text-foreground"
                      aria-label="Open a new tab"
                    >
                      <Plus aria-hidden />
                    </Button>
                  }
                />
              }
            />
          }
          rightSidebarControls={
            <SidePanelWindowControls
              maximized={maximized}
              onMaximizedChange={setMaximized}
              onToggle={closePanel}
              closeControl="close"
            />
          }
          rightSidebar={panelOpen ? renderActivePanel() : undefined}
        >
          <div ref={threadRootRef} className="mx-auto flex min-h-full w-full max-w-3xl flex-col" data-testid="cos-primary-chat">
            <div className="flex-1 space-y-6 pb-6">
              <section
                aria-label="Workspace overview"
                className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <AgentAvatar agent={chiefOfStaffAgent} size={32} />
                  <div className="min-w-0">
                    <h2 className="truncate text-base font-semibold text-foreground">Q3 Onboarding &amp; Connector Polish</h2>
                    <p className="text-xs text-muted-foreground">
                      Chief of Staff · coordinating {workspaceAgents.length - 1} specialist agents across {tasks.length} tasks &amp; subtasks
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button type="button" variant="ghost" size="xs" onClick={() => openBuiltinTab("tasks")}>
                    <ListTodo className="size-3.5" aria-hidden />
                    Tasks
                  </Button>
                  <Button type="button" variant="ghost" size="xs" onClick={() => openBuiltinTab("context")}>
                    <BookOpen className="size-3.5" aria-hidden />
                    Context
                  </Button>
                  <Button type="button" variant="ghost" size="xs" onClick={() => openBuiltinTab("files")}>
                    <FileText className="size-3.5" aria-hidden />
                    Files
                  </Button>
                </div>
              </section>

              <div className="space-y-6" data-conversation-typography="" data-testid="cos-message-list">
                {messages.map((entry) => (
                  <div key={entry.item.id} className="space-y-3">
                    <TaskChatBubble animateEntry={false} item={entry.item} />
                    {entry.referencedTaskIds && entry.referencedTaskIds.length > 0 ? (
                      <div className="space-y-1.5 pl-8" aria-label="Referenced delegated tasks">
                        {entry.referencedTaskIds.map((taskId) => {
                          const record = taskMap.get(taskId);
                          if (!record) return null;
                          return (
                            <DelegatedTaskReferenceRow
                              key={taskId}
                              record={record}
                              subtaskStats={subtaskStatsByParent.get(taskId) ?? { total: 0, done: 0 }}
                              selected={selectedTaskId === taskId}
                              onInspect={openTaskTab}
                            />
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                ))}

                {needsAttention && pendingQuestions.questions.length > 0 ? (
                  <div className="space-y-3 pt-1" data-testid="cos-pending-decision">
                    {pendingQuestions.questions.map((item) => (
                      <CoordinatorChatPendingQuestion key={item.id} item={item} />
                    ))}
                  </div>
                ) : null}

                {needsAttention && decisionResolved ? (
                  <div
                    role="status"
                    data-testid="cos-decision-resolved-banner"
                    className="flex items-center gap-2 rounded-lg border border-border bg-card px-3.5 py-2.5 text-xs text-muted-foreground"
                  >
                    <CheckCircle2 className="size-4 shrink-0 text-foreground" aria-hidden />
                    <span>Decision recorded on PAP-507 · QAChecker resumed verification.</span>
                  </div>
                ) : null}
              </div>
            </div>

            <form
              onSubmit={handleComposerSubmit}
              data-conversation-typography=""
              className="sticky -bottom-6 z-10 -mx-2 -mb-6 bg-background pt-3 pb-6"
            >
              <div className="rounded-xl border border-border bg-card shadow-sm focus-within:border-ring">
                <Textarea
                  ref={composerRef}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  aria-label="Message Chief of Staff"
                  placeholder="Message Chief of Staff to steer priorities, delegate tasks, or review updates…"
                  rows={2}
                  className="min-h-14 resize-none border-0 bg-transparent px-3.5 pt-3 pb-2 text-sm shadow-none focus-visible:ring-0"
                />
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <button
                      type="button"
                      onClick={() => openBuiltinTab("context")}
                      className="rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Instructions active
                    </button>
                    <span aria-hidden>·</span>
                    <button
                      type="button"
                      onClick={() => openBuiltinTab("files")}
                      className="rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {workspaceDocuments.length} project files
                    </button>
                  </div>
                  <Button type="submit" variant="cta" size="xs" disabled={!draft.trim()} aria-label="Send message">
                    <ArrowUp className="size-3.5" aria-hidden />
                    Send
                  </Button>
                </div>
              </div>
            </form>
          </div>
        </DesignPageShell>
        <NewIssueDialog />
        <CommandPalette />
      </TaskTranscriptAgents.Provider>
    </CoordinatorPresentation.Provider>
  );
}

export function ChiefOfStaffWorkspacePreview(props: ChiefOfStaffWorkspacePreviewProps) {
  const workspaceKey = `${props.needsAttention ? "attention" : "default"}:${props.initialPanelOpen ?? true}:${props.initialActiveTab ?? "tasks"}:${props.storageKeySuffix ?? "default"}`;
  return (
    <DesignProposalAccess>
      <ChiefOfStaffWorkspaceContent key={workspaceKey} {...props} />
    </DesignProposalAccess>
  );
}

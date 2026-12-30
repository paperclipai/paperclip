import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { Issue } from "@paperclipai/shared";
import {
  ArrowLeft,
  ArrowUpRight,
  Box,
  ChevronRight,
  FolderOpen,
  Lightbulb,
  ListTree,
  SlidersHorizontal,
} from "lucide-react";
import { IssueProperties } from "@/components/IssueProperties";
import { IssuePropertiesArtifactsTab } from "@/components/issue-properties/IssuePropertiesArtifactsTab";
import { IssuePropertiesPlansTab } from "@/components/issue-properties/IssuePropertiesPlansTab";
import { useScrollbarWhileScrolling } from "@/components/side-panel";
import { TaskDetailSubtasksPanel } from "@/components/task-detail/TaskDetailRelationsPanel";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { WorkspaceFileBrowser } from "@/components/WorkspaceFileBrowser";
import { useOptionalCompany } from "@/context/CompanyContext";
import { FileViewerProvider, type EmbeddedFileViewerHandler } from "@/context/FileViewerContext";
import { IssueGalleryContext } from "@/context/IssueGalleryContext";
import { TaskPanelPeekContext, type TaskPanelPeek, type TaskPanelPeekTarget } from "@/context/TaskPanelPeekContext";
import { TaskRecordPanelContext } from "@/context/TaskRecordPanelContext";
import { TextAttachmentContext } from "@/context/TextAttachmentContext";
import { useIssueArtifactUploads } from "@/hooks/useIssueArtifactUploads";
import { taskPluginPanelId } from "@/hooks/useTaskPluginPanels";
import { applyCompanyPrefix, extractCompanyPrefixFromPath } from "@/lib/company-routes";
import { buildDocumentAnnotationHash, parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import { resolveIssueDocumentDeepLink, sameIssueDocumentHash } from "@/lib/issue-document-deep-link";
import { createIssueDetailPath, withIssueDetailHeaderSeed } from "@/lib/issueDetailBreadcrumb";
import { Link, useLocation } from "@/lib/router";
import { cn } from "@/lib/utils";
import { PluginSlotMount } from "@/plugins/slots";
import { TaskAttachmentPanel } from "./TaskAttachmentPanel";
import { TaskBrowserPanel } from "./TaskBrowserPanel";
import { TaskDocumentPanel } from "./TaskDocumentPanel";
import { TaskRecordPanel } from "./TaskRecordPanel";
import { TaskSkillPanel } from "./TaskSkillPanel";
import { TaskWorkspaceFilePanel } from "./TaskWorkspaceFilePanel";
import {
  activeRightTaskOwner,
  createRightTaskStack,
  popRightTaskStackOne,
  popRightTaskStackTo,
  pushRightTaskView,
  rightTaskBreadcrumbLabel,
  type EmbeddedTaskPanelHost,
  type EmbeddedTaskSubPanelContext,
  type RightTaskStackEntry,
  type RightTaskSubView,
} from "./right-task-types";

const LazyTaskDetailSurface = lazy(() =>
  import("@/pages/IssueDetail").then((module) => ({ default: module.TaskDetailSurface })),
);

export interface RightTaskPanelProps {
  taskRef: string;
  initialTitle?: string | null;
  initialHash?: string | null;
  initialHashKey?: number;
  /** Optional externally managed stack so switching side-panel tabs preserves drill-down state. */
  initialStack?: RightTaskStackEntry[];
  onStackChange?: (stack: RightTaskStackEntry[]) => void;
  /** Center task refs to avoid opening the center task redundantly inside the panel. */
  centerTaskRefs?: readonly string[];
  /** Close this right-panel task tab (for example, when the root embedded task is hidden). */
  onClose?: () => void;
  parentCrumb?: { label: string; onSelect: () => void };
  opensTasksOnClick?: boolean;
}

function EmbeddedTaskArtifactsView({
  context,
  onOpenDocument,
  onOpenAttachment,
}: {
  context: EmbeddedTaskSubPanelContext;
  onOpenDocument: (doc: { key: string; title: string | null }) => void;
  onOpenAttachment: (id: string, title: string) => void;
}) {
  const artifactUploads = useIssueArtifactUploads(context.issue);
  return (
    <TextAttachmentContext.Provider value={onOpenAttachment}>
      <IssuePropertiesArtifactsTab
        issue={context.issue}
        documentEditor={context.documentEditor}
        onOpenDocument={onOpenDocument}
        uploadState={artifactUploads}
      />
    </TextAttachmentContext.Provider>
  );
}

function subViewContentMode(view: RightTaskSubView): "padded" | "prose" | "full-bleed" {
  switch (view.kind) {
    case "task":
    case "attachment":
    case "browser":
    case "files-browser":
    case "workspace-file":
      return "full-bleed";
    case "issue-document":
    case "skill":
      return "prose";
    case "properties":
    case "subtasks":
    case "artifacts":
    case "record":
    case "plugin-panel":
      return "padded";
  }
}

function EmbeddedTaskSlot({
  taskRef,
  targetHash,
  targetHashKey,
  active,
  activePluginPanelId,
  onOpenPanelView,
  onClosePluginPanel,
  onTaskHidden,
  onSubPanelContextChange,
  opensTasksOnClick,
}: {
  taskRef: string;
  targetHash?: string | null;
  targetHashKey?: number;
  active: boolean;
  activePluginPanelId: string | null;
  onOpenPanelView: (ownerTaskRef: string, view: RightTaskSubView) => void;
  onClosePluginPanel: (ownerTaskRef: string, panelId: string) => void;
  onTaskHidden: (taskRef: string) => void;
  onSubPanelContextChange: (taskRef: string, context: EmbeddedTaskSubPanelContext | null) => void;
  opensTasksOnClick: boolean;
}) {
  const handleOpen = useCallback(
    (view: RightTaskSubView) => onOpenPanelView(taskRef, view),
    [onOpenPanelView, taskRef],
  );
  const handleClosePlugin = useCallback(
    (panelId: string) => onClosePluginPanel(taskRef, panelId),
    [onClosePluginPanel, taskRef],
  );
  const handleTaskHidden = useCallback(
    () => onTaskHidden(taskRef),
    [onTaskHidden, taskRef],
  );
  const handleContext = useCallback(
    (ctx: EmbeddedTaskSubPanelContext | null) => onSubPanelContextChange(taskRef, ctx),
    [onSubPanelContextChange, taskRef],
  );
  const embeddedPanel = useMemo<EmbeddedTaskPanelHost>(
    () => ({
      taskRef,
      targetHash: targetHash ?? null,
      targetHashKey: targetHashKey ?? 0,
      onOpenPanelView: handleOpen,
      onSubPanelContextChange: handleContext,
      activePluginPanelId,
      onClosePluginPanel: handleClosePlugin,
      onTaskHidden: handleTaskHidden,
      opensTasksOnClick,
    }),
    [taskRef, targetHash, targetHashKey, handleOpen, handleContext, activePluginPanelId, handleClosePlugin, handleTaskHidden, opensTasksOnClick],
  );

  return (
    <div
      data-right-task-surface={taskRef}
      hidden={!active}
      aria-hidden={!active || undefined}
      inert={!active}
      className={cn(
        "flex h-full min-h-0 flex-col px-4 pb-4 pt-0 md:px-6 md:pb-6",
        !active && "hidden",
      )}
    >
      <Suspense fallback={<p role="status" className="py-6 text-sm text-muted-foreground">Loading task…</p>}>
        <LazyTaskDetailSurface embeddedPanel={embeddedPanel} />
      </Suspense>
    </div>
  );
}

/**
 * Renders an interactive task in the right side panel using
 * the real TaskDetailSurface (matching the center pane's header, conversation,
 * and bottom-aligned composer) plus an Open task link up top and a breadcrumb
 * stack whenever anything in that task needs a right-panel view.
 */
export function RightTaskPanel({
  taskRef,
  initialTitle = null,
  initialHash = null,
  initialHashKey = 0,
  initialStack,
  onStackChange,
  centerTaskRefs = [],
  onClose,
  parentCrumb,
  opensTasksOnClick = true,
}: RightTaskPanelProps) {
  const handleScroll = useScrollbarWhileScrolling();
  const [stack, setStack] = useState<RightTaskStackEntry[]>(() =>
    initialStack && initialStack.length > 0
      ? initialStack
      : createRightTaskStack(taskRef, initialTitle, initialHash, initialHashKey || (initialHash ? 1 : 0)),
  );
  const appliedInitialHashRef = useRef<{ hash: string | null; key: number }>({
    hash: initialHash ?? null,
    key: initialHashKey,
  });
  useEffect(() => {
    const nextHash = initialHash ?? null;
    if (
      appliedInitialHashRef.current.hash === nextHash &&
      appliedInitialHashRef.current.key === initialHashKey
    ) {
      return;
    }
    appliedInitialHashRef.current = { hash: nextHash, key: initialHashKey };
    if (!nextHash) return;
    setStack((previous) => {
      const root = previous[0];
      if (!root || root.view.kind !== "task") {
        return createRightTaskStack(taskRef, initialTitle, nextHash, initialHashKey || 1);
      }
      return [{
        ...root,
        view: {
          ...root.view,
          hash: nextHash,
          hashKey: initialHashKey || ((root.view.hashKey ?? 0) + 1),
        },
      }];
    });
  }, [initialHash, initialHashKey, initialTitle, taskRef]);
  const [contextsByTaskRef, setContextsByTaskRef] = useState<Map<string, EmbeddedTaskSubPanelContext>>(() => new Map());
  const stackRef = useRef(stack);
  stackRef.current = stack;
  const onStackChangeRef = useRef(onStackChange);
  onStackChangeRef.current = onStackChange;

  useEffect(() => {
    onStackChangeRef.current?.(stack);
  }, [stack]);

  const handleSubPanelContextChange = useCallback(
    (refKey: string, ctx: EmbeddedTaskSubPanelContext | null) => {
      setContextsByTaskRef((previous) => {
        const current = previous.get(refKey);
        if (current === ctx) return previous;
        const next = new Map(previous);
        if (ctx) next.set(refKey, ctx);
        else next.delete(refKey);
        return next;
      });
    },
    [],
  );

  const knownTaskAliases = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [refKey, ctx] of contextsByTaskRef.entries()) {
      const aliases = [refKey, ctx.issue.id, ...(ctx.issue.identifier ? [ctx.issue.identifier] : [])];
      map.set(refKey, aliases);
      map.set(ctx.issue.id, aliases);
      if (ctx.issue.identifier) map.set(ctx.issue.identifier, aliases);
    }
    return map;
  }, [contextsByTaskRef]);

  const resolvedIssuesByRef = useMemo(() => {
    const map = new Map<string, Pick<Issue, "id" | "identifier" | "title">>();
    for (const [refKey, ctx] of contextsByTaskRef.entries()) {
      map.set(refKey, ctx.issue);
      map.set(ctx.issue.id, ctx.issue);
      if (ctx.issue.identifier) map.set(ctx.issue.identifier, ctx.issue);
    }
    return map;
  }, [contextsByTaskRef]);

  const knownTaskAliasesRef = useRef(knownTaskAliases);
  knownTaskAliasesRef.current = knownTaskAliases;

  const pushView = useCallback(
    (ownerTaskRef: string, view: RightTaskSubView) => {
      setStack((previous) => pushRightTaskView(previous, ownerTaskRef, view, knownTaskAliasesRef.current));
    },
    [],
  );

  const handleClosePluginPanel = useCallback((ownerTaskRef: string, panelId: string) => {
    setStack((previous) => {
      const top = previous[previous.length - 1];
      if (top && top.ownerTaskRef === ownerTaskRef && top.view.kind === "plugin-panel" && top.view.panelId === panelId) {
        return popRightTaskStackOne(previous);
      }
      return previous;
    });
  }, []);

  const popTo = useCallback((index: number) => {
    setStack((previous) => popRightTaskStackTo(previous, index));
  }, []);

  const popOne = useCallback(() => {
    setStack((previous) => popRightTaskStackOne(previous));
  }, []);

  const handleTaskHidden = useCallback(
    (hiddenTaskRef: string) => {
      const current = stackRef.current;
      let matchIndex = -1;
      for (let i = current.length - 1; i >= 0; i -= 1) {
        const candidate = current[i]!;
        if (candidate.view.kind === "task" && candidate.view.taskRef === hiddenTaskRef) {
          matchIndex = i;
          break;
        }
      }
      if (matchIndex <= 0) {
        onClose?.();
        return;
      }
      setStack((previous) => {
        let idx = -1;
        for (let i = previous.length - 1; i >= 0; i -= 1) {
          const candidate = previous[i]!;
          if (candidate.view.kind === "task" && candidate.view.taskRef === hiddenTaskRef) {
            idx = i;
            break;
          }
        }
        return idx > 0 ? popRightTaskStackTo(previous, idx - 1) : previous;
      });
    },
    [onClose],
  );

  const companyContext = useOptionalCompany();
  const location = useLocation();
  const topEntry = stack[stack.length - 1]!;
  const activeOwner = activeRightTaskOwner(stack);
  const activeTaskCtx = contextsByTaskRef.get(activeOwner.taskRef) ?? null;
  const activeTaskIssue = activeTaskCtx?.issue ?? null;
  const openTaskPathId = activeTaskIssue?.identifier ?? activeTaskIssue?.id ?? activeOwner.taskRef;
  const activeTaskCompanyPrefix = useMemo(() => {
    if (companyContext) {
      if (activeTaskIssue?.companyId) {
        const match = companyContext.companies.find((company) => company.id === activeTaskIssue.companyId);
        if (match?.issuePrefix) return match.issuePrefix;
      }
      if (companyContext.selectedCompany?.issuePrefix) return companyContext.selectedCompany.issuePrefix;
    }
    return extractCompanyPrefixFromPath(location.pathname);
  }, [activeTaskIssue?.companyId, companyContext, location.pathname]);

  const subViewFileViewerHandler = useMemo<EmbeddedFileViewerHandler>(
    () => ({
      openFile: (ref) => {
        pushView(activeOwner.taskRef, {
          kind: "workspace-file",
          label: ref.path.split("/").filter(Boolean).at(-1) ?? ref.path,
          path: ref.path,
          workspace: ref.workspace,
          projectId: ref.projectId ?? null,
          workspaceId: ref.workspaceId ?? null,
          line: ref.line ?? null,
          column: ref.column ?? null,
        });
      },
      openBrowse: (opts) => {
        pushView(activeOwner.taskRef, {
          kind: "files-browser",
          label: "Files",
          query: opts?.q ?? null,
          folderPath: opts?.folderPath ?? null,
          projectId: opts?.projectId ?? null,
          workspaceId: opts?.workspaceId ?? null,
        });
      },
    }),
    [activeOwner.taskRef, pushView],
  );

  const handleSubViewClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !activeTaskIssue
      ) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      if (!anchor || anchor.hasAttribute("download") || (anchor.target && anchor.target !== "_self")) return;
      const rawHref = anchor.getAttribute("href");
      if (!rawHref) return;

      const currentUrl = new URL(
        applyCompanyPrefix(
          createIssueDetailPath(activeTaskIssue.identifier ?? activeTaskIssue.id),
          activeTaskCompanyPrefix,
        ),
        window.location.origin,
      );
      const sourceDocumentIssueId =
        topEntry.view.kind === "issue-document" ? topEntry.view.documentIssueId : undefined;
      const issueReferences = [
        activeTaskIssue.id,
        activeTaskIssue.identifier,
        activeOwner.taskRef,
        sourceDocumentIssueId,
      ].filter((id): id is string => Boolean(id));
      const hash = sameIssueDocumentHash(rawHref, currentUrl, issueReferences);
      if (!hash) return;
      const route = resolveIssueDocumentDeepLink(hash);
      if (!route) return;

      event.preventDefault();
      event.stopPropagation();
      const documentKey = route.kind === "continuation-summary" ? "continuation-summary" : route.documentKey;
      const parsedTarget = parseDocumentAnnotationHash(hash);
      const docTarget = parsedTarget?.documentKey === documentKey ? parsedTarget : null;
      const resolvedDocIssueId = docTarget?.documentIssueId ?? sourceDocumentIssueId;
      const documentIssueId =
        resolvedDocIssueId && resolvedDocIssueId !== activeTaskIssue.id
          ? resolvedDocIssueId
          : undefined;
      const docSummary = !documentIssueId
        ? (activeTaskIssue.documentSummaries ?? []).find((candidate) => candidate.key === documentKey)
        : undefined;
      const label = docSummary
        ? documentDisplayTitle(docSummary)
        : documentKey === "plan"
          ? "Plan"
          : documentKey;
      pushView(activeOwner.taskRef, {
        kind: "issue-document",
        documentKey,
        label,
        ...(docTarget?.revisionId ? { revisionId: docTarget.revisionId } : {}),
        ...(docTarget?.revisionNumber != null ? { revisionNumber: docTarget.revisionNumber } : {}),
        ...(documentIssueId ? { documentIssueId } : {}),
        ...(docTarget?.threadId ? { threadId: docTarget.threadId } : {}),
        ...(docTarget?.commentId ? { commentId: docTarget.commentId } : {}),
      });
    },
    [activeOwner.taskRef, activeTaskCompanyPrefix, activeTaskIssue, pushView, topEntry.view],
  );

  const taskEntries = useMemo(
    () => stack.filter((entry): entry is RightTaskStackEntry & { view: Extract<RightTaskSubView, { kind: "task" }> } => entry.view.kind === "task"),
    [stack],
  );

  const isDrilled = stack.length > 1;
  const topIsTask = topEntry.view.kind === "task";
  const previousEntry = isDrilled ? stack[stack.length - 2]! : null;
  const ancestorCount = (parentCrumb ? 1 : 0) + (stack.length - 1);
  const hasTrail = ancestorCount > 0;
  const hasMultiStepTrail = ancestorCount > 1;
  const previousLabel = previousEntry
    ? rightTaskBreadcrumbLabel(previousEntry, resolvedIssuesByRef)
    : parentCrumb?.label ?? "";

  const subViewHashKeyRef = useRef(0);
  const subViewTaskPeek = useMemo<TaskPanelPeek>(() => {
    const activeAliases = knownTaskAliases.get(activeOwner.taskRef) ?? [activeOwner.taskRef];
    return {
      open: (target: TaskPanelPeekTarget) => {
        const hashKey = target.hash ? ++subViewHashKeyRef.current : undefined;
        pushView(activeOwner.taskRef, {
          kind: "task",
          taskRef: target.taskRef,
          title: target.title,
          ...(target.hash ? { hash: target.hash, hashKey } : {}),
        });
      },
      isOpen: (ref: string) =>
        stack.some((entry) => entry.view.kind === "task" && (
          entry.view.taskRef === ref || (knownTaskAliases.get(entry.view.taskRef)?.includes(ref) ?? false)
        )),
      currentTaskRefs: [...new Set([...centerTaskRefs, ...activeAliases])],
      opensOnClick: opensTasksOnClick,
    };
  }, [activeOwner.taskRef, centerTaskRefs, knownTaskAliases, opensTasksOnClick, pushView, stack]);

  const openQuickSubView = useCallback(
    (kind: "properties" | "subtasks" | "artifacts" | "plan" | "files") => {
      if (kind === "properties") {
        pushView(activeOwner.taskRef, { kind: "properties", label: "Properties" });
      } else if (kind === "subtasks") {
        pushView(activeOwner.taskRef, { kind: "subtasks", label: activeTaskCtx?.tasksTab ? "Tasks" : "Subtasks" });
      } else if (kind === "artifacts") {
        pushView(activeOwner.taskRef, { kind: "artifacts", label: "Artifacts" });
      } else if (kind === "plan") {
        const planTitle = activeTaskCtx?.planDocument ? documentDisplayTitle(activeTaskCtx.planDocument) : "Plan";
        pushView(activeOwner.taskRef, { kind: "issue-document", documentKey: "plan", label: planTitle });
      } else if (kind === "files") {
        pushView(activeOwner.taskRef, {
          kind: "files-browser",
          label: "Files",
          query: null,
          folderPath: null,
          projectId: null,
          workspaceId: null,
        });
      }
    },
    [activeOwner.taskRef, activeTaskCtx?.planDocument, activeTaskCtx?.tasksTab, pushView],
  );

  const taskSubPanelActions = useMemo(() => {
    const subtaskCount = activeTaskCtx?.tasksTab?.count ?? activeTaskCtx?.childIssues.length ?? 0;
    const hasPlan = Boolean(activeTaskCtx?.planDocument);
    const hasFiles = Boolean(activeTaskCtx?.fileTabsEnabled);
    return [
      { id: "properties" as const, label: "Properties", icon: <SlidersHorizontal className="size-3.5" aria-hidden /> },
      {
        id: "subtasks" as const,
        label: activeTaskCtx?.tasksTab ? "Tasks" : "Subtasks",
        count: subtaskCount > 0 ? subtaskCount : undefined,
        icon: <ListTree className="size-3.5" aria-hidden />,
      },
      { id: "artifacts" as const, label: "Artifacts", icon: <Box className="size-3.5" aria-hidden /> },
      ...(hasPlan ? [{ id: "plan" as const, label: "Plan", icon: <Lightbulb className="size-3.5" aria-hidden /> }] : []),
      ...(hasFiles ? [{ id: "files" as const, label: "Files", icon: <FolderOpen className="size-3.5" aria-hidden /> }] : []),
    ];
  }, [activeTaskCtx]);

  let subViewNode: ReactNode = null;
  if (!topIsTask) {
    const view = topEntry.view;
    if (!activeTaskCtx) {
      subViewNode = <p role="status" className="p-4 text-sm text-muted-foreground">Loading…</p>;
    } else if (view.kind === "properties") {
      subViewNode = (
        <IssueProperties
          issue={activeTaskCtx.issue}
          childIssues={activeTaskCtx.childIssues}
          issueLinkState={activeTaskCtx.issueLinkState}
          onAddSubIssue={activeTaskCtx.onAddSubIssue}
          onUpdate={activeTaskCtx.onUpdate}
          onFocusExecutionDecision={() => {
            let ownerIndex = -1;
            for (let i = stack.length - 1; i >= 0; i -= 1) {
              const candidate = stack[i]!;
              if (candidate.view.kind === "task" && candidate.view.taskRef === activeOwner.taskRef) {
                ownerIndex = i;
                break;
              }
            }
            if (ownerIndex >= 0 && ownerIndex < stack.length - 1) {
              popTo(ownerIndex);
            }
            if (typeof requestAnimationFrame === "function") {
              requestAnimationFrame(() => activeTaskCtx.onFocusExecutionDecision());
            } else {
              activeTaskCtx.onFocusExecutionDecision();
            }
          }}
          hasActiveRun={activeTaskCtx.hasActiveRun}
          externalObjects={activeTaskCtx.externalObjects}
          externalObjectsLoading={activeTaskCtx.externalObjectsLoading}
          externalObjectsError={activeTaskCtx.externalObjectsError}
          onRetryExternalObjects={activeTaskCtx.onRetryExternalObjects}
          onCheckMonitorNow={activeTaskCtx.onCheckMonitorNow}
          checkingMonitorNow={activeTaskCtx.checkingMonitorNow}
          sidePanelContentOnly
        />
      );
    } else if (view.kind === "subtasks") {
      subViewNode = activeTaskCtx.tasksTab?.content ?? (
        <TaskDetailSubtasksPanel
          items={activeTaskCtx.childIssues}
          onAddSubtask={activeTaskCtx.onAddSubIssue}
          issueLinkState={activeTaskCtx.issueLinkState}
        />
      );
    } else if (view.kind === "artifacts") {
      subViewNode = (
        <EmbeddedTaskArtifactsView
          context={activeTaskCtx}
          onOpenDocument={(doc) => {
            pushView(activeOwner.taskRef, {
              kind: "issue-document",
              documentKey: doc.key,
              label: documentDisplayTitle(doc),
            });
          }}
          onOpenAttachment={(attachmentId, title) => {
            pushView(activeOwner.taskRef, {
              kind: "attachment",
              attachmentId,
              label: title || "Attachment",
            });
          }}
        />
      );
    } else if (view.kind === "issue-document") {
      const localLocationHash = view.threadId
        ? buildDocumentAnnotationHash({
            documentKey: view.documentKey,
            threadId: view.threadId,
            commentId: view.commentId ?? null,
            ...(view.revisionId ? { revisionId: view.revisionId } : {}),
            ...(view.revisionNumber != null ? { revisionNumber: view.revisionNumber } : {}),
            ...(view.documentIssueId ? { documentIssueId: view.documentIssueId } : {}),
          })
        : "";
      const docOwnerRef = view.documentIssueId
        ? (resolvedIssuesByRef.get(view.documentIssueId)?.identifier ?? view.documentIssueId)
        : openTaskPathId;
      const annotationLinkPathname = applyCompanyPrefix(createIssueDetailPath(docOwnerRef), activeTaskCompanyPrefix);
      subViewNode =
        view.documentKey === "plan" &&
        !view.revisionId &&
        view.revisionNumber == null &&
        !view.documentIssueId ? (
          <IssuePropertiesPlansTab
            issue={activeTaskCtx.issue}
            agentMap={activeTaskCtx.documentEditor.agentMap}
            userProfileMap={activeTaskCtx.documentEditor.userProfileMap}
            isolateUrl
            locationHash={localLocationHash}
            annotationLinkPathname={annotationLinkPathname}
          />
        ) : (
          <TaskDocumentPanel
            key={`${view.documentIssueId ?? activeTaskCtx.issue.id}:${view.documentKey}:${view.revisionId ?? view.revisionNumber ?? "latest"}`}
            companyId={activeTaskCtx.issue.companyId}
            issueId={view.documentIssueId ?? activeTaskCtx.issue.id}
            documentKey={view.documentKey}
            revisionId={view.revisionId}
            revisionNumber={view.revisionNumber}
            documentIssueId={view.documentIssueId}
            currentIssueId={activeTaskCtx.issue.id}
            agentMap={activeTaskCtx.documentEditor.agentMap}
            userProfileMap={activeTaskCtx.documentEditor.userProfileMap}
            isolateUrl
            locationHash={localLocationHash}
            annotationLinkPathname={annotationLinkPathname}
          />
        );
    } else if (view.kind === "attachment") {
      subViewNode = (
        <TaskAttachmentPanel
          key={view.attachmentId}
          issueId={activeTaskCtx.issue.id}
          attachmentId={view.attachmentId}
        />
      );
    } else if (view.kind === "record") {
      subViewNode = (
        <TaskRecordPanel
          key={view.recordId}
          companyId={activeTaskCtx.issue.companyId}
          recordId={view.recordId}
        />
      );
    } else if (view.kind === "skill") {
      subViewNode = (
        <TaskSkillPanel
          companyId={activeTaskCtx.issue.companyId}
          skillId={view.skillId}
        />
      );
    } else if (view.kind === "browser") {
      const browser = activeTaskCtx.browsers.find(
        (candidate) => candidate.id === view.browserId || candidate.sessionId === view.browserId,
      );
      const newestLiveBrowser = activeTaskCtx.browsers.findLast(
        (candidate) => candidate.status === "running" || candidate.status === "idle",
      );
      subViewNode = (
        <TaskBrowserPanel
          active
          issueId={activeTaskCtx.issue.id}
          browser={browser}
          accessError={activeTaskCtx.browsersError}
          onOpenActiveBrowser={
            newestLiveBrowser
              ? () => pushView(activeOwner.taskRef, { kind: "browser", browserId: newestLiveBrowser.id, label: "Browser" })
              : undefined
          }
        />
      );
    } else if (view.kind === "files-browser") {
      subViewNode = (
        <WorkspaceFileBrowser
          issueId={activeTaskCtx.issue.id}
          companyId={activeTaskCtx.issue.companyId}
          onOpen={(ref) => {
            pushView(activeOwner.taskRef, {
              kind: "workspace-file",
              label: ref.path.split("/").filter(Boolean).at(-1) ?? ref.path,
              path: ref.path,
              workspace: ref.workspace,
              projectId: ref.projectId ?? null,
              workspaceId: ref.workspaceId ?? null,
              line: ref.line ?? null,
              column: ref.column ?? null,
            });
          }}
          onBrowseStateChange={(next) => {
            setStack((previous) => {
              const last = previous[previous.length - 1];
              if (!last || last.view.kind !== "files-browser") return previous;
              return [
                ...previous.slice(0, -1),
                {
                  ...last,
                  view: {
                    ...last.view,
                    query: next.q,
                    folderPath: next.folderPath,
                    projectId: next.projectId,
                    workspaceId: next.workspaceId,
                  },
                },
              ];
            });
          }}
          initialQuery={view.query}
          initialFolderPath={view.folderPath}
          initialProjectId={view.projectId}
          initialWorkspaceId={view.workspaceId}
          active
          className="h-full min-h-0 p-3"
        />
      );
    } else if (view.kind === "workspace-file") {
      subViewNode = (
        <TaskWorkspaceFilePanel
          issueId={activeTaskCtx.issue.id}
          payload={view}
          onFallbackToProject={
            view.workspace !== "project" && !view.projectId && !view.workspaceId
              ? () => {
                  pushView(activeOwner.taskRef, {
                    ...view,
                    workspace: "project",
                  });
                }
              : undefined
          }
        />
      );
    } else if (view.kind === "plugin-panel") {
      const panel = activeTaskCtx.pluginPanels.find((candidate) => taskPluginPanelId(candidate) === view.panelId);
      subViewNode = panel ? (
        <PluginSlotMount
          key={view.panelId}
          slot={panel.slot}
          context={{
            companyId: activeTaskCtx.issue.companyId,
            projectId: activeTaskCtx.issue.projectId,
            entityId: panel.entityId,
            entityType: "agent",
          }}
        />
      ) : (
        <p className="text-sm text-muted-foreground">This app panel is no longer available.</p>
      );
    }
  }

  const activeMode = subViewContentMode(topEntry.view);

  return (
    <TaskPanelPeekContext.Provider value={null}>
    <div
      data-right-task-panel="true"
      data-right-task-ref={activeOwner.taskRef}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <header
        data-testid="right-task-topbar"
        className="@container flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 md:px-6"
      >
        {hasTrail ? (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {hasMultiStepTrail ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                aria-label={`Back to ${previousLabel}`}
                title={`Back to ${previousLabel}`}
                onClick={popOne}
              >
                <ArrowLeft className="size-3.5" aria-hidden />
              </Button>
            ) : null}
            <nav
              aria-label="Right panel breadcrumb"
              data-testid="right-task-breadcrumb"
              className="-mx-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1 py-1 text-xs [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {parentCrumb ? (
                hasMultiStepTrail ? (
                  <button
                    type="button"
                    onClick={parentCrumb.onSelect}
                    className="shrink-0 rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {parentCrumb.label}
                  </button>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-7 shrink-0 gap-1.5 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                    aria-label={`Back to ${parentCrumb.label}`}
                    title={`Back to ${parentCrumb.label}`}
                    onClick={parentCrumb.onSelect}
                  >
                    <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
                    <span>{parentCrumb.label}</span>
                  </Button>
                )
              ) : null}
              {stack.map((entry, index) => {
                const label = rightTaskBreadcrumbLabel(entry, resolvedIssuesByRef);
                const isLast = index === stack.length - 1;
                const isTaskCrumb = entry.view.kind === "task";
                const isCombinedSingleBack = !hasMultiStepTrail && !parentCrumb && index === 0;
                return (
                  <Fragment key={entry.id}>
                    {index > 0 || parentCrumb ? (
                      <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" aria-hidden />
                    ) : null}
                    {isLast ? (
                      <span
                        aria-current="page"
                        title={label}
                        className={cn(
                          "truncate px-1 font-medium text-foreground",
                          isTaskCrumb ? "shrink-0 font-mono" : "min-w-0",
                        )}
                      >
                        {label}
                      </span>
                    ) : isCombinedSingleBack ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className={cn(
                          "h-7 max-w-44 shrink-0 gap-1.5 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground",
                          isTaskCrumb && "font-mono",
                        )}
                        aria-label={`Back to ${label}`}
                        title={`Back to ${label}`}
                        onClick={() => popTo(index)}
                      >
                        <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
                        <span className="truncate">{label}</span>
                      </Button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => popTo(index)}
                        title={label}
                        className={cn(
                          "max-w-36 shrink-0 truncate rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          isTaskCrumb && "font-mono",
                        )}
                      >
                        {label}
                      </button>
                    )}
                  </Fragment>
                );
              })}
            </nav>
          </div>
        ) : (
          <div
            role="toolbar"
            aria-label="Task panel views"
            className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {taskSubPanelActions.map((action) => (
              <Tooltip key={action.id}>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="shrink-0 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => openQuickSubView(action.id)}
                  >
                    {action.icon}
                    <span className="sr-only @xl:not-sr-only">{action.label}</span>
                    {action.count !== undefined ? (
                      <span className="tabular-nums text-muted-foreground/80">{action.count}</span>
                    ) : null}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={4}>
                  {action.count !== undefined ? `${action.label} (${action.count})` : action.label}
                </TooltipContent>
              </Tooltip>
            ))}
          </div>
        )}

        <div className="flex shrink-0 items-center gap-1">
          {hasTrail && topIsTask ? (
            <div className="flex items-center gap-0.5" role="toolbar" aria-label="Task panel views">
              {taskSubPanelActions.map((action) => (
                <Tooltip key={action.id}>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="size-7 text-muted-foreground hover:text-foreground"
                      aria-label={action.label}
                      onClick={() => openQuickSubView(action.id)}
                    >
                      {action.icon}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={4}>{action.label}</TooltipContent>
                </Tooltip>
              ))}
            </div>
          ) : null}
          <Button
            asChild
            variant="outline"
            size="xs"
            className="shrink-0 gap-1"
            data-testid="right-task-open-full"
          >
            <Link
              to={`${createIssueDetailPath(openTaskPathId)}${
                stack[activeOwner.index]?.view.kind === "task"
                  ? (stack[activeOwner.index]!.view as Extract<RightTaskSubView, { kind: "task" }>).hash ?? ""
                  : ""
              }`}
              state={activeTaskIssue ? withIssueDetailHeaderSeed(null, activeTaskIssue) : undefined}
              disableIssueQuicklook
            >
              <span className="sr-only @lg:not-sr-only">Open task</span>
              <ArrowUpRight className="size-3.5" aria-hidden />
            </Link>
          </Button>
        </div>
      </header>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {taskEntries.map((entry) => {
          const isActiveSurface = topIsTask && topEntry.id === entry.id;
          const activePluginPanelId =
            !topIsTask && topEntry.ownerTaskRef === entry.view.taskRef && topEntry.view.kind === "plugin-panel"
              ? topEntry.view.panelId
              : null;
          return (
            <EmbeddedTaskSlot
              key={entry.id}
              taskRef={entry.view.taskRef}
              targetHash={entry.view.hash ?? null}
              targetHashKey={entry.view.hashKey ?? 0}
              active={isActiveSurface}
              activePluginPanelId={activePluginPanelId}
              onOpenPanelView={pushView}
              onClosePluginPanel={handleClosePluginPanel}
              onTaskHidden={handleTaskHidden}
              onSubPanelContextChange={handleSubPanelContextChange}
              opensTasksOnClick={opensTasksOnClick}
            />
          );
        })}

        {!topIsTask ? (
          <div
            data-testid="right-task-subview"
            data-right-task-subview-kind={topEntry.view.kind}
            onClickCapture={handleSubViewClick}
            onScroll={handleScroll}
            className={cn(
              "h-full min-h-0",
              activeMode === "full-bleed" ? "overflow-hidden" : "overflow-auto scrollbar-while-scrolling",
              activeMode === "padded" && "p-4 md:p-6",
            )}
          >
            <FileViewerProvider
              issueId={activeTaskIssue?.id ?? activeOwner.taskRef}
              enabled={Boolean(activeTaskCtx?.fileTabsEnabled)}
              embeddedHandler={subViewFileViewerHandler}
            >
              <IssueGalleryContext.Provider value={activeTaskCtx?.openIssueGallery ?? null}>
                <TaskPanelPeekContext.Provider value={subViewTaskPeek}>
                  <TaskRecordPanelContext.Provider
                    value={(recordId, title) =>
                      pushView(activeOwner.taskRef, { kind: "record", recordId, label: title?.trim() || "Record" })
                    }
                  >
                    <TextAttachmentContext.Provider
                      value={(attachmentId, title) =>
                        pushView(activeOwner.taskRef, { kind: "attachment", attachmentId, label: title || "Attachment" })
                      }
                    >
                      {activeMode === "prose" ? (
                        <div data-side-panel-prose-content="true" className="mx-auto w-full max-w-4xl px-6 py-4">
                          {subViewNode}
                        </div>
                      ) : (
                        subViewNode
                      )}
                    </TextAttachmentContext.Provider>
                  </TaskRecordPanelContext.Provider>
                </TaskPanelPeekContext.Provider>
              </IssueGalleryContext.Provider>
            </FileViewerProvider>
          </div>
        ) : null}
      </div>
    </div>
    </TaskPanelPeekContext.Provider>
  );
}

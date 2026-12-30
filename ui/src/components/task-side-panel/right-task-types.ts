import type { Issue, IssueDocument, IssueDocumentSummary, TaskBrowser, WorkspaceFileSelector } from "@paperclipai/shared";
import type { TaskDocumentEditorOptions } from "@/components/issue-properties/IssuePropertiesArtifactsTab";
import type { IssueExternalObjectGroup } from "@/hooks/useIssueExternalObjects";
import type { TaskPluginPanel } from "@/hooks/useTaskPluginPanels";
import type { TaskSidePanelProps } from "./TaskSidePanel";

export type RightTaskSubView =
  | {
      kind: "task";
      taskRef: string;
      title?: string | null;
      hash?: string | null;
      hashKey?: number;
      handledDocumentHashKey?: number;
      handledAttachmentHashKey?: number;
    }
  | { kind: "properties"; label: string }
  | { kind: "subtasks"; label: string }
  | { kind: "artifacts"; label: string }
  | {
      kind: "issue-document";
      documentKey: string;
      label: string;
      revisionId?: string;
      revisionNumber?: number;
      documentIssueId?: string;
      threadId?: string;
      commentId?: string;
    }
  | { kind: "attachment"; attachmentId: string; label: string }
  | { kind: "record"; recordId: string; label: string }
  | { kind: "skill"; skillId: string; label: string }
  | { kind: "browser"; browserId: string; label: string }
  | {
      kind: "files-browser";
      label: string;
      query: string | null;
      folderPath: string | null;
      projectId: string | null;
      workspaceId: string | null;
    }
  | {
      kind: "workspace-file";
      label: string;
      path: string;
      workspace: WorkspaceFileSelector;
      projectId: string | null;
      workspaceId: string | null;
      line: number | null;
      column: number | null;
    }
  | { kind: "plugin-panel"; panelId: string; label: string };

export interface RightTaskStackEntry {
  id: string;
  /** The taskRef that owns this entry (for kind="task", this is its own taskRef). */
  ownerTaskRef: string;
  view: RightTaskSubView;
}

export interface EmbeddedTaskSubPanelContext {
  taskRef: string;
  issue: Issue;
  childIssues: Issue[];
  issueLinkState?: unknown;
  onAddSubIssue: () => void;
  onUpdate: (data: Record<string, unknown>) => void;
  onFocusExecutionDecision: () => void;
  hasActiveRun: boolean;
  documentEditor: TaskDocumentEditorOptions;
  documents: readonly IssueDocumentSummary[];
  planDocument: IssueDocument | null | undefined;
  pluginPanels: TaskPluginPanel[];
  browsers: TaskBrowser[];
  browsersError: boolean;
  tasksTab?: TaskSidePanelProps["tasksTab"];
  externalObjects?: IssueExternalObjectGroup[];
  externalObjectsLoading?: boolean;
  externalObjectsError?: boolean;
  onRetryExternalObjects?: () => void;
  onCheckMonitorNow: () => void;
  checkingMonitorNow: boolean;
  fileTabsEnabled: boolean;
  openIssueGallery: (src: string) => boolean;
}

export interface EmbeddedTaskPanelHost {
  /** Task ID or identifier to load in place of route params. */
  taskRef: string;
  /** Optional target hash (e.g. #interaction-..., #comment-..., #document-...) to apply inside the embedded task. */
  targetHash?: string | null;
  /** Monotonic key that changes whenever a link targets a hash inside this embedded task. */
  targetHashKey?: number;
  /** True when targetHash's document deep-link has already been applied for targetHashKey. */
  documentHashHandled?: boolean;
  /** Notifies the host that targetHashKey's document deep-link has been applied so remounts do not replay it. */
  onDocumentHashHandled?: (hashKey: number) => void;
  /** True when targetHash's attachment deep-link has already been applied for targetHashKey. */
  attachmentHashHandled?: boolean;
  /** Notifies the host that targetHashKey's attachment deep-link has been applied so remounts do not replay it. */
  onAttachmentHashHandled?: (hashKey: number) => void;
  /** Opens any right-panel resource inside the same right panel with a breadcrumb. */
  onOpenPanelView: (view: RightTaskSubView) => void;
  /** Reports loaded issue metadata & sub-panel context to the right-panel host. */
  onSubPanelContextChange?: (context: EmbeddedTaskSubPanelContext | null) => void;
  /** Currently active docked plugin panel ID for this embedded task, if any. */
  activePluginPanelId?: string | null;
  /** Return a docked plugin panel back to inline chat. */
  onClosePluginPanel?: (panelId: string) => void;
  opensTasksOnClick?: boolean;
  /** Invoked when the embedded task is hidden so the right panel closes or pops without navigating the center page. */
  onTaskHidden?: () => void;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Allocates strictly decreasing negative hash keys for nested/subview task opens
 * so they can never collide with positive root `initialHashKey` values (1, 2, ...)
 * or repeat across remounts.
 */
let nextNestedRightTaskHashKey = 0;

export function allocateRightTaskHashKey(): number {
  nextNestedRightTaskHashKey -= 1;
  return nextNestedRightTaskHashKey;
}

export function rightTaskEntryId(ownerTaskRef: string, view: RightTaskSubView): string {
  switch (view.kind) {
    case "task":
      return `task:${view.taskRef}`;
    case "properties":
      return `${ownerTaskRef}:properties`;
    case "subtasks":
      return `${ownerTaskRef}:subtasks`;
    case "artifacts":
      return `${ownerTaskRef}:artifacts`;
    case "issue-document": {
      const revisionSuffix = view.revisionId
        ? `:${view.revisionId}`
        : view.revisionNumber != null
          ? `:rev-${view.revisionNumber}`
          : "";
      return `${ownerTaskRef}:document:${view.documentIssueId ? `${view.documentIssueId}:` : ""}${view.documentKey}${revisionSuffix}`;
    }
    case "attachment":
      return `${ownerTaskRef}:attachment:${view.attachmentId}`;
    case "record":
      return `${ownerTaskRef}:record:${view.recordId}`;
    case "skill":
      return `${ownerTaskRef}:skill:${view.skillId}`;
    case "browser":
      return `${ownerTaskRef}:browser:${view.browserId}`;
    case "files-browser":
      return `${ownerTaskRef}:files-browser`;
    case "workspace-file": {
      const scope = view.projectId && view.workspaceId ? `${view.projectId}:${view.workspaceId}` : view.workspace;
      return `${ownerTaskRef}:workspace-file:${scope}:${view.path}`;
    }
    case "plugin-panel":
      return `${ownerTaskRef}:plugin:${view.panelId}`;
  }
}

export function createRightTaskStack(
  rootTaskRef: string,
  title?: string | null,
  hash?: string | null,
  hashKey?: number,
): RightTaskStackEntry[] {
  const view: RightTaskSubView = {
    kind: "task",
    taskRef: rootTaskRef,
    title: title ?? null,
    ...(hash ? { hash, hashKey: hashKey ?? 1 } : {}),
  };
  return [{
    id: rightTaskEntryId(rootTaskRef, view),
    ownerTaskRef: rootTaskRef,
    view,
  }];
}

/**
 * Push a view onto the right-panel breadcrumb stack.
 *
 * - If the target entry already exists earlier in the stack, unwind back to it
 *   (and refresh its payload) instead of creating a cycle.
 * - If the top entry is the same entry ID, update its payload in place (e.g.,
 *   jumping to a new line in the same workspace file or updating files-browser
 *   query state).
 */
export function pushRightTaskView(
  stack: readonly RightTaskStackEntry[],
  ownerTaskRef: string,
  view: RightTaskSubView,
  knownTaskAliases?: ReadonlyMap<string, readonly string[]>,
): RightTaskStackEntry[] {
  const nextOwner = view.kind === "task" ? view.taskRef : ownerTaskRef;
  const id = rightTaskEntryId(nextOwner, view);

  const existingIndex = stack.findIndex((entry) => {
    if (entry.id === id) return true;
    if (view.kind === "task" && entry.view.kind === "task") {
      const aliases = knownTaskAliases?.get(entry.view.taskRef);
      if (aliases?.includes(view.taskRef)) return true;
      const incomingAliases = knownTaskAliases?.get(view.taskRef);
      if (incomingAliases?.includes(entry.view.taskRef)) return true;
    }
    return false;
  });

  if (existingIndex >= 0) {
    const existing = stack[existingIndex]!;
    return [
      ...stack.slice(0, existingIndex),
      { ...existing, view },
    ];
  }

  return [...stack, { id, ownerTaskRef: nextOwner, view }];
}

export function popRightTaskStackTo(
  stack: readonly RightTaskStackEntry[],
  index: number,
): RightTaskStackEntry[] {
  if (stack.length <= 1) return [...stack];
  const clamped = Math.max(0, Math.min(index, stack.length - 1));
  return stack.slice(0, clamped + 1);
}

export function popRightTaskStackOne(
  stack: readonly RightTaskStackEntry[],
): RightTaskStackEntry[] {
  if (stack.length <= 1) return [...stack];
  return stack.slice(0, -1);
}

export function activeRightTaskOwner(
  stack: readonly RightTaskStackEntry[],
): { index: number; taskRef: string; title?: string | null } {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const entry = stack[i]!;
    if (entry.view.kind === "task") {
      return { index: i, taskRef: entry.view.taskRef, title: entry.view.title };
    }
  }
  const first = stack[0];
  return {
    index: 0,
    taskRef: first?.ownerTaskRef ?? "",
    title: first?.view.kind === "task" ? first.view.title : null,
  };
}

export function rightTaskBreadcrumbLabel(
  entry: RightTaskStackEntry,
  resolvedIssues?: ReadonlyMap<string, Pick<Issue, "id" | "identifier" | "title">>,
): string {
  if (entry.view.kind === "task") {
    const resolved = resolvedIssues?.get(entry.view.taskRef);
    if (resolved?.identifier) return resolved.identifier;
    if (!UUID_PATTERN.test(entry.view.taskRef)) return entry.view.taskRef;
    return resolved?.title?.trim() || entry.view.title?.trim() || "Task";
  }
  return entry.view.label;
}

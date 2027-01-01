import type { WorkspaceFileSelector } from "@paperclipai/shared";
import type { SidePanelTabRecord, SidePanelTabsState } from "@/components/side-panel";

const STORAGE_VERSION = 1;
const MAX_TASK_STATES = 50;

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

export function shouldSuppressTaskPanelUntilPlan(input: {
  deferredPlanAvailable: boolean;
  panelBeforePlanOverride: boolean;
}) {
  return !input.deferredPlanAvailable && !input.panelBeforePlanOverride;
}

export interface OpenSkillPanelState {
  skill: { id: string; name: string };
  panelBeforePlanOverrideIssueId: string | null;
}

export function openSkillPanelState(
  current: Pick<OpenSkillPanelState, "panelBeforePlanOverrideIssueId">,
  skill: { id: string; name: string },
  issueId: string | null,
  panelSuppressedUntilPlan: boolean,
): OpenSkillPanelState {
  return {
    skill,
    panelBeforePlanOverrideIssueId:
      panelSuppressedUntilPlan && issueId ? issueId : current.panelBeforePlanOverrideIssueId,
  };
}

export type TaskSidePanelTabPayload =
  | { kind: "browser"; browserId: string }
  | { kind: "plugin-panel"; pluginKey: string; slotId: string; entityId: string }
  | { kind: "properties" }
  | { kind: "subtasks" }
  | { kind: "artifacts" }
  | { kind: "agent-tasks"; taskRef?: string; taskTitle?: string | null; taskHash?: string | null }
  | { kind: "attachment"; attachmentId: string }
  | { kind: "skill"; skillId: string }
  | { kind: "record"; recordId: string }
  | { kind: "task"; taskRef: string; hash?: string | null }
  | { kind: "issue-document"; documentKey: string; revisionId?: string; revisionNumber?: number; documentIssueId?: string }
  | {
      kind: "files-browser";
      query: string | null;
      folderPath: string | null;
      projectId: string | null;
      workspaceId: string | null;
    }
  | {
      kind: "workspace-file";
      path: string;
      workspace: WorkspaceFileSelector;
      projectId: string | null;
      workspaceId: string | null;
      line: number | null;
      column: number | null;
    };

export interface StoredTaskSidePanelState {
  state: SidePanelTabsState<TaskSidePanelTabPayload>;
  launcherOpen: boolean;
  userInteracted: boolean;
  autoPlanHandled: boolean;
  updatedAt: number;
}

interface TaskSidePanelStore {
  version: number;
  tasks: Record<string, StoredTaskSidePanelState>;
}

function storageKey(accountScope: string, companyId: string) {
  return `paperclip:task-side-panel:v${STORAGE_VERSION}:${accountScope}:${companyId}`;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nullableString(value: unknown): string | null | undefined {
  return value === null ? null : typeof value === "string" ? value : undefined;
}

function positiveInteger(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function parsePayload(value: unknown): TaskSidePanelTabPayload | null {
  const input = record(value);
  if (!input) return null;
  const kind = input.kind;
  if (kind === "browser") return typeof input.browserId === "string" && /^[0-9a-f-]{36}$/i.test(input.browserId) ? { kind, browserId: input.browserId } : null;
  if (kind === "plugin-panel") return [input.pluginKey, input.slotId, input.entityId].every(value => typeof value === "string" && value.length > 0)
    ? { kind, pluginKey: input.pluginKey as string, slotId: input.slotId as string, entityId: input.entityId as string } : null;
  if (kind === "properties") return { kind };
  if (kind === "subtasks") return { kind };
  if (kind === "artifacts") return { kind };
  if (kind === "agent-tasks") {
    const taskHash = typeof input.taskHash === "string" && input.taskHash.startsWith("#") && input.taskHash.length > 1
      ? input.taskHash
      : undefined;
    return typeof input.taskRef === "string" && input.taskRef.length > 0
      ? { kind, taskRef: input.taskRef, taskTitle: nullableString(input.taskTitle) ?? null, ...(taskHash ? { taskHash } : {}) }
      : { kind };
  }
  if (kind === "attachment") {
    return typeof input.attachmentId === "string" && input.attachmentId.length > 0 ? { kind, attachmentId: input.attachmentId } : null;
  }
  if (kind === "skill") {
    return typeof input.skillId === "string" && input.skillId.length > 0 ? { kind, skillId: input.skillId } : null;
  }
  if (kind === "record") {
    return typeof input.recordId === "string" && input.recordId.length > 0 ? { kind, recordId: input.recordId } : null;
  }
  if (kind === "task") {
    const hash = typeof input.hash === "string" && input.hash.startsWith("#") && input.hash.length > 1
      ? input.hash
      : undefined;
    return typeof input.taskRef === "string" && input.taskRef.length > 0
      ? { kind, taskRef: input.taskRef, ...(hash ? { hash } : {}) }
      : null;
  }
  if (kind === "issue-document") {
    const revNum = positiveInteger(input.revisionNumber);
    return typeof input.documentKey === "string" && input.documentKey.length > 0
      ? {
          kind,
          documentKey: input.documentKey,
          ...(typeof input.revisionId === "string" ? { revisionId: input.revisionId } : {}),
          ...(typeof revNum === "number" ? { revisionNumber: revNum } : {}),
          ...(typeof input.documentIssueId === "string" && input.documentIssueId ? { documentIssueId: input.documentIssueId } : {}),
        }
      : null;
  }
  if (kind === "files-browser") {
    const query = nullableString(input.query);
    const folderPath = nullableString(input.folderPath);
    const projectId = nullableString(input.projectId);
    const workspaceId = nullableString(input.workspaceId);
    if ([query, folderPath, projectId, workspaceId].some((entry) => typeof entry === "undefined")) return null;
    return { kind, query: query!, folderPath: folderPath!, projectId: projectId!, workspaceId: workspaceId! };
  }
  if (kind === "workspace-file") {
    if (typeof input.path !== "string" || input.path.length === 0) return null;
    const workspace = input.workspace === "execution" || input.workspace === "project" ? input.workspace : "auto";
    const projectId = nullableString(input.projectId);
    const workspaceId = nullableString(input.workspaceId);
    const line = positiveInteger(input.line);
    const column = positiveInteger(input.column);
    if ([projectId, workspaceId, line, column].some((entry) => typeof entry === "undefined")) return null;
    return {
      kind,
      path: input.path,
      workspace,
      projectId: projectId!,
      workspaceId: workspaceId!,
      line: line!,
      column: column!,
    };
  }
  return null;
}

function parseTab(value: unknown, fileTabsEnabled: boolean): SidePanelTabRecord<TaskSidePanelTabPayload> | null {
  const input = record(value);
  if (!input || typeof input.id !== "string" || typeof input.type !== "string" || typeof input.label !== "string") return null;
  const payload = parsePayload(input.payload);
  if (!payload) return null;
  if (!fileTabsEnabled && (payload.kind === "files-browser" || payload.kind === "workspace-file")) return null;
  return {
    id: input.id,
    type: input.type,
    label: input.label,
    ariaLabel: typeof input.ariaLabel === "string" ? input.ariaLabel : undefined,
    closable: typeof input.closable === "boolean" ? input.closable : true,
    contentMode: input.contentMode === "full-bleed" || input.contentMode === "prose" ? input.contentMode : "padded",
    payload,
  };
}

function parseEntry(value: unknown, fileTabsEnabled: boolean): StoredTaskSidePanelState | null {
  const input = record(value);
  const rawState = record(input?.state);
  if (!input || !rawState || !Array.isArray(rawState.tabs)) return null;
  const seen = new Set<string>();
  const tabs = rawState.tabs.flatMap((raw) => {
    const tab = parseTab(raw, fileTabsEnabled);
    if (!tab || seen.has(tab.id)) return [];
    seen.add(tab.id);
    return [tab];
  });
  const requestedActive = typeof rawState.activeTabId === "string" ? rawState.activeTabId : null;
  return {
    state: {
      tabs,
      activeTabId: requestedActive && seen.has(requestedActive) ? requestedActive : tabs[0]?.id ?? null,
    },
    launcherOpen: input.launcherOpen === true,
    userInteracted: input.userInteracted === true,
    autoPlanHandled: input.autoPlanHandled === true,
    updatedAt: typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt) ? input.updatedAt : 0,
  };
}

function readStore(accountScope: string, companyId: string): TaskSidePanelStore {
  if (typeof window === "undefined") return { version: STORAGE_VERSION, tasks: {} };
  try {
    const parsed = record(JSON.parse(window.localStorage.getItem(storageKey(accountScope, companyId)) ?? "null"));
    if (parsed?.version !== STORAGE_VERSION || !record(parsed.tasks)) return { version: STORAGE_VERSION, tasks: {} };
    return { version: STORAGE_VERSION, tasks: parsed.tasks as Record<string, StoredTaskSidePanelState> };
  } catch {
    return { version: STORAGE_VERSION, tasks: {} };
  }
}

export function readTaskSidePanelState(
  accountScope: string,
  companyId: string,
  taskId: string,
  fileTabsEnabled: boolean,
): StoredTaskSidePanelState | null {
  return parseEntry(readStore(accountScope, companyId).tasks[taskId], fileTabsEnabled);
}

export function writeTaskSidePanelState(
  accountScope: string,
  companyId: string,
  taskId: string,
  entry: StoredTaskSidePanelState,
) {
  if (typeof window === "undefined") return;
  try {
    const store = readStore(accountScope, companyId);
    const tasks = { ...store.tasks, [taskId]: entry };
    const retained = Object.entries(tasks)
      .sort((left, right) => (right[1].updatedAt ?? 0) - (left[1].updatedAt ?? 0))
      .slice(0, MAX_TASK_STATES);
    window.localStorage.setItem(storageKey(accountScope, companyId), JSON.stringify({
      version: STORAGE_VERSION,
      tasks: Object.fromEntries(retained),
    } satisfies TaskSidePanelStore));
  } catch {
    // Storage is an enhancement; panel behavior stays usable when unavailable.
  }
}

export function taskPanelPropertiesTab(): SidePanelTabRecord<TaskSidePanelTabPayload> {
  return { id: "properties", type: "properties", label: "Properties", closable: true, contentMode: "padded", payload: { kind: "properties" } };
}

export function taskPanelSubtasksTab(): SidePanelTabRecord<TaskSidePanelTabPayload> {
  return { id: "subtasks", type: "subtasks", label: "Subtasks", closable: true, contentMode: "padded", payload: { kind: "subtasks" } };
}

/** Agent chats only: every task the conversation's agent has worked on. */
export function taskPanelAgentTasksTab(): SidePanelTabRecord<TaskSidePanelTabPayload> {
  return { id: "agent-tasks", type: "agent-tasks", label: "Tasks", closable: true, contentMode: "padded", payload: { kind: "agent-tasks" } };
}

export function taskPanelArtifactsTab(): SidePanelTabRecord<TaskSidePanelTabPayload> {
  return { id: "artifacts", type: "artifacts", label: "Artifacts", closable: true, contentMode: "padded", payload: { kind: "artifacts" } };
}

export function taskPanelSkillTab(skillId: string, label = "Skill"): SidePanelTabRecord<TaskSidePanelTabPayload> {
  return { id: `skill:${skillId}`, type: "skill", label, closable: true, contentMode: "prose", payload: { kind: "skill", skillId } };
}

export function taskPanelRecordTab(recordId: string, title?: string | null): SidePanelTabRecord<TaskSidePanelTabPayload> {
  const trimmed = title?.trim();
  return {
    id: `record:${recordId}`,
    type: "record",
    label: trimmed || "Record",
    ariaLabel: trimmed ? `Record: ${trimmed}` : undefined,
    closable: true,
    contentMode: "padded",
    payload: { kind: "record", recordId },
  };
}

const TASK_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function taskPanelTaskTab(taskRef: string, title?: string | null, hash?: string | null): SidePanelTabRecord<TaskSidePanelTabPayload> {
  const label = TASK_UUID_PATTERN.test(taskRef) ? title?.trim() || "Task" : taskRef;
  return {
    id: `task:${taskRef}`,
    type: "task",
    label,
    ariaLabel: title?.trim() && label !== title.trim() ? `${label}: ${title.trim()}` : undefined,
    closable: true,
    contentMode: "padded",
    payload: { kind: "task", taskRef, ...(hash ? { hash } : {}) },
  };
}

export function taskPanelDocumentTab(
  documentKey: string,
  label: string,
  revisionId?: string,
  documentIssueId?: string,
  revisionNumber?: number,
): SidePanelTabRecord<TaskSidePanelTabPayload> {
  const revisionSuffix = revisionId ? `:${revisionId}` : revisionNumber != null ? `:rev-${revisionNumber}` : "";
  return {
    id: `document:${documentIssueId ? `${documentIssueId}:` : ""}${documentKey}${revisionSuffix}`,
    type: "issue-document",
    label,
    closable: true,
    contentMode: "prose",
    payload: {
      kind: "issue-document",
      documentKey,
      ...(revisionId ? { revisionId } : {}),
      ...(revisionNumber != null ? { revisionNumber } : {}),
      ...(documentIssueId ? { documentIssueId } : {}),
    },
  };
}

export function taskPanelFilesTab(): SidePanelTabRecord<TaskSidePanelTabPayload> {
  return {
    id: "files",
    type: "files-browser",
    label: "Files",
    closable: true,
    contentMode: "full-bleed",
    payload: { kind: "files-browser", query: null, folderPath: null, projectId: null, workspaceId: null },
  };
}

export function taskPanelWorkspaceFileTab(input: {
  path: string;
  workspace?: WorkspaceFileSelector;
  projectId?: string | null;
  workspaceId?: string | null;
  line?: number | null;
  column?: number | null;
}): SidePanelTabRecord<TaskSidePanelTabPayload> {
  const projectId = input.projectId ?? null;
  const workspaceId = input.workspaceId ?? null;
  const scope = projectId && workspaceId ? `${projectId}:${workspaceId}` : input.workspace ?? "auto";
  return {
    id: `workspace-file:${scope}:${input.path}`,
    type: "workspace-file",
    label: input.path.split("/").filter(Boolean).at(-1) ?? input.path,
    ariaLabel: input.path,
    closable: true,
    contentMode: "full-bleed",
    payload: {
      kind: "workspace-file",
      path: input.path,
      workspace: input.workspace ?? "auto",
      projectId,
      workspaceId,
      line: input.line ?? null,
      column: input.column ?? null,
    },
  };
}

export function taskPanelAttachmentTab(attachmentId: string, title: string): SidePanelTabRecord<TaskSidePanelTabPayload> {
  return { id: `attachment:${attachmentId}`, type: "attachment", label: title, closable: true, contentMode: "full-bleed", payload: { kind: "attachment", attachmentId } };
}

export function taskPanelBrowserTab(browserId: string): SidePanelTabRecord<TaskSidePanelTabPayload> {
  return { id: `browser:${browserId}`, type: "browser", label: "Browser", closable: true, contentMode: "full-bleed", payload: { kind: "browser", browserId } };
}

export function taskPanelPluginTab(panel: { entityId: string; slot: { pluginKey: string; id: string; displayName: string } }): SidePanelTabRecord<TaskSidePanelTabPayload> {
  return { id: `plugin:${panel.slot.pluginKey}:${panel.slot.id}:${panel.entityId}`, type: "plugin-panel", label: panel.slot.displayName, closable: true, contentMode: "padded", payload: { kind: "plugin-panel", pluginKey: panel.slot.pluginKey, slotId: panel.slot.id, entityId: panel.entityId } };
}

type TaskPanelTabsState = SidePanelTabsState<TaskSidePanelTabPayload>;

export function carryableTaskPanelState(
  state: TaskPanelTabsState,
  source: { id: string },
): TaskPanelTabsState {
  const idMap = new Map<string, string>();
  const tabs = state.tabs.flatMap((tab) => {
    const { payload } = tab;
    if (payload.kind === "properties" || payload.kind === "subtasks" || payload.kind === "artifacts"
      || payload.kind === "task" || payload.kind === "skill" || payload.kind === "record") {
      idMap.set(tab.id, tab.id);
      return [tab];
    }
    if (payload.kind === "issue-document") {
      const pinned = taskPanelDocumentTab(
        payload.documentKey,
        tab.label,
        payload.revisionId,
        payload.documentIssueId ?? source.id,
        payload.revisionNumber,
      );
      idMap.set(tab.id, pinned.id);
      return [pinned];
    }
    return [];
  });
  return { tabs, activeTabId: (state.activeTabId && idMap.get(state.activeTabId)) ?? null };
}

const CARRY_WINDOW_MS = 10_000;
let carriedTaskPanelState: { taskRef: string; state: TaskPanelTabsState; at: number } | null = null;

export function carryTaskPanelStateTo(taskRef: string, state: TaskPanelTabsState, source: { id: string }): void {
  carriedTaskPanelState = { taskRef, state: carryableTaskPanelState(state, source), at: Date.now() };
}

export function readCarriedTaskPanelState(task: { id: string; identifier?: string | null }): TaskPanelTabsState | null {
  const carried = carriedTaskPanelState;
  if (!carried || Date.now() - carried.at >= CARRY_WINDOW_MS) return null;
  if (carried.taskRef !== task.id && carried.taskRef !== task.identifier) return null;
  const tabs = carried.state.tabs.filter((tab) =>
    !(tab.payload.kind === "task" && (tab.payload.taskRef === task.id || tab.payload.taskRef === task.identifier)));
  const activeTabId = tabs.some((tab) => tab.id === carried.state.activeTabId)
    ? carried.state.activeTabId
    : tabs.find((tab) => tab.id === "subtasks")?.id ?? tabs[0]?.id ?? null;
  return { tabs, activeTabId };
}

export function retireCarriedTaskPanelState(task: { id: string; identifier?: string | null }): void {
  const carried = carriedTaskPanelState;
  if (carried && (carried.taskRef === task.id || carried.taskRef === task.identifier)) carriedTaskPanelState = null;
}

export function resetCarriedTaskPanelStateForTests(): void {
  carriedTaskPanelState = null;
}

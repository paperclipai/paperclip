import type { SidePanelTabRecord } from "@/components/side-panel";
import { parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import {
  taskPanelAgentTasksTab,
  taskPanelArtifactsTab,
  taskPanelAttachmentTab,
  taskPanelBrowserTab,
  taskPanelDocumentTab,
  taskPanelFilesTab,
  taskPanelPluginTab,
  taskPanelPropertiesTab,
  taskPanelRecordTab,
  taskPanelSkillTab,
  taskPanelSubtasksTab,
  taskPanelTaskTab,
  type TaskSidePanelTabPayload,
} from "@/lib/task-side-panel-state";
import type { TaskPluginPanel } from "@/hooks/useTaskPluginPanels";
import { taskPluginPanelId } from "@/hooks/useTaskPluginPanels";

export const CHAT_PANEL_TAB_QUERY_PARAM = "tab";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISSUE_IDENTIFIER_PATTERN = /^[A-Z][A-Z0-9]*-\d+$/i;
const REVISION_NUMBER_PATTERN = /^rev-([1-9]\d*)$/;

const FILE_VIEWER_QUERY_PARAMS = [
  "file",
  "line",
  "column",
  "workspace",
  "projectId",
  "workspaceId",
  "browse",
  "q",
  "folder",
] as const;

export type ParsedChatPanelTab =
  | { kind: "agent-tasks" }
  | { kind: "artifacts" }
  | { kind: "properties" }
  | { kind: "subtasks" }
  | { kind: "files-browser" }
  | { kind: "task"; taskRef: string }
  | {
      kind: "issue-document";
      documentKey: string;
      revisionId?: string;
      revisionNumber?: number;
      documentIssueId?: string;
    }
  | { kind: "attachment"; attachmentId: string }
  | { kind: "record"; recordId: string }
  | { kind: "skill"; skillId: string }
  | { kind: "browser"; browserId: string }
  | { kind: "plugin-panel"; pluginKey: string; slotId: string; entityId: string };

function isIssueOwnerRef(segment: string): boolean {
  return UUID_PATTERN.test(segment) || ISSUE_IDENTIFIER_PATTERN.test(segment);
}

/**
 * Serialize a TaskSidePanel tab payload into the canonical `?tab=` query param value.
 * Returns `null` for workspace-file and files-browser tabs, which are already
 * serialized by FileViewerContext (`?file=...` / `?browse=1`).
 */
export function serializeChatPanelTabParam(payload: TaskSidePanelTabPayload): string | null {
  switch (payload.kind) {
    case "agent-tasks":
      return payload.taskRef ? `task:${payload.taskRef}` : "tasks";
    case "artifacts":
      return "artifacts";
    case "properties":
      return "properties";
    case "subtasks":
      return "subtasks";
    case "task":
      return payload.taskRef ? `task:${payload.taskRef}` : null;
    case "issue-document": {
      if (!payload.documentKey) return null;
      const ownerPrefix = payload.documentIssueId ? `@${payload.documentIssueId}:` : "";
      const revisionSuffix = payload.revisionId
        ? `:${payload.revisionId}`
        : payload.revisionNumber != null
          ? `:rev-${payload.revisionNumber}`
          : "";
      return `document:${ownerPrefix}${payload.documentKey}${revisionSuffix}`;
    }
    case "attachment":
      return payload.attachmentId ? `attachment:${payload.attachmentId}` : null;
    case "record":
      return payload.recordId ? `record:${payload.recordId}` : null;
    case "skill":
      return payload.skillId ? `skill:${payload.skillId}` : null;
    case "browser":
      return payload.browserId ? `browser:${payload.browserId}` : null;
    case "plugin-panel":
      return payload.pluginKey && payload.slotId && payload.entityId
        ? `plugin:${payload.pluginKey}:${payload.slotId}:${payload.entityId}`
        : null;
    case "files-browser":
    case "workspace-file":
      return null;
  }
}

/**
 * Parse a `?tab=` query parameter into a structured chat side-panel tab target.
 * Returns `null` for missing, empty, or invalid values so callers fall back gracefully.
 */
export function parseChatPanelTabParam(raw: string | null | undefined): ParsedChatPanelTab | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (lower === "tasks" || lower === "agent-tasks") return { kind: "agent-tasks" };
  if (lower === "artifacts") return { kind: "artifacts" };
  if (lower === "properties") return { kind: "properties" };
  if (lower === "subtasks") return { kind: "subtasks" };
  if (lower === "files") return { kind: "files-browser" };

  const colonIndex = trimmed.indexOf(":");
  if (colonIndex <= 0) return null;
  const prefix = trimmed.slice(0, colonIndex).toLowerCase();
  const rest = trimmed.slice(colonIndex + 1).trim();
  if (!rest) return null;

  if (prefix === "task") {
    return { kind: "task", taskRef: rest };
  }
  if (prefix === "attachment") {
    return { kind: "attachment", attachmentId: rest };
  }
  if (prefix === "record") {
    return { kind: "record", recordId: rest };
  }
  if (prefix === "skill") {
    return { kind: "skill", skillId: rest };
  }
  if (prefix === "browser") {
    return UUID_PATTERN.test(rest) ? { kind: "browser", browserId: rest } : null;
  }
  if (prefix === "plugin") {
    const parts = rest.split(":");
    if (parts.length !== 3 || parts.some((part) => part.trim().length === 0)) return null;
    return {
      kind: "plugin-panel",
      pluginKey: parts[0]!,
      slotId: parts[1]!,
      entityId: parts[2]!,
    };
  }
  if (prefix === "document") {
    const segments = rest.split(":");
    let documentIssueId: string | undefined;
    let revisionId: string | undefined;
    let revisionNumber: number | undefined;

    if (segments.length >= 2 && segments[0]!.startsWith("@")) {
      const candidateOwner = segments[0]!.slice(1);
      if (!isIssueOwnerRef(candidateOwner)) return null;
      documentIssueId = candidateOwner;
      segments.shift();
    }
    if (segments.length >= 2) {
      const last = segments[segments.length - 1]!;
      const revMatch = last.match(REVISION_NUMBER_PATTERN);
      if (revMatch) {
        const parsedNum = Number.parseInt(revMatch[1]!, 10);
        if (Number.isSafeInteger(parsedNum) && parsedNum > 0) {
          revisionNumber = parsedNum;
          segments.pop();
        }
      } else if (UUID_PATTERN.test(last)) {
        revisionId = segments.pop()!;
      }
    }
    if (!documentIssueId && segments.length >= 2 && isIssueOwnerRef(segments[0]!)) {
      documentIssueId = segments.shift()!;
    }
    const documentKey = segments.join(":").trim();
    if (!documentKey) return null;
    return {
      kind: "issue-document",
      documentKey,
      ...(revisionId ? { revisionId } : {}),
      ...(revisionNumber != null ? { revisionNumber } : {}),
      ...(documentIssueId ? { documentIssueId } : {}),
    };
  }

  return null;
}

export function readChatPanelTabFromSearch(search: string): ParsedChatPanelTab | null {
  const params = new URLSearchParams(search);
  return parseChatPanelTabParam(params.get(CHAT_PANEL_TAB_QUERY_PARAM));
}

export function writeChatPanelTabToSearch(
  currentSearch: string,
  tabParam: string | null,
  options?: { clearFileViewerParams?: boolean; chatAgentId?: string | null },
): string {
  const params = new URLSearchParams(currentSearch);
  if (options?.clearFileViewerParams) {
    for (const key of FILE_VIEWER_QUERY_PARAMS) {
      params.delete(key);
    }
  }
  if (tabParam) {
    params.set(CHAT_PANEL_TAB_QUERY_PARAM, tabParam);
    if (options?.chatAgentId) {
      params.set("chat", options.chatAgentId);
    }
  } else {
    params.delete(CHAT_PANEL_TAB_QUERY_PARAM);
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

/**
 * Determine whether `location.hash` should be cleared when switching to `payload`,
 * so a stale `#document-...` hash does not override the newly selected tab on reload.
 */
export function resolveHashForChatPanelTab(
  currentHash: string,
  payload: TaskSidePanelTabPayload | null,
  currentIssueId?: string | null,
): string {
  if (!currentHash) return "";
  const docHash = parseDocumentAnnotationHash(currentHash);
  if (!docHash) return currentHash;
  const payloadOwner = payload?.kind === "issue-document"
    ? (payload.documentIssueId ?? currentIssueId ?? undefined)
    : undefined;
  const hashOwner = docHash.documentIssueId ?? currentIssueId ?? undefined;
  if (
    payload?.kind === "issue-document" &&
    payload.documentKey === docHash.documentKey &&
    payloadOwner === hashOwner &&
    (payload.revisionId ?? undefined) === (docHash.revisionId ?? undefined) &&
    (payload.revisionNumber ?? undefined) === (docHash.revisionNumber ?? undefined)
  ) {
    return currentHash;
  }
  return "";
}

export interface HydrateChatPanelTabContext {
  conversationAgentId: string | null;
  coordinatorChat: boolean;
  fileTabsEnabled: boolean;
  subtasksAvailable: boolean;
  pluginPanels?: readonly TaskPluginPanel[];
  resolveDocumentLabel?: (documentKey: string, documentIssueId?: string) => string;
}

/**
 * Convert a parsed `?tab=` target into a concrete `SidePanelTabRecord` that can
 * be opened/activated in `TaskSidePanel`, or `null` if unavailable in this context.
 */
export function hydrateChatPanelTab(
  parsed: ParsedChatPanelTab,
  context: HydrateChatPanelTabContext,
): SidePanelTabRecord<TaskSidePanelTabPayload> | null {
  switch (parsed.kind) {
    case "agent-tasks":
      return context.conversationAgentId ? taskPanelAgentTasksTab() : null;
    case "artifacts":
      return taskPanelArtifactsTab();
    case "properties":
      return taskPanelPropertiesTab();
    case "subtasks":
      return context.subtasksAvailable ? taskPanelSubtasksTab() : null;
    case "files-browser":
      return context.fileTabsEnabled ? taskPanelFilesTab() : null;
    case "task":
      if (context.coordinatorChat) {
        return {
          ...taskPanelAgentTasksTab(),
          payload: { kind: "agent-tasks", taskRef: parsed.taskRef, taskTitle: null },
        };
      }
      return taskPanelTaskTab(parsed.taskRef);
    case "issue-document": {
      const label = context.resolveDocumentLabel
        ? context.resolveDocumentLabel(parsed.documentKey, parsed.documentIssueId)
        : parsed.documentKey === "plan"
          ? "Plan"
          : parsed.documentKey;
      return taskPanelDocumentTab(
        parsed.documentKey,
        label,
        parsed.revisionId,
        parsed.documentIssueId,
        parsed.revisionNumber,
      );
    }
    case "attachment":
      return taskPanelAttachmentTab(parsed.attachmentId, "Attachment");
    case "record":
      return taskPanelRecordTab(parsed.recordId);
    case "skill":
      return taskPanelSkillTab(parsed.skillId);
    case "browser":
      return taskPanelBrowserTab(parsed.browserId);
    case "plugin-panel": {
      const wantedId = `plugin:${parsed.pluginKey}:${parsed.slotId}:${parsed.entityId}`;
      const match = context.pluginPanels?.find((panel) => taskPluginPanelId(panel) === wantedId);
      return match ? taskPanelPluginTab(match) : null;
    }
  }
}

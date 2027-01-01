import {
  extractToolActionApprovalMetadata,
  type Approval,
  type DirectChatSummary,
  type HeartbeatRun,
  type InboxDismissal,
  type Issue,
  type JoinRequest,
  type ReceivedChatShareSummary,
  type ToolActionApprovalMetadata,
} from "@paperclipai/shared";
import {
  applyIssueFilters,
  defaultIssueFilterState,
  normalizeIssueFilterState,
  type IssueFilterState,
  type IssueFilterWorkspaceContext,
} from "./issue-filters";
import { formatAssigneeUserLabel } from "./assignees";

import {
  DISMISSED_KEY,
  READ_ITEMS_KEY,
  INBOX_LAST_TAB_KEY,
  normalizeTimestamp,
  loadDismissedInboxAlerts,
  saveDismissedInboxAlerts,
  buildInboxDismissedAtByKey,
  loadReadInboxItems,
  saveReadInboxItems,
  loadLastInboxTab,
  type InboxTab,
} from "./inbox-storage";
export {
  DISMISSED_KEY,
  READ_ITEMS_KEY,
  INBOX_LAST_TAB_KEY,
  normalizeTimestamp,
  loadDismissedInboxAlerts,
  saveDismissedInboxAlerts,
  buildInboxDismissedAtByKey,
  loadReadInboxItems,
  saveReadInboxItems,
  loadLastInboxTab,
  type InboxTab,
};

export const ACTIONABLE_APPROVAL_STATUSES = new Set(["pending", "revision_requested"]);
export const INBOX_ISSUE_COLUMNS_KEY = "paperclip:inbox:issue-columns";
export const INBOX_NESTING_KEY = "paperclip:inbox:nesting";
export const INBOX_GROUP_BY_KEY = "paperclip:inbox:group-by";
export const INBOX_FILTER_PREFERENCES_KEY_PREFIX = "paperclip:inbox:filters";
export const INBOX_COLLAPSED_GROUPS_KEY_PREFIX = "paperclip:inbox:collapsed-groups";
export const INBOX_COLLAPSED_PARENTS_KEY_PREFIX = "paperclip:inbox:collapsed-parents";
export type InboxCategoryFilter =
  | "everything"
  | "issues_i_touched"
  | "join_requests"
  | "shared_messages"
  | "approvals"
  | "failed_runs"
  | "alerts";
export type InboxApprovalFilter = "all" | "actionable" | "resolved";
export type InboxWorkItemGroupBy = "none" | "type" | "assignee" | "project" | "workspace";
export const inboxIssueColumns = [
  "status",
  "id",
  "assignee",
  "kickedOffBy",
  "project",
  "workspace",
  "parent",
  "labels",
  "updated",
] as const;
export type InboxIssueColumn = (typeof inboxIssueColumns)[number];
export const DEFAULT_INBOX_ISSUE_COLUMNS: InboxIssueColumn[] = ["status", "id", "updated"];
export interface InboxFilterPreferences {
  allCategoryFilter: InboxCategoryFilter;
  allApprovalFilter: InboxApprovalFilter;
  issueFilters: IssueFilterState;
}
export type InboxWorkItem =
  | {
      kind: "issue";
      timestamp: number;
      issue: Issue;
    }
  | {
      kind: "approval";
      timestamp: number;
      approval: Approval;
    }
  | {
      kind: "failed_run";
      timestamp: number;
      run: HeartbeatRun;
    }
  | {
      kind: "join_request";
      timestamp: number;
      joinRequest: JoinRequest;
    }
  | {
      kind: "chat_share";
      timestamp: number;
      share: ReceivedChatShareSummary;
    }
  | {
      kind: "direct_chat";
      timestamp: number;
      chat: UnreadDirectChat;
    };

/** A conversation with a person that holds a text message the viewer has not read. */
export type UnreadDirectChat = DirectChatSummary & { unreadText: NonNullable<DirectChatSummary["unreadText"]> };

export interface InboxWorkItemGroup {
  key: string;
  label: string | null;
  items: InboxWorkItem[];
}

export type InboxSearchSection = "none" | "archived" | "other";

export interface InboxGroupedSection {
  key: string;
  label: string | null;
  displayItems: InboxWorkItem[];
  childrenByIssueId: Map<string, Issue[]>;
  searchSection: InboxSearchSection;
}

export interface InboxKeyboardGroupSection {
  key: string;
  label?: string | null;
  displayItems: InboxWorkItem[];
  childrenByIssueId: ReadonlyMap<string, Issue[]>;
}

export type InboxKeyboardNavEntry =
  | {
      type: "group";
      groupKey: string;
      label: string;
      collapsed: boolean;
    }
  | {
      type: "top";
      itemKey: string;
      item: InboxWorkItem;
    }
  | {
      type: "child";
      issueId: string;
      issue: Issue;
    };

/** The task an Inbox row shows, or null for a group header or a row that is not a task. */
export function inboxNavEntryTask(entry: InboxKeyboardNavEntry) {
  return entry.type === "child" ? entry.issue : entry.type === "top" && entry.item.kind === "issue" ? entry.item.issue : null;
}

export interface InboxProjectWorkspaceLookup {
  name: string;
  projectId?: string | null;
}

export interface InboxExecutionWorkspaceLookup {
  name: string;
  mode: "shared_workspace" | "isolated_workspace" | "operator_branch" | "adapter_managed" | "cloud_sandbox";
  projectWorkspaceId: string | null;
  projectId?: string | null;
}

export interface InboxWorkspaceGroupingOptions {
  executionWorkspaceById?: ReadonlyMap<string, InboxExecutionWorkspaceLookup>;
  projectWorkspaceById?: ReadonlyMap<string, InboxProjectWorkspaceLookup>;
  defaultProjectWorkspaceIdByProjectId?: ReadonlyMap<string, string>;
  projectById?: ReadonlyMap<string, { name: string | null | undefined }>;
  agentById?: ReadonlyMap<string, string | null | undefined>;
  userLabelById?: ReadonlyMap<string, string>;
  currentUserId?: string | null;
}

export interface InboxIssueGroupCreateDefaults {
  projectId?: string;
  projectWorkspaceId?: string;
  executionWorkspaceId?: string;
  executionWorkspaceMode?: string;
  assigneeAgentId?: string;
  assigneeUserId?: string;
}

const defaultInboxFilterPreferences: InboxFilterPreferences = {
  allCategoryFilter: "everything",
  allApprovalFilter: "actionable",
  issueFilters: defaultIssueFilterState,
};

function normalizeInboxCategoryFilter(value: unknown): InboxCategoryFilter {
  return value === "issues_i_touched"
    || value === "join_requests"
    || value === "shared_messages"
    || value === "approvals"
    || value === "failed_runs"
    || value === "alerts"
    ? value
    : "everything";
}

export function normalizeInboxApprovalFilter(value: unknown): InboxApprovalFilter {
  return value === "resolved" ? "resolved" : "actionable";
}

function getInboxFilterPreferencesStorageKey(companyId: string | null | undefined): string | null {
  if (!companyId) return null;
  return `${INBOX_FILTER_PREFERENCES_KEY_PREFIX}:${companyId}`;
}

function getInboxCollapsedGroupsStorageKey(companyId: string | null | undefined): string | null {
  if (!companyId) return null;
  return `${INBOX_COLLAPSED_GROUPS_KEY_PREFIX}:${companyId}`;
}

function getInboxCollapsedParentsStorageKey(companyId: string | null | undefined): string | null {
  if (!companyId) return null;
  return `${INBOX_COLLAPSED_PARENTS_KEY_PREFIX}:${companyId}`;
}

export function loadInboxFilterPreferences(
  companyId: string | null | undefined,
): InboxFilterPreferences {
  const storageKey = getInboxFilterPreferencesStorageKey(companyId);
  if (!storageKey) {
    return {
      ...defaultInboxFilterPreferences,
      issueFilters: { ...defaultIssueFilterState },
    };
  }

  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) {
      return {
        ...defaultInboxFilterPreferences,
        issueFilters: { ...defaultIssueFilterState },
      };
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      allCategoryFilter: normalizeInboxCategoryFilter(parsed.allCategoryFilter),
      allApprovalFilter: normalizeInboxApprovalFilter(parsed.allApprovalFilter),
      issueFilters: {
        ...normalizeIssueFilterState(parsed.issueFilters),
        workspaces: [],
      },
    };
  } catch {
    return {
      ...defaultInboxFilterPreferences,
      issueFilters: { ...defaultIssueFilterState },
    };
  }
}

export function saveInboxFilterPreferences(
  companyId: string | null | undefined,
  preferences: InboxFilterPreferences,
) {
  const storageKey = getInboxFilterPreferencesStorageKey(companyId);
  if (!storageKey) return;

  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        allCategoryFilter: normalizeInboxCategoryFilter(preferences.allCategoryFilter),
        allApprovalFilter: normalizeInboxApprovalFilter(preferences.allApprovalFilter),
        issueFilters: {
          ...normalizeIssueFilterState(preferences.issueFilters),
          workspaces: [],
        },
      }),
    );
  } catch {
    // Ignore localStorage failures.
  }
}

export function loadCollapsedInboxGroupKeys(
  companyId: string | null | undefined,
): Set<string> {
  const storageKey = getInboxCollapsedGroupsStorageKey(companyId);
  if (!storageKey) return new Set();

  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : []);
  } catch {
    return new Set();
  }
}

export function saveCollapsedInboxGroupKeys(
  companyId: string | null | undefined,
  groupKeys: ReadonlySet<string>,
) {
  const storageKey = getInboxCollapsedGroupsStorageKey(companyId);
  if (!storageKey) return;

  try {
    localStorage.setItem(storageKey, JSON.stringify([...groupKeys]));
  } catch {
    // Ignore localStorage failures.
  }
}

export function loadCollapsedInboxParentIds(
  companyId: string | null | undefined,
): Set<string> {
  const storageKey = getInboxCollapsedParentsStorageKey(companyId);
  if (!storageKey) return new Set();

  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : []);
  } catch {
    return new Set();
  }
}

export function saveCollapsedInboxParentIds(
  companyId: string | null | undefined,
  parentIds: ReadonlySet<string>,
) {
  const storageKey = getInboxCollapsedParentsStorageKey(companyId);
  if (!storageKey) return;

  try {
    localStorage.setItem(storageKey, JSON.stringify([...parentIds]));
  } catch {
    // Ignore localStorage failures.
  }
}

export function isInboxEntityDismissed(
  dismissedAtByKey: ReadonlyMap<string, number>,
  itemKey: string,
  activityAt: string | Date | null | undefined,
): boolean {
  const dismissedAt = dismissedAtByKey.get(itemKey);
  if (dismissedAt == null) return false;
  return dismissedAt >= normalizeTimestamp(activityAt);
}

export function normalizeInboxIssueColumns(columns: Iterable<string | InboxIssueColumn>): InboxIssueColumn[] {
  const selected = new Set(columns);
  return inboxIssueColumns.filter((column) => selected.has(column));
}

export function getAvailableInboxIssueColumns(enableWorkspaceColumn: boolean): InboxIssueColumn[] {
  if (enableWorkspaceColumn) return [...inboxIssueColumns];
  return inboxIssueColumns.filter((column) => column !== "workspace");
}

export function loadInboxIssueColumns(): InboxIssueColumn[] {
  try {
    const raw = localStorage.getItem(INBOX_ISSUE_COLUMNS_KEY);
    if (raw === null) return DEFAULT_INBOX_ISSUE_COLUMNS;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_INBOX_ISSUE_COLUMNS;
    return normalizeInboxIssueColumns(parsed);
  } catch {
    return DEFAULT_INBOX_ISSUE_COLUMNS;
  }
}

export function saveInboxIssueColumns(columns: InboxIssueColumn[]) {
  try {
    localStorage.setItem(
      INBOX_ISSUE_COLUMNS_KEY,
      JSON.stringify(normalizeInboxIssueColumns(columns)),
    );
  } catch {
    // Ignore localStorage failures.
  }
}

export function loadInboxWorkItemGroupBy(): InboxWorkItemGroupBy {
  try {
    const raw = localStorage.getItem(INBOX_GROUP_BY_KEY);
    return raw === "type" || raw === "assignee" || raw === "project" || raw === "workspace" ? raw : "none";
  } catch {
    return "none";
  }
}

export function saveInboxWorkItemGroupBy(groupBy: InboxWorkItemGroupBy) {
  try {
    localStorage.setItem(INBOX_GROUP_BY_KEY, groupBy);
  } catch {
    // Ignore localStorage failures.
  }
}

export function shouldResetInboxWorkspaceGrouping(
  groupBy: InboxWorkItemGroupBy,
  isolatedWorkspacesEnabled: boolean,
  experimentalSettingsLoaded: boolean,
): boolean {
  return experimentalSettingsLoaded && groupBy === "workspace" && !isolatedWorkspacesEnabled;
}



export function matchesInboxIssueSearch(
  issue: Pick<Issue, "title" | "identifier" | "description" | "executionWorkspaceId" | "projectId" | "projectWorkspaceId"> & { id?: string },
  query: string,
  {
    isolatedWorkspacesEnabled = false,
    matchedIssueIds,
    executionWorkspaceById,
    projectWorkspaceById,
    defaultProjectWorkspaceIdByProjectId,
  }: InboxWorkspaceGroupingOptions & {
    isolatedWorkspacesEnabled?: boolean;
    matchedIssueIds?: ReadonlySet<string>;
  } = {},
): boolean {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return true;
  if (issue.id && matchedIssueIds?.has(issue.id)) return true;
  if (issue.title.toLowerCase().includes(normalizedQuery)) return true;
  if (issue.identifier?.toLowerCase().includes(normalizedQuery)) return true;
  if (issue.description?.toLowerCase().includes(normalizedQuery)) return true;
  if (!isolatedWorkspacesEnabled) return false;

  const workspaceName = resolveIssueWorkspaceName(issue, {
    executionWorkspaceById,
    projectWorkspaceById,
    defaultProjectWorkspaceIdByProjectId,
  });
  return workspaceName?.toLowerCase().includes(normalizedQuery) ?? false;
}

export function getArchivedInboxSearchIssues({
  visibleIssues,
  searchableIssues,
  query,
  matchedIssueIds,
  isolatedWorkspacesEnabled = false,
  executionWorkspaceById,
  projectWorkspaceById,
  defaultProjectWorkspaceIdByProjectId,
}: {
  visibleIssues: Issue[];
  searchableIssues: Issue[];
  query: string;
  matchedIssueIds?: ReadonlySet<string>;
  isolatedWorkspacesEnabled?: boolean;
  executionWorkspaceById?: ReadonlyMap<string, InboxExecutionWorkspaceLookup>;
  projectWorkspaceById?: ReadonlyMap<string, InboxProjectWorkspaceLookup>;
  defaultProjectWorkspaceIdByProjectId?: ReadonlyMap<string, string>;
}): Issue[] {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return [];

  const visibleIssueIds = new Set(visibleIssues.map((issue) => issue.id));
  return searchableIssues
    .filter((issue) => !visibleIssueIds.has(issue.id))
    .filter((issue) =>
      matchesInboxIssueSearch(issue, normalizedQuery, {
        matchedIssueIds,
        isolatedWorkspacesEnabled,
        executionWorkspaceById,
        projectWorkspaceById,
        defaultProjectWorkspaceIdByProjectId,
      }),
    )
    .sort(sortIssuesByMostRecentActivity);
}

export function getInboxSearchSupplementIssues({
  query,
  filteredWorkItems,
  archivedSearchIssues,
  remoteIssues,
  issueFilters,
  currentUserId,
  enableAgentCreatedVisibilityFilter = false,
  liveIssueIds,
  issueFilterContext = {},
}: {
  query: string;
  filteredWorkItems: InboxWorkItem[];
  archivedSearchIssues: Issue[];
  remoteIssues: Issue[];
  issueFilters: IssueFilterState;
  currentUserId?: string | null;
  enableAgentCreatedVisibilityFilter?: boolean;
  liveIssueIds?: ReadonlySet<string>;
  issueFilterContext?: IssueFilterWorkspaceContext;
}): Issue[] {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return [];
  const visibleIssueIds = new Set([
    ...filteredWorkItems
      .filter((item): item is Extract<InboxWorkItem, { kind: "issue" }> => item.kind === "issue")
      .map((item) => item.issue.id),
    ...archivedSearchIssues.map((issue) => issue.id),
  ]);
  return applyIssueFilters(
    remoteIssues,
    issueFilters,
    currentUserId,
    enableAgentCreatedVisibilityFilter,
    liveIssueIds,
    issueFilterContext,
  )
    .filter((issue) => !visibleIssueIds.has(issue.id));
}

function formatDefaultWorkspaceGroupLabel(name: string | null | undefined): string {
  const normalizedName = name?.trim();
  return normalizedName ? `${normalizedName} (default)` : "Default workspace";
}

function resolveDefaultProjectWorkspaceInfo(
  issue: Pick<Issue, "projectId">,
  {
    projectWorkspaceById,
    defaultProjectWorkspaceIdByProjectId,
  }: Pick<InboxWorkspaceGroupingOptions, "projectWorkspaceById" | "defaultProjectWorkspaceIdByProjectId">,
): { id: string; label: string } | null {
  if (!issue.projectId) return null;
  const defaultProjectWorkspaceId = defaultProjectWorkspaceIdByProjectId?.get(issue.projectId) ?? null;
  if (!defaultProjectWorkspaceId) return null;
  return {
    id: defaultProjectWorkspaceId,
    label: formatDefaultWorkspaceGroupLabel(projectWorkspaceById?.get(defaultProjectWorkspaceId)?.name),
  };
}

export function resolveIssueWorkspaceName(
  issue: Pick<Issue, "executionWorkspaceId" | "projectId" | "projectWorkspaceId">,
  {
    executionWorkspaceById,
    projectWorkspaceById,
    defaultProjectWorkspaceIdByProjectId,
  }: InboxWorkspaceGroupingOptions,
): string | null {
  const defaultProjectWorkspaceId = issue.projectId
    ? defaultProjectWorkspaceIdByProjectId?.get(issue.projectId) ?? null
    : null;

  if (issue.executionWorkspaceId) {
    const executionWorkspace = executionWorkspaceById?.get(issue.executionWorkspaceId) ?? null;
    const linkedProjectWorkspaceId =
      executionWorkspace?.projectWorkspaceId ?? issue.projectWorkspaceId ?? null;
    const isDefaultSharedExecutionWorkspace =
      executionWorkspace?.mode === "shared_workspace" && linkedProjectWorkspaceId === defaultProjectWorkspaceId;
    if (isDefaultSharedExecutionWorkspace) return null;

    const workspaceName = executionWorkspace?.name;
    if (workspaceName) return workspaceName;
  }

  if (issue.projectWorkspaceId) {
    if (issue.projectWorkspaceId === defaultProjectWorkspaceId) return null;
    const workspaceName = projectWorkspaceById?.get(issue.projectWorkspaceId)?.name;
    if (workspaceName) return workspaceName;
  }

  return null;
}

export function resolveIssueWorkspaceGroup(
  issue: Pick<Issue, "executionWorkspaceId" | "projectId" | "projectWorkspaceId">,
  {
    executionWorkspaceById,
    projectWorkspaceById,
    defaultProjectWorkspaceIdByProjectId,
  }: InboxWorkspaceGroupingOptions = {},
): { key: string; label: string } {
  const defaultProjectWorkspace = resolveDefaultProjectWorkspaceInfo(issue, {
    projectWorkspaceById,
    defaultProjectWorkspaceIdByProjectId,
  });

  if (issue.executionWorkspaceId) {
    const executionWorkspace = executionWorkspaceById?.get(issue.executionWorkspaceId) ?? null;
    const linkedProjectWorkspaceId =
      executionWorkspace?.projectWorkspaceId ?? issue.projectWorkspaceId ?? null;
    const isDefaultSharedExecutionWorkspace =
      executionWorkspace?.mode === "shared_workspace"
      && linkedProjectWorkspaceId != null
      && linkedProjectWorkspaceId === defaultProjectWorkspace?.id;

    if (isDefaultSharedExecutionWorkspace && defaultProjectWorkspace) {
      return {
        key: `workspace:project:${defaultProjectWorkspace.id}`,
        label: defaultProjectWorkspace.label,
      };
    }

    const workspaceName = executionWorkspace?.name?.trim();
    if (workspaceName) {
      return {
        key: `workspace:execution:${issue.executionWorkspaceId}`,
        label: workspaceName,
      };
    }
  }

  if (issue.projectWorkspaceId) {
    if (issue.projectWorkspaceId === defaultProjectWorkspace?.id) {
      return {
        key: `workspace:project:${defaultProjectWorkspace.id}`,
        label: defaultProjectWorkspace.label,
      };
    }

    const workspaceName = projectWorkspaceById?.get(issue.projectWorkspaceId)?.name?.trim();
    if (workspaceName) {
      return {
        key: `workspace:project:${issue.projectWorkspaceId}`,
        label: workspaceName,
      };
    }
  }

  if (defaultProjectWorkspace) {
    return {
      key: `workspace:project:${defaultProjectWorkspace.id}`,
      label: defaultProjectWorkspace.label,
    };
  }

  return {
    key: "workspace:none",
    label: "No workspace",
  };
}

export function loadInboxNesting(): boolean {
  try {
    const raw = localStorage.getItem(INBOX_NESTING_KEY);
    return raw !== "false";
  } catch {
    return true;
  }
}

export function saveInboxNesting(enabled: boolean) {
  try {
    localStorage.setItem(INBOX_NESTING_KEY, String(enabled));
  } catch {
    // Ignore localStorage failures.
  }
}

export function resolveInboxNestingEnabled(preferenceEnabled: boolean, isMobile: boolean): boolean {
  return preferenceEnabled && !isMobile;
}

export function saveLastInboxTab(tab: InboxTab) {
  try {
    localStorage.setItem(INBOX_LAST_TAB_KEY, tab);
  } catch {
    // Ignore localStorage failures.
  }
}

export function isMineInboxTab(tab: InboxTab): boolean {
  return tab === "mine";
}

export function shouldShowCompanyAlerts(tab: InboxTab): boolean {
  return tab === "all";
}

export function resolveInboxSelectionIndex(
  previousIndex: number,
  itemCount: number,
): number {
  if (itemCount === 0) return -1;
  if (previousIndex < 0) return -1;
  return Math.min(previousIndex, itemCount - 1);
}

export function getInboxKeyboardSelectionIndex(
  previousIndex: number,
  itemCount: number,
  direction: "next" | "previous",
): number {
  if (itemCount === 0) return -1;
  if (previousIndex < 0) return 0;
  return direction === "next"
    ? Math.min(previousIndex + 1, itemCount - 1)
    : Math.max(previousIndex - 1, 0);
}

export { latestFailedRunsByAgent as getLatestFailedRunsByAgent } from "@paperclipai/shared";

export function issueLastActivityTimestamp(issue: Issue): number {
  const lastActivityAt = normalizeTimestamp(issue.lastActivityAt);
  if (lastActivityAt > 0) return lastActivityAt;

  const lastExternalCommentAt = normalizeTimestamp(issue.lastExternalCommentAt);
  if (lastExternalCommentAt > 0) return lastExternalCommentAt;

  return normalizeTimestamp(issue.updatedAt);
}

export function sortIssuesByMostRecentActivity(a: Issue, b: Issue): number {
  const activityDiff = issueLastActivityTimestamp(b) - issueLastActivityTimestamp(a);
  if (activityDiff !== 0) return activityDiff;
  return normalizeTimestamp(b.updatedAt) - normalizeTimestamp(a.updatedAt);
}

export function getRecentTouchedIssues(issues: Issue[]): Issue[] {
  return [...issues].sort(sortIssuesByMostRecentActivity);
}

export function getUnreadTouchedIssues(issues: Issue[]): Issue[] {
  return issues.filter((issue) => issue.isUnreadForMe);
}

/** Sorted distinct execution workspaces the given issue lists reference. */
export function collectReferencedExecutionWorkspaceIds(
  ...issueLists: ReadonlyArray<ReadonlyArray<Pick<Issue, "executionWorkspaceId">>>
): string[] {
  const ids = new Set<string>();
  for (const list of issueLists) {
    for (const issue of list) if (issue.executionWorkspaceId) ids.add(issue.executionWorkspaceId);
  }
  return [...ids].sort();
}

export function getApprovalsForTab(
  approvals: Approval[],
  tab: InboxTab,
  filter: InboxApprovalFilter,
  currentUserId?: string | null,
): Approval[] {
  const sortedApprovals = [...approvals].sort(
    (a, b) => normalizeTimestamp(b.updatedAt) - normalizeTimestamp(a.updatedAt),
  );

  if (tab === "mine") {
    return sortedApprovals.filter((approval) => isApprovalVisibleInMine(approval, currentUserId));
  }
  const includeHistory = tab === "all" && filter === "resolved";
  return sortedApprovals.filter((approval) => {
    const isActionable = ACTIONABLE_APPROVAL_STATUSES.has(approval.status);
    return includeHistory ? !isActionable : isActionable;
  });
}

export function isApprovalVisibleInMine(
  approval: Approval,
  _currentUserId?: string | null,
): boolean {
  return ACTIONABLE_APPROVAL_STATUSES.has(approval.status);
}

export function approvalActivityTimestamp(approval: Approval): number {
  const updatedAt = normalizeTimestamp(approval.updatedAt);
  if (updatedAt > 0) return updatedAt;
  return normalizeTimestamp(approval.createdAt);
}

export function getInboxWorkItems({
  issues,
  approvals,
  failedRuns = [],
  joinRequests = [],
  chatShares = [],
  directChats = [],
}: {
  issues: Issue[];
  approvals: Approval[];
  failedRuns?: HeartbeatRun[];
  joinRequests?: JoinRequest[];
  chatShares?: ReceivedChatShareSummary[];
  directChats?: UnreadDirectChat[];
}): InboxWorkItem[] {
  return [
    ...issues.map((issue) => ({
      kind: "issue" as const,
      timestamp: issueLastActivityTimestamp(issue),
      issue,
    })),
    ...approvals.map((approval) => ({
      kind: "approval" as const,
      timestamp: approvalActivityTimestamp(approval),
      approval,
    })),
    ...failedRuns.map((run) => ({
      kind: "failed_run" as const,
      timestamp: normalizeTimestamp(run.createdAt),
      run,
    })),
    ...joinRequests.map((joinRequest) => ({
      kind: "join_request" as const,
      timestamp: normalizeTimestamp(joinRequest.createdAt),
      joinRequest,
    })),
    ...chatShares.map((share) => ({
      kind: "chat_share" as const,
      timestamp: normalizeTimestamp(share.createdAt),
      share,
    })),
    ...directChats.map((chat) => ({
      kind: "direct_chat" as const,
      timestamp: normalizeTimestamp(chat.unreadText.latestAt),
      chat,
    })),
  ].sort((a, b) => {
    const timestampDiff = b.timestamp - a.timestamp;
    if (timestampDiff !== 0) return timestampDiff;

    if (a.kind === "issue" && b.kind === "issue") {
      return sortIssuesByMostRecentActivity(a.issue, b.issue);
    }
    if (a.kind === "approval" && b.kind === "approval") {
      return approvalActivityTimestamp(b.approval) - approvalActivityTimestamp(a.approval);
    }

    return a.kind === "approval" ? -1 : 1;
  });
}

const inboxWorkItemKindOrder: InboxWorkItem["kind"][] = [
  "issue",
  "approval",
  "failed_run",
  "join_request",
  "chat_share",
  "direct_chat",
];

const inboxWorkItemKindLabels: Record<InboxWorkItem["kind"], string> = {
  issue: "Tasks",
  approval: "Approvals",
  failed_run: "Failed runs",
  join_request: "Join requests",
  chat_share: "Shared messages",
  direct_chat: "Messages",
};

function resolveIssueAssigneeGroup(
  issue: Pick<Issue, "assigneeAgentId" | "assigneeUserId">,
  {
    agentById,
    currentUserId,
    userLabelById,
  }: Pick<InboxWorkspaceGroupingOptions, "agentById" | "currentUserId" | "userLabelById">,
): { key: string; label: string } {
  if (issue.assigneeAgentId) {
    const agentName = agentById?.get(issue.assigneeAgentId)?.trim();
    return {
      key: `assignee:agent:${issue.assigneeAgentId}`,
      label: agentName || issue.assigneeAgentId.slice(0, 8),
    };
  }

  if (issue.assigneeUserId) {
    return {
      key: `assignee:user:${issue.assigneeUserId}`,
      label: formatAssigneeUserLabel(issue.assigneeUserId, currentUserId, userLabelById) ?? "User",
    };
  }

  return { key: "assignee:none", label: "Unassigned" };
}

function resolveIssueProjectGroup(
  issue: Pick<Issue, "projectId">,
  { projectById }: Pick<InboxWorkspaceGroupingOptions, "projectById">,
): { key: string; label: string } {
  if (!issue.projectId) return { key: "project:none", label: "No project" };

  const projectName = projectById?.get(issue.projectId)?.name?.trim();
  return {
    key: `project:${issue.projectId}`,
    label: projectName || issue.projectId.slice(0, 8),
  };
}

function groupInboxWorkItemsByIssueGroup(
  items: InboxWorkItem[],
  resolveIssueGroup: (issue: Issue) => { key: string; label: string },
): InboxWorkItemGroup[] {
  const groups = new Map<string, { label: string; items: InboxWorkItem[]; latestTimestamp: number }>();
  for (const item of items) {
    const resolvedGroup = item.kind === "issue"
      ? resolveIssueGroup(item.issue)
      : { key: `kind:${item.kind}`, label: inboxWorkItemKindLabels[item.kind] };
    const existing = groups.get(resolvedGroup.key);
    if (existing) {
      existing.items.push(item);
      existing.latestTimestamp = Math.max(existing.latestTimestamp, item.timestamp);
    } else {
      groups.set(resolvedGroup.key, {
        label: resolvedGroup.label,
        items: [item],
        latestTimestamp: item.timestamp,
      });
    }
  }

  return [...groups.entries()]
    .map(([key, value]) => ({
      key,
      label: value.label,
      items: value.items,
      latestTimestamp: value.latestTimestamp,
    }))
    .sort((a, b) => {
      const timestampDiff = b.latestTimestamp - a.latestTimestamp;
      if (timestampDiff !== 0) return timestampDiff;
      return a.label.localeCompare(b.label);
    })
    .map(({ key, label, items: groupItems }) => ({
      key,
      label,
      items: groupItems,
    }));
}

export function groupInboxWorkItems(
  items: InboxWorkItem[],
  groupBy: InboxWorkItemGroupBy,
  options: InboxWorkspaceGroupingOptions = {},
): InboxWorkItemGroup[] {
  if (groupBy === "none") {
    return [{ key: "__all", label: null, items }];
  }

  if (groupBy === "workspace") {
    return groupInboxWorkItemsByIssueGroup(items, (issue) => resolveIssueWorkspaceGroup(issue, options));
  }

  if (groupBy === "assignee") {
    return groupInboxWorkItemsByIssueGroup(items, (issue) => resolveIssueAssigneeGroup(issue, options));
  }

  if (groupBy === "project") {
    return groupInboxWorkItemsByIssueGroup(items, (issue) => resolveIssueProjectGroup(issue, options));
  }

  const groups = new Map<InboxWorkItem["kind"], InboxWorkItem[]>();
  for (const item of items) {
    const existing = groups.get(item.kind) ?? [];
    existing.push(item);
    groups.set(item.kind, existing);
  }

  const orderedGroups: InboxWorkItemGroup[] = [];
  for (const kind of inboxWorkItemKindOrder) {
    const groupItems = groups.get(kind) ?? [];
    if (groupItems.length === 0) continue;
    orderedGroups.push({
        key: kind,
        label: inboxWorkItemKindLabels[kind],
        items: groupItems,
    });
  }
  return orderedGroups;
}

function stripInboxSearchGroupPrefix(groupKey: string) {
  return groupKey
    .replace(/^archived-search:/, "")
    .replace(/^other-search:/, "");
}

function firstIssueFromInboxWorkItems(items: InboxWorkItem[]): Issue | null {
  return items.find((item): item is InboxWorkItem & { kind: "issue" } => item.kind === "issue")?.issue ?? null;
}

function projectIdForProjectWorkspace(
  projectWorkspaceId: string | null | undefined,
  options: InboxWorkspaceGroupingOptions,
  fallbackIssue: Issue | null,
) {
  if (!projectWorkspaceId) return fallbackIssue?.projectId ?? null;
  return options.projectWorkspaceById?.get(projectWorkspaceId)?.projectId
    ?? (fallbackIssue?.projectWorkspaceId === projectWorkspaceId ? fallbackIssue.projectId : null);
}

export function buildInboxIssueGroupCreateDefaults(
  groupKey: string,
  groupBy: InboxWorkItemGroupBy,
  items: InboxWorkItem[],
  options: InboxWorkspaceGroupingOptions = {},
): InboxIssueGroupCreateDefaults | null {
  const fallbackIssue = firstIssueFromInboxWorkItems(items);
  if (!fallbackIssue) return null;

  const key = stripInboxSearchGroupPrefix(groupKey);
  if (groupBy === "project") {
    if (!key.startsWith("project:")) return {};
    const projectId = key.slice("project:".length);
    return projectId && projectId !== "none" ? { projectId } : {};
  }

  if (groupBy === "assignee") {
    if (key.startsWith("assignee:agent:")) {
      const assigneeAgentId = key.slice("assignee:agent:".length);
      return assigneeAgentId ? { assigneeAgentId } : {};
    }
    if (key.startsWith("assignee:user:")) {
      const assigneeUserId = key.slice("assignee:user:".length);
      return assigneeUserId ? { assigneeUserId } : {};
    }
    return {};
  }

  if (groupBy === "workspace") {
    if (key.startsWith("workspace:execution:")) {
      const executionWorkspaceId = key.slice("workspace:execution:".length);
      if (!executionWorkspaceId) return {};
      const executionWorkspace = options.executionWorkspaceById?.get(executionWorkspaceId) ?? null;
      const projectWorkspaceId = executionWorkspace?.projectWorkspaceId
        ?? (fallbackIssue.executionWorkspaceId === executionWorkspaceId ? fallbackIssue.projectWorkspaceId : null);
      const projectId = executionWorkspace?.projectId
        ?? projectIdForProjectWorkspace(projectWorkspaceId, options, fallbackIssue);
      return {
        executionWorkspaceId,
        executionWorkspaceMode: "reuse_existing",
        ...(projectId ? { projectId } : {}),
        ...(projectWorkspaceId ? { projectWorkspaceId } : {}),
      };
    }

    if (key.startsWith("workspace:project:")) {
      const projectWorkspaceId = key.slice("workspace:project:".length);
      if (!projectWorkspaceId) return {};
      const projectId = projectIdForProjectWorkspace(projectWorkspaceId, options, fallbackIssue);
      return {
        ...(projectId ? { projectId } : {}),
        projectWorkspaceId,
      };
    }
  }

  return {};
}

/**
 * Groups parent-child issues in a flat InboxWorkItem list.
 *
 * - Children whose parent is also in the list are removed from the top level
 *   and stored in `childrenByIssueId`.
 * - The parent's sort timestamp becomes max(parent, children) so that a group
 *   with a recently-updated child floats to the top.
 * - If a parent is absent (e.g. archived), children remain as independent roots.
 */
export function buildInboxNesting(items: InboxWorkItem[]): {
  displayItems: InboxWorkItem[];
  childrenByIssueId: Map<string, Issue[]>;
} {
  const issueItems: (InboxWorkItem & { kind: "issue" })[] = [];
  const nonIssueItems: InboxWorkItem[] = [];
  for (const item of items) {
    if (item.kind === "issue") issueItems.push(item as InboxWorkItem & { kind: "issue" });
    else nonIssueItems.push(item);
  }

  const issueIdSet = new Set(issueItems.map((i) => i.issue.id));
  const childrenByIssueId = new Map<string, Issue[]>();
  const childIds = new Set<string>();

  for (const item of issueItems) {
    const { issue } = item;
    if (issue.parentId && issueIdSet.has(issue.parentId)) {
      childIds.add(issue.id);
      const arr = childrenByIssueId.get(issue.parentId) ?? [];
      arr.push(issue);
      childrenByIssueId.set(issue.parentId, arr);
    }
  }

  const subtreeActivityTimestamp = (issue: Issue, seen: ReadonlySet<string> = new Set()): number => {
    const ownTimestamp = issueLastActivityTimestamp(issue);
    if (seen.has(issue.id)) return ownTimestamp;
    const nextSeen = new Set(seen);
    nextSeen.add(issue.id);
    const children = childrenByIssueId.get(issue.id) ?? [];
    if (children.length === 0) return ownTimestamp;
    return Math.max(
      ownTimestamp,
      ...children.map((child) => subtreeActivityTimestamp(child, nextSeen)),
    );
  };

  // Sort each child list by most recent descendant activity, not just direct issue activity.
  for (const children of childrenByIssueId.values()) {
    children.sort((a, b) => {
      const activityDiff = subtreeActivityTimestamp(b) - subtreeActivityTimestamp(a);
      if (activityDiff !== 0) return activityDiff;
      return sortIssuesByMostRecentActivity(a, b);
    });
  }

  // Build root issue items with group-adjusted timestamps
  const rootIssueItems: InboxWorkItem[] = issueItems
    .filter((item) => !childIds.has(item.issue.id))
    .map((item) => {
      const children = childrenByIssueId.get(item.issue.id);
      if (!children?.length) return item;
      const maxChildTs = Math.max(...children.map((child) => subtreeActivityTimestamp(child)));
      return { ...item, timestamp: Math.max(item.timestamp, maxChildTs) };
    });

  // Merge and re-sort
  const displayItems = [...rootIssueItems, ...nonIssueItems].sort((a, b) => {
    const diff = b.timestamp - a.timestamp;
    if (diff !== 0) return diff;
    if (a.kind === "issue" && b.kind === "issue") {
      return sortIssuesByMostRecentActivity(a.issue, b.issue);
    }
    return 0;
  });

  return { displayItems, childrenByIssueId };
}

export function buildGroupedInboxSections(
  items: InboxWorkItem[],
  groupBy: InboxWorkItemGroupBy,
  workspaceGrouping: InboxWorkspaceGroupingOptions,
  options?: { keyPrefix?: string; searchSection?: InboxSearchSection; nestingEnabled?: boolean },
): InboxGroupedSection[] {
  const keyPrefix = options?.keyPrefix ?? "";
  const searchSection = options?.searchSection ?? "none";
  const nestingEnabled = options?.nestingEnabled ?? false;
  if (searchSection !== "none" && items.length === 0) {
    return [];
  }

  return groupInboxWorkItems(items, groupBy, workspaceGrouping).map((group) => {
    const nestedGroup = nestingEnabled && group.items.some((item) => item.kind === "issue")
      ? buildInboxNesting(group.items)
      : { displayItems: group.items, childrenByIssueId: new Map<string, Issue[]>() };

    return {
      key: `${keyPrefix}${group.key}`,
      label: group.label,
      displayItems: nestedGroup.displayItems,
      childrenByIssueId: nestedGroup.childrenByIssueId,
      searchSection,
    };
  });
}

export function getInboxWorkItemKey(item: InboxWorkItem): string {
  if (item.kind === "issue") return `issue:${item.issue.id}`;
  if (item.kind === "approval") return `approval:${item.approval.id}`;
  if (item.kind === "failed_run") return `run:${item.run.id}`;
  if (item.kind === "chat_share") return `share:${item.share.id}`;
  if (item.kind === "direct_chat") return `dm:${item.chat.userId}`;
  return `join:${item.joinRequest.id}`;
}

/** A share is unread until its recipient opens it; the server holds that state. */
export function isChatShareUnread(share: Pick<ReceivedChatShareSummary, "readAt">): boolean {
  return share.readAt === null;
}

/**
 * What a share carries, in the words the share flow uses: "3 messages and
 * 1 artifact". Comments are messages; documents, work products and files are
 * artifacts.
 */
export function describeChatShareItems(counts: { messageCount: number; artifactCount: number }): string {
  const { messageCount: messages, artifactCount: artifacts } = counts;
  const parts = [
    messages > 0 ? `${messages} ${messages === 1 ? "message" : "messages"}` : null,
    artifacts > 0 ? `${artifacts} ${artifacts === 1 ? "artifact" : "artifacts"}` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" and ") : "0 messages";
}

/** Whether a share matches an Inbox search: its note or its source task. The list holds no shared content. */
export function matchesChatShareSearch(share: ReceivedChatShareSummary, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const haystack = [
    share.note,
    share.issueIdentifier,
    share.issueTitle,
  ];
  return haystack.some((value) => value?.toLowerCase().includes(normalizedQuery));
}

/**
 * The shares a tab shows. Mine hides archived shares, Unread keeps the ones
 * not opened yet, and Blocked never lists shares.
 */
export function getChatSharesForTab(
  shares: ReadonlyArray<ReceivedChatShareSummary>,
  tab: InboxTab,
  dismissedAtByKey: ReadonlyMap<string, number>,
): ReceivedChatShareSummary[] {
  if (tab === "blocked") return [];
  if (tab === "unread") return shares.filter(isChatShareUnread);
  if (tab === "mine") {
    return shares.filter((share) => !isInboxEntityDismissed(dismissedAtByKey, `share:${share.id}`, share.createdAt));
  }
  return [...shares];
}

/**
 * The conversations a tab shows: those with an unread text message. A row
 * leaves the Inbox when the conversation is read; Mine also hides the ones
 * archived since their newest message. Blocked never lists them.
 */
export function getUnreadDirectChatsForTab(
  chats: ReadonlyArray<DirectChatSummary>,
  tab: InboxTab,
  dismissedAtByKey: ReadonlyMap<string, number>,
): UnreadDirectChat[] {
  if (tab === "blocked") return [];
  const unread = chats.filter((chat): chat is UnreadDirectChat => chat.unreadText !== null);
  if (tab === "mine") {
    return unread.filter((chat) => !isInboxEntityDismissed(dismissedAtByKey, `dm:${chat.userId}`, chat.unreadText.latestAt));
  }
  return unread;
}

export interface ToolActionApprovalBatchEntry {
  kind: "tool_action_batch";
  batchKey: string;
  timestamp: number;
  approvals: Approval[];
  meta: ToolActionApprovalMetadata;
  /** First approval work item in this batch (for stable keyboard nav key alignment). */
  firstItem: InboxWorkItem;
  /** Nav index of the first approval in this batch so keyboard selection stays aligned. */
  firstNavIndex: number;
}

export type InboxDisplayWorkEntry =
  | {
      kind: "single";
      item: InboxWorkItem;
      navIndex: number;
    }
  | ToolActionApprovalBatchEntry;

function toolActionBatchGroupKey(approval: Approval, meta: ToolActionApprovalMetadata): string {
  const requesterKey = approval.requestedByAgentId ?? approval.requestedByUserId ?? "unknown";
  return `${meta.batchKey}:${requesterKey}`;
}

export interface PinnedToolActionBatch {
  companyId: string;
  groupKey: string;
  batch: ToolActionApprovalBatchEntry;
}

/**
 * Group ≥2 actionable `tool_gateway` approvals sharing `(task, app, action, requester)`
 * into a single collapsible Batch Decision Card, positioned at the most recent item
 * in the group.
 *
 * When `pinnedBatches` contains an active/errored batch snapshot belonging to the
 * current `(companyId, groupKey)`, that batch stays mounted in its owning group even
 * if live refetches reduce its pending item count below 2, ensuring mid-batch progress
 * and per-item errors never disappear — while never leaking across groups or companies.
 */
export function groupInboxItemsWithToolActionBatches(
  items: InboxWorkItem[],
  startNavIndex = 0,
  pinnedBatches?: Readonly<Record<string, PinnedToolActionBatch>>,
  scope?: { groupKey?: string; companyId?: string | null },
): InboxDisplayWorkEntry[] {
  const countsByBatchKey = new Map<string, number>();
  const metaByApprovalId = new Map<string, ToolActionApprovalMetadata>();
  const groupKeyByApprovalId = new Map<string, string>();
  const scopedPinnedBatches: ToolActionApprovalBatchEntry[] = [];
  const pinnedApprovalToBatch = new Map<string, ToolActionApprovalBatchEntry>();

  if (pinnedBatches) {
    for (const pinned of Object.values(pinnedBatches)) {
      if (scope?.groupKey !== undefined && pinned.groupKey !== scope.groupKey) continue;
      if (scope?.companyId !== undefined && pinned.companyId !== scope.companyId) continue;
      scopedPinnedBatches.push(pinned.batch);
      for (const approval of pinned.batch.approvals) {
        pinnedApprovalToBatch.set(approval.id, pinned.batch);
      }
    }
  }

  for (const item of items) {
    if (item.kind !== "approval") continue;
    if (!ACTIONABLE_APPROVAL_STATUSES.has(item.approval.status)) continue;
    const meta = extractToolActionApprovalMetadata(item.approval.payload);
    if (!meta) continue;
    const groupKey = toolActionBatchGroupKey(item.approval, meta);
    metaByApprovalId.set(item.approval.id, meta);
    groupKeyByApprovalId.set(item.approval.id, groupKey);
    countsByBatchKey.set(groupKey, (countsByBatchKey.get(groupKey) ?? 0) + 1);
  }

  const batchByKey = new Map<string, ToolActionApprovalBatchEntry>();
  const emittedPinnedKeys = new Set<string>();
  const entries: InboxDisplayWorkEntry[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const navIndex = startNavIndex + i;
    if (item.kind === "approval") {
      const pinnedMatch = pinnedApprovalToBatch.get(item.approval.id);
      if (pinnedMatch) {
        if (!emittedPinnedKeys.has(pinnedMatch.batchKey)) {
          emittedPinnedKeys.add(pinnedMatch.batchKey);
          entries.push({
            ...pinnedMatch,
            firstNavIndex: navIndex,
          });
        }
        continue;
      }

      const meta = metaByApprovalId.get(item.approval.id);
      const groupKey = groupKeyByApprovalId.get(item.approval.id);
      if (meta && groupKey && (countsByBatchKey.get(groupKey) ?? 0) >= 2) {
        const existing = batchByKey.get(groupKey);
        if (existing) {
          existing.approvals.push(item.approval);
        } else {
          const entry: ToolActionApprovalBatchEntry = {
            kind: "tool_action_batch",
            batchKey: groupKey,
            timestamp: item.timestamp,
            approvals: [item.approval],
            meta,
            firstItem: item,
            firstNavIndex: navIndex,
          };
          batchByKey.set(groupKey, entry);
          entries.push(entry);
        }
        continue;
      }
    }

    entries.push({
      kind: "single",
      item,
      navIndex,
    });
  }

  // Keep any scoped pinned batch whose items have all resolved/left `items` mounted
  // in its owning group only until dismissed.
  for (const pinned of scopedPinnedBatches) {
    if (!emittedPinnedKeys.has(pinned.batchKey)) {
      emittedPinnedKeys.add(pinned.batchKey);
      entries.unshift(pinned);
    }
  }

  return entries;
}

export function buildInboxKeyboardNavEntries(
  groupedSections: ReadonlyArray<InboxKeyboardGroupSection>,
  collapsedGroupKeys: ReadonlySet<string>,
  collapsedInboxParents: ReadonlySet<string>,
  pinnedToolActionBatches?: Readonly<Record<string, PinnedToolActionBatch>>,
  companyId?: string | null,
): InboxKeyboardNavEntry[] {
  const entries: InboxKeyboardNavEntry[] = [];

  for (const group of groupedSections) {
    const isCollapsed = collapsedGroupKeys.has(group.key);
    if (group.label) {
      entries.push({
        type: "group",
        groupKey: group.key,
        label: group.label,
        collapsed: isCollapsed,
      });
    }
    if (isCollapsed) continue;

    const addIssueChildren = (issueId: string, seen: ReadonlySet<string>) => {
      const children = group.childrenByIssueId.get(issueId);
      if (!children?.length || collapsedInboxParents.has(issueId)) return;

      for (const child of children) {
        if (seen.has(child.id)) continue;
        const nextSeen = new Set(seen);
        nextSeen.add(child.id);
        entries.push({
          type: "child",
          issueId: child.id,
          issue: child,
        });
        addIssueChildren(child.id, nextSeen);
      }
    };

    const displayEntries = groupInboxItemsWithToolActionBatches(
      group.displayItems,
      0,
      pinnedToolActionBatches,
      { groupKey: group.key, companyId },
    );
    for (const displayEntry of displayEntries) {
      if (displayEntry.kind === "tool_action_batch") {
        entries.push({
          type: "top",
          itemKey: `${group.key}:${getInboxWorkItemKey(displayEntry.firstItem)}`,
          item: displayEntry.firstItem,
        });
        continue;
      }

      const item = displayEntry.item;
      entries.push({
        type: "top",
        itemKey: `${group.key}:${getInboxWorkItemKey(item)}`,
        item,
      });

      if (item.kind !== "issue") continue;
      addIssueChildren(item.issue.id, new Set([item.issue.id]));
    }
  }

  return entries;
}

export function shouldShowInboxSection({
  tab,
  hasItems,
  showOnMine,
  showOnRecent,
  showOnUnread,
  showOnAll,
}: {
  tab: InboxTab;
  hasItems: boolean;
  showOnMine: boolean;
  showOnRecent: boolean;
  showOnUnread: boolean;
  showOnAll: boolean;
}): boolean {
  if (!hasItems) return false;
  if (tab === "mine") return showOnMine;
  if (tab === "recent") return showOnRecent;
  if (tab === "unread") return showOnUnread;
  return showOnAll;
}

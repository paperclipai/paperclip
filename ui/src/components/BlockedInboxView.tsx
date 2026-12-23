import { uiStyle } from "@/lib/ui-refresh";
import { AgentIdentity } from "@/components/AgentIdentity";
import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import type { Issue } from "@paperclipai/shared";
import { describeError } from "../api/errors";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { applyIssueFilters, countActiveIssueFilters, type IssueFilterState, type IssueFilterWorkspaceContext } from "../lib/issue-filters";
import { useIssueListPages } from "../hooks/useIssueListPages";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { TaskListPagination } from "./TaskListPagination";
import { useIssueUpdatedFilterNow } from "../hooks/useIssueUpdatedFilterNow";
import { resolveInboxIssueBlockerAttention } from "../lib/inbox-live-descendants";
import { hasStartedLiveRun } from "../lib/liveIssueIds";
import {
  blockedRowMatchesSearch,
  buildBlockedInboxRows,
  formatStoppedAge,
  groupBlockedInboxRows,
  sortBlockedInboxRows,
  type BlockedInboxGroupBy,
  type BlockedInboxIssueRow,
  type BlockedInboxSort,
} from "../lib/blockedInbox";
import { BlockedReasonChip } from "./BlockedReasonChip";
import { useQueryView } from "./QueryView";
import { IssueGroupHeader } from "./IssueGroupHeader";
import { IssueRow, type IssueRowPresentation } from "./IssueRow";
import { Identity } from "./Identity";
import { StatusIcon } from "./StatusIcon";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { taskStatusIconProps } from "@/lib/task-status-presentation";

interface BlockedInboxViewProps {
  companyId: string;
  searchQuery: string;
  agentNameById: ReadonlyMap<string, string>;
  agents?: import("./AgentAvatar").AvatarAgent[];
  userLabelById?: ReadonlyMap<string, string>;
  issueLinkState: unknown;
  groupBy: BlockedInboxGroupBy;
  sortBy: BlockedInboxSort;
  issueFilters: IssueFilterState;
  currentUserId: string | null;
  liveIssueIds: ReadonlySet<string>;
  subtreeLiveCounts: ReadonlyMap<string, number>;
  workspaceFilterContext: IssueFilterWorkspaceContext;
  showStatusColumn: boolean;
  showIdentifierColumn: boolean;
  showUpdatedColumn: boolean;
  presentation?: IssueRowPresentation;
}

const BLOCKED_LIST_LIMIT = 200;

export function BlockedInboxView({
  companyId,
  searchQuery,
  agentNameById,
  agents,
  userLabelById,
  issueLinkState,
  groupBy,
  sortBy,
  issueFilters,
  currentUserId,
  liveIssueIds,
  subtreeLiveCounts,
  workspaceFilterContext,
  showStatusColumn,
  showIdentifierColumn,
  showUpdatedColumn,
  presentation = "legacy",
}: BlockedInboxViewProps) {
  const [collapsedVariants, setCollapsedVariants] = useState<Set<string>>(() => new Set());

  const queryKey = useMemo(() => [...queryKeys.issues.listBlockedAttention(companyId), "live-descendant-summary", issueFilters.showAgentCreatedTasks, BLOCKED_LIST_LIMIT], [companyId, issueFilters.showAgentCreatedTasks]);
  const fetchPage = useCallback((offset: number, signal: AbortSignal) => issuesApi.list(companyId, {
    attention: "blocked", includeRoutineExecutions: true,
    includeAgentCreatedTasks: issueFilters.showAgentCreatedTasks, includeParticipatedTasks: true,
    includeBlockedInboxAttention: true, includeBlockedBy: true, includeLiveDescendantSummary: true,
    sortField: "updated", sortDir: "desc", limit: BLOCKED_LIST_LIMIT, offset,
  }, { signal }), [companyId, issueFilters.showAgentCreatedTasks]);
  const blockedQuery = useQuery({ queryKey, queryFn: ({ signal }) => fetchPage(0, signal) });
  const pages = useIssueListPages({ queryKey, query: blockedQuery, fetchPage, pageSize: BLOCKED_LIST_LIMIT });
  const { isLoading } = blockedQuery;
  const blockedIssues = pages.issues;
  const pagination = <TaskListPagination hasMore={pages.hasMore} isLoadingMore={pages.isLoadingMore}
    error={pages.loadMoreError} loadMore={pages.loadMore}
    autoLoad={!searchQuery.trim() && countActiveIssueFilters(issueFilters, true) === 0} />;
  const blockedView = useQueryView(blockedQuery);
  usePageContentReady(!isLoading && blockedView.kind !== "reconnecting");

  const allRows = useMemo(() => buildBlockedInboxRows(blockedIssues), [blockedIssues]);
  const filteredRows = useMemo(
    () => allRows.filter((row) => blockedRowMatchesSearch(row, searchQuery)),
    [allRows, searchQuery],
  );
  const updatedFilterNow = useIssueUpdatedFilterNow(blockedIssues, issueFilters.updatedWithin);
  const issueFilteredRows = useMemo(() => {
    const visibleIssueIds = new Set(
      applyIssueFilters(
        filteredRows.map((row) => row.issue),
        issueFilters,
        currentUserId,
        false,
        liveIssueIds,
        workspaceFilterContext,
        updatedFilterNow,
      ).map((issue) => issue.id),
    );
    return filteredRows.filter((row) => visibleIssueIds.has(row.issue.id));
  }, [currentUserId, filteredRows, issueFilters, liveIssueIds, workspaceFilterContext, updatedFilterNow]);
  const sortedRows = useMemo(() => sortBlockedInboxRows(issueFilteredRows, sortBy), [issueFilteredRows, sortBy]);
  const groups = useMemo(
    () => groupBlockedInboxRows(issueFilteredRows, sortBy),
    [issueFilteredRows, sortBy],
  );

  const toggleVariant = (variant: string) => {
    setCollapsedVariants((prev) => {
      const next = new Set(prev);
      if (next.has(variant)) next.delete(variant);
      else next.add(variant);
      return next;
    });
  };

  // A loaded list stays on screen through a failed refetch; an outage before
  // the first load shows the skeleton, and only a real failure shows copy.
  if (isLoading || blockedView.kind === "reconnecting") {
    return (
      <div data-testid="blocked-inbox-loading" className="space-y-3" aria-busy="true">
        {Array.from({ length: 3 }).map((_, groupIdx) => (
          <div key={groupIdx} className="space-y-1">
            <div className="h-4 w-40 animate-pulse rounded bg-muted/70" />
            {Array.from({ length: 2 }).map((__, rowIdx) => (
              <div
                key={rowIdx}
                className={cn(
                  "flex items-center gap-3 px-3 py-2.5 sm:px-4",
                  presentation === "legacy" && "border-b border-border/60",
                )}
              >
                <div className="h-3.5 w-3.5 animate-pulse rounded-full bg-muted" />
                <div className="h-4 w-16 animate-pulse rounded bg-muted/70" />
                <div className="h-4 w-32 animate-pulse rounded-md bg-muted/70" />
                <div className="h-4 flex-1 animate-pulse rounded bg-muted/60" />
                <div className="hidden h-3 w-24 animate-pulse rounded bg-muted/60 sm:block" />
              </div>
            ))}
          </div>
        ))}
      </div>
    );
  }

  if (blockedView.kind === "error") {
    return (
      <div
        data-testid="blocked-inbox-error"
        role="alert"
        className={`flex flex-col gap-2 rounded-md border ${uiStyle("border-amber-300/70 bg-amber-50/90 p-4 text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200", "border-warning/50 bg-warning-surface p-4 text-warning")}`}
      >
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="flex-1 space-y-1">
            <p className="text-sm font-medium">Couldn't load the Blocked tab.</p>
            <p className="text-xs opacity-80">
              Other Inbox tabs still work. {describeError(blockedView.error, { action: "load the Blocked tab" }).body}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={uiStyle("h-7 shrink-0 border-amber-400/70 bg-white/40 text-amber-900 hover:bg-white/70 dark:bg-amber-500/20 dark:text-amber-100", "h-7 shrink-0 border-warning/50 bg-background text-warning hover:bg-warning/10")}
            onClick={blockedView.retry}
            disabled={blockedView.isFetching}
          >
            {blockedView.isFetching ? "Trying…" : "Try again"}
          </Button>
        </div>
      </div>
    );
  }

  if (allRows.length === 0) {
    return (
      <div className="space-y-3"><Card
        data-testid="blocked-inbox-empty"
        className="items-center gap-3 border-border/70 bg-card/40 px-6 py-10 text-center"
      >
        <span className={`inline-flex h-10 w-10 items-center justify-center rounded-full ${uiStyle("bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300", "bg-success-surface text-success")}`}>
          <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">No work is stopped.</p>
          <p className="text-xs text-muted-foreground">
            Tasks that need a decision, recovery, or external action will appear here.
          </p>
        </div>
      </Card>{pagination}</div>
    );
  }

  if (groups.length === 0) {
    return (
      <div className="space-y-3">
        <Card
          data-testid="blocked-inbox-no-search-results"
          className="block border-border/70 bg-card/40 px-4 py-6 text-center text-sm text-muted-foreground"
        >
          No stopped items match your search.
        </Card>
        {pagination}
      </div>
    );
  }

  return (
    <div data-testid="blocked-inbox" className="space-y-3">
      <div className="overflow-hidden rounded-xl">
        {groupBy === "none" ? (
          sortedRows.map((row) => (
            <BlockedInboxRow
              key={row.issue.id}
              row={row}
              issueLinkState={issueLinkState}
              agentNameById={agentNameById} agents={agents}
              userLabelById={userLabelById}
              liveIssueIds={liveIssueIds}
              subtreeLiveCounts={subtreeLiveCounts}
              showStatusColumn={showStatusColumn}
              showIdentifierColumn={showIdentifierColumn}
              showUpdatedColumn={showUpdatedColumn}
              presentation={presentation}
            />
          ))
        ) : (
          groups.map((group) => {
            const isCollapsed = collapsedVariants.has(group.variant);
            return (
              <div key={group.variant} data-testid={`blocked-inbox-group-${group.variant}`}>
                <div className={presentation === "task" ? "rounded-lg px-3 sm:pl-0 sm:pr-4" : "px-3 sm:px-4"}>
                  <IssueGroupHeader
                    label={`${group.label} · ${group.rows.length}`}
                    collapsible
                    collapsed={isCollapsed}
                    onToggle={() => toggleVariant(group.variant)}
                  />
                </div>
                {!isCollapsed && (
                  <div>
                    {group.rows.map((row) => (
                      <BlockedInboxRow
                        key={row.issue.id}
                        row={row}
                        issueLinkState={issueLinkState}
                        agentNameById={agentNameById} agents={agents}
                        userLabelById={userLabelById}
                        liveIssueIds={liveIssueIds}
                        subtreeLiveCounts={subtreeLiveCounts}
                        showStatusColumn={showStatusColumn}
                        showIdentifierColumn={showIdentifierColumn}
                        showUpdatedColumn={showUpdatedColumn}
                        presentation={presentation}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      {pagination}
    </div>
  );
}

interface BlockedInboxRowProps {
  row: BlockedInboxIssueRow;
  issueLinkState: unknown;
  agentNameById: ReadonlyMap<string, string>;
  agents?: import("./AgentAvatar").AvatarAgent[];
  userLabelById?: ReadonlyMap<string, string>;
  liveIssueIds: ReadonlySet<string>;
  subtreeLiveCounts: ReadonlyMap<string, number>;
  showStatusColumn: boolean;
  showIdentifierColumn: boolean;
  showUpdatedColumn: boolean;
  presentation: IssueRowPresentation;
}

function resolveOwnerName(
  row: BlockedInboxIssueRow,
  agentNameById: ReadonlyMap<string, string>,
  userLabelById?: ReadonlyMap<string, string>,
): { label: string | null; isAgent: boolean } {
  const owner = row.attention.owner;
  if (owner.label) return { label: owner.label, isAgent: owner.type === "agent" };
  if (owner.agentId) {
    return { label: agentNameById.get(owner.agentId) ?? null, isAgent: true };
  }
  if (owner.userId) {
    return { label: userLabelById?.get(owner.userId) ?? null, isAgent: false };
  }
  return { label: null, isAgent: false };
}

function BlockedInboxRow({
  row,
  issueLinkState,
  agentNameById,
  agents,
  userLabelById,
  liveIssueIds,
  subtreeLiveCounts,
  showStatusColumn,
  showIdentifierColumn,
  showUpdatedColumn,
  presentation,
}: BlockedInboxRowProps) {
  const { label: ownerName, isAgent } = resolveOwnerName(row, agentNameById, userLabelById);
  const stoppedAge = formatStoppedAge(row.attention.stoppedSinceAt);
  const blockerAttention = resolveInboxIssueBlockerAttention(row.issue, {
    isLive: liveIssueIds.has(row.issue.id),
    loadedSubtreeLiveCount: subtreeLiveCounts.get(row.issue.id) ?? 0,
  });

  const desktopTrailing = (
    <span className="flex shrink-0 items-center gap-3 text-xs">
      <span
        className="hidden w-(--sz-10_5rem) shrink-0 justify-start sm:inline-flex"
        data-testid="blocked-row-reason-column"
      >
        <BlockedReasonChip
          reason={row.attention.reason}
          severity={row.attention.severity}
          className="max-w-full"
        />
      </span>
      {ownerName ? (
        <span className="hidden w-(--sz-150px) min-w-0 items-center text-muted-foreground sm:inline-flex">
          {isAgent ? <AgentIdentity agent={agents?.find((agent) => agent.id === row.attention.owner.agentId) ?? { id: row.attention.owner.agentId ?? undefined, name: ownerName }} size="xs" className="max-w-full" /> : <Identity name={ownerName} size="xs" className="max-w-full" />}
        </span>
      ) : (
        <span className="hidden w-(--sz-150px) shrink-0 sm:inline-flex" aria-hidden="true" />
      )}
      {presentation === "legacy" && showUpdatedColumn ? (
        <span className="hidden w-(--sz-5_75rem) text-right text-muted-foreground sm:inline" data-testid="blocked-row-age">
          {stoppedAge}
        </span>
      ) : null}
    </span>
  );

  const mobileMeta = (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
      {presentation === "legacy" && <span data-testid="blocked-row-age-mobile">{stoppedAge}</span>}
      {ownerName ? (
        <>
          {presentation === "legacy" && <span aria-hidden="true">·</span>}
          <span
            className={cn(isAgent ? "font-medium text-foreground/90" : null)}
            data-testid="blocked-row-owner-mobile"
          >
            {ownerName}
          </span>
        </>
      ) : null}
    </span>
  );

  return (
    <IssueRow
      issue={row.issue}
      issueLinkState={issueLinkState}
      presentation={presentation}
      showDivider={presentation === "legacy"}
      statusSlot={presentation === "task"
        ? showStatusColumn
          ? <StatusIcon {...taskStatusIconProps(row.issue)} blockerAttention={blockerAttention} live={hasStartedLiveRun(liveIssueIds, row.issue.id)} />
          : <span className="inline-flex size-4" aria-hidden="true" />
        : undefined}
      showIdentifier={presentation === "task" ? showIdentifierColumn : undefined}
      desktopMetaLeading={presentation === "legacy" ? (
        <BlockedRowDesktopMeta
          row={row}
          blockerAttention={blockerAttention}
          live={hasStartedLiveRun(liveIssueIds, row.issue.id)}
          showStatusColumn={showStatusColumn}
          showIdentifierColumn={showIdentifierColumn}
        />
      ) : undefined}
      mobileLeading={
        <span className="flex shrink-0 items-center gap-1.5 pt-px">
          <StatusIcon {...taskStatusIconProps(row.issue)} blockerAttention={blockerAttention} live={hasStartedLiveRun(liveIssueIds, row.issue.id)} />
        </span>
      }
      titleSuffix={
        <BlockedReasonChip
          reason={row.attention.reason}
          severity={row.attention.severity}
          className="ml-2 max-w-(--sz-12rem) align-middle sm:hidden"
        />
      }
      mobileMeta={mobileMeta}
      mobileTitleMeta={presentation === "task" ? <span data-testid="blocked-row-age-mobile">{stoppedAge}</span> : undefined}
      desktopTrailing={desktopTrailing}
      trailingMeta={presentation === "task" && showUpdatedColumn ? stoppedAge : null}
    />
  );
}

function BlockedRowDesktopMeta({
  row,
  blockerAttention,
  live,
  showStatusColumn,
  showIdentifierColumn,
}: {
  row: BlockedInboxIssueRow;
  blockerAttention: Issue["blockerAttention"] | null;
  live: boolean;
  showStatusColumn: boolean;
  showIdentifierColumn: boolean;
}) {
  const identifier = row.issue.identifier ?? row.issue.id.slice(0, 8);
  return (
    <span className="hidden shrink-0 items-center gap-2 sm:inline-flex">
      {showStatusColumn ? <StatusIcon {...taskStatusIconProps(row.issue)} blockerAttention={blockerAttention} live={live} /> : null}
      {showIdentifierColumn ? <span className="font-mono text-xs text-muted-foreground">{identifier}</span> : null}
    </span>
  );
}

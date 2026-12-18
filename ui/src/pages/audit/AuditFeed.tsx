import { uiStyle } from "@/lib/ui-refresh";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, ScrollText, ShieldAlert } from "lucide-react";
import type { Agent, AiSignInRemoval, BoardBootstrapSession, ManagedGoogleAccessRemoval } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Identity } from "@/components/Identity";
import { cn, relativeTime } from "@/lib/utils";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { formatActivityEntityLabel, formatActivityOutcome, formatActivityVerb } from "@/lib/activity-format";
import { buildCompanyUserProfileMap, type CompanyUserProfile } from "@/lib/company-members";
import { auditApi, type AuditActionRecord, type AuditActionFilters } from "@/api/audit";
import { accessApi, evaluateBoardAccessPermission } from "@/api/access";
import {
  boardAccessQueryOptions,
  hasBoardAccessPermissions,
  type BoardAccessCacheValue,
} from "@/api/board-access-query";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { useToastActions } from "@/context/ToastContext";
import { aiSignInRemovalNotice, googleAccessRemovalNotice } from "@/features/connections/googleAccessRemoval";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { companyAgentsQuery } from "@/lib/company-agents-query";

const PAGE_SIZE = 50;
const ALL = "__all";

/** Action-domain prefixes offered in the filter (server does a prefix match). */
const ACTION_DOMAINS: { value: string; label: string }[] = [
  { value: ALL, label: "All actions" },
  { value: "issue.", label: "Tasks" },
  { value: "agent.", label: "Agents" },
  { value: "heartbeat.", label: "Runs" },
  { value: "approval.", label: "Approvals" },
  { value: "project.", label: "Projects" },
  { value: "goal.", label: "Goals" },
  { value: "tool_", label: "Apps & tools" },
  { value: "cost.", label: "Costs" },
  { value: "company.", label: "Organization" },
];

/** Entity types offered in the filter (server does an exact match). */
const ENTITY_TYPES: { value: string; label: string }[] = [
  { value: ALL, label: "All entities" },
  { value: "issue", label: "Task" },
  { value: "agent", label: "Agent" },
  { value: "heartbeat_run", label: "Run" },
  { value: "routine", label: "Routine" },
  { value: "project", label: "Project" },
  { value: "goal", label: "Goal" },
  { value: "company", label: "Organization" },
  { value: "tool_connection", label: "Connection" },
];

/**
 * Which actors the feed covers. `all` is the shared company activity view
 * (people, agents, and the system); `agents` is the privileged agent-action
 * audit that carries responsible-person and run attribution.
 */
export type AuditFeedMode = "all" | "agents";

export interface AuditFeedProps {
  companyId: string;
  /**
   * When set, the feed is pinned to a single agent (per-agent Audit tab) — the
   * agent filter is hidden and every query/export carries this agentId.
   */
  lockedAgentId?: string;
  /** Pin the feed to one run while preserving the existing run-detail links. */
  lockedRunId?: string;
  /** Pin the feed to an entity such as a routine. */
  lockedEntity?: { type: string; id: string; label?: string };
  /** Hide the section header/description (the AgentDetail tab supplies its own chrome). */
  hideHeader?: boolean;
  /**
   * Controlled feed mode. Supplying `onModeChange` turns on the mode toggle for
   * callers that hold `audit:view_agent_actions`; without it the feed stays in
   * `mode` (or the all-actors default). Ignored when `lockedAgentId` is set.
   */
  mode?: AuditFeedMode;
  onModeChange?: (mode: AuditFeedMode) => void;
  /** Optional controlled action prefix, used by links from connection testing. */
  actionDomain?: string;
  onActionDomainChange?: (actionDomain: string) => void;
  /** Shareable resource filter, independent of attribution permission. */
  entityType?: string;
  onEntityTypeChange?: (entityType: string) => void;
  /** Reset controlled URL filters together, preserving any locked agent/run. */
  onClearFilters?: () => void;
}

function toStartIso(value: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function toEndIso(value: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(`${value}T23:59:59.999Z`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Actor avatar + name, using the same identity as the rest of the product. */
function AuditActor({
  record,
  agentMap,
  userProfileMap,
}: {
  record: AuditActionRecord;
  agentMap: Map<string, Agent>;
  userProfileMap: Map<string, CompanyUserProfile>;
}) {
  // Agent names are company-readable through the same authorization-filtered
  // directory used by this page. The basic audit tier strips privileged
  // attribution (`agentId`) but retains the acting principal (`actorId`), so
  // use that principal to avoid presenting a trivially joinable identity as
  // an anonymous "Agent" in the UI.
  const actorAgentId = record.agentId
    ?? (record.actorType === "agent" ? record.actorId : null);
  const agent = actorAgentId ? agentMap.get(actorAgentId) : null;
  if (agent) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5" title={agent.name}>
        <AgentAvatar agent={agent} size={20} />
        <span className="truncate font-medium text-foreground">{agent.name}</span>
      </span>
    );
  }
  if (record.actorType === "user" && record.actorId) {
    const profile = userProfileMap.get(record.actorId);
    return (
      <Identity
        name={profile?.label ?? "User"}
        avatarUrl={profile?.image ?? null}
        size="sm"
        className="font-medium text-foreground"
      />
    );
  }
  // Fall back to the actor *type*, never a blanket "System". This still covers
  // deleted or authorization-filtered agents that are absent from the directory.
  const label =
    record.actorType === "plugin"
      ? "Plugin"
      : record.actorType === "agent"
        ? "Agent"
        : record.actorType === "user"
          ? "User"
          : "System";
  return <Identity name={label} size="sm" className="font-medium text-foreground" />;
}

/**
 * The clickable entity node inside the humanized sentence. The verb from
 * `formatActivityVerb` already encodes the relationship ("commented on",
 * "created document for", …) and expects the issue reference to follow it, so
 * this renders the task link (or a document/plain fallback) — never a phrase
 * that would duplicate the verb.
 */
function AuditEntityNode({ record }: { record: AuditActionRecord }) {
  const { issue, document } = record.entity;
  const issueRef = issue?.identifier ?? issue?.id ?? null;

  if (issueRef) {
    return (
      <Link to={`/issues/${issueRef}`} className="font-medium text-primary hover:underline">
        {issue?.identifier ? <>{issue.identifier}{issue.title ? <> · <span className={ANALYTICS_WORK_CONTENT_CLASS}>{issue.title}</span></> : null}</> : "the task"}
      </Link>
    );
  }
  if (document) {
    return <span className="font-medium text-foreground">{document.key}</span>;
  }
  const connectionId = record.entityType === "tool_connection"
    ? record.entityId
    : typeof record.details?.connectionId === "string"
      ? record.details.connectionId
      : null;
  if (connectionId) {
    return (
      <Link to={`/apps/${connectionId}/permissions`} className="font-medium text-primary hover:underline">
        {formatActivityEntityLabel("tool_connection", record.details)}
      </Link>
    );
  }
  // Non-linkable entities (company, agent, goal, …) — show a plain descriptor.
  return <span className="text-muted-foreground">{formatActivityEntityLabel(record.entityType, record.details)}</span>;
}

function auditOutcome(record: AuditActionRecord): string | null {
  if (record.action === "tool_connection.archived" || record.action === "tool_connection.grant_revoked") {
    return (googleAccessRemovalNotice(
      record.details?.providerAccess as ManagedGoogleAccessRemoval | undefined,
      record.action === "tool_connection.grant_revoked" ? "credentials" : "connection",
    ) ?? aiSignInRemovalNotice(record.details?.signInRemoval as AiSignInRemoval | undefined))?.body ?? null;
  }
  return formatActivityOutcome(record.action, record.details);
}

function AuditRow({
  record,
  agentMap,
  userProfileMap,
}: {
  record: AuditActionRecord;
  agentMap: Map<string, Agent>;
  userProfileMap: Map<string, CompanyUserProfile>;
}) {
  const verb = formatActivityVerb(record.action, record.details, { agentMap, userProfileMap });
  const outcome = auditOutcome(record);
  const responsible = record.responsibleUserId ? userProfileMap.get(record.responsibleUserId) : null;
  // Suppress the "on behalf of" chip when the human actor *is* the responsible user.
  const showOnBehalf = Boolean(
    record.responsibleUserId
      && !(record.actorType === "user" && record.actorId === record.responsibleUserId),
  );
  const responsibleLabel = responsible?.label ?? (record.responsibleUserId ? "a user" : null);
  const excerpt = record.entity.comment?.excerpt?.trim();
  // Show the document key only when it isn't already the linked entity node.
  const documentKey = record.entity.issue && record.entity.document ? record.entity.document.key : null;

  return (
    <li className="px-4 py-3 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-foreground">
            <AuditActor record={record} agentMap={agentMap} userProfileMap={userProfileMap} />
            <span className="text-muted-foreground">{verb}</span>
            <AuditEntityNode record={record} />
          </div>
          {outcome ? <p className="text-muted-foreground">{outcome}</p> : null}
          {excerpt ? (
            <p className="line-clamp-2 border-l-2 border-border pl-2 text-muted-foreground">
              “{excerpt}”
            </p>
          ) : null}
          {documentKey ? (
            <p className="text-xs text-muted-foreground">
              Document <span className="font-mono text-(length:--text-micro)">{documentKey}</span>
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {showOnBehalf && responsibleLabel ? (
              <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5">
                on behalf of {responsibleLabel}
              </span>
            ) : null}
            {record.runId && record.agentId ? (
              <Link
                to={`/agents/${record.agentId}/runs/${record.runId}`}
                className="text-primary hover:underline"
              >
                View run
              </Link>
            ) : null}
            <span className={uiStyle("font-mono text-(length:--text-micro) opacity-70", "font-mono text-(length:--text-micro) text-muted-foreground")}>{record.action}</span>
          </div>
        </div>
        <time
          className="shrink-0 whitespace-nowrap text-xs text-muted-foreground"
          dateTime={record.createdAt}
          title={new Date(record.createdAt).toLocaleString()}
        >
          {relativeTime(record.createdAt)}
        </time>
      </div>
    </li>
  );
}

/** The permission-denied / upsell state shown when the caller lacks the grant. */
function AuditUpsell() {
  return (
    <Card>
      <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
        <ShieldAlert className="h-10 w-10 text-muted-foreground/50" />
        <div>
          <p className="text-sm font-medium text-foreground">Agent audit is a Paperclip Enterprise view</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            The agent audit log gives you a searchable, exportable record of everything your agents
            did — every comment, task change, approval, and run — with the responsible person for
            each action. Ask an administrator to grant you the{" "}
            <span className="font-mono text-(length:--text-micro)">audit:view_agent_actions</span>{" "}
            permission to view it.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

export function AuditFeed({
  companyId,
  lockedAgentId,
  lockedRunId,
  lockedEntity,
  hideHeader,
  mode,
  onModeChange,
  actionDomain: controlledActionDomain,
  onActionDomainChange,
  entityType: controlledEntityType,
  onEntityTypeChange,
  onClearFilters,
}: AuditFeedProps) {
  const { pushToast } = useToastActions();
  const [agent, setAgent] = useState<string>(ALL);
  const [responsibleUser, setResponsibleUser] = useState<string>(ALL);
  const [localActionDomain, setLocalActionDomain] = useState<string>(ALL);
  const actionDomain = controlledActionDomain ?? localActionDomain;
  const setActionDomain = (next: string) => {
    setLocalActionDomain(next);
    onActionDomainChange?.(next);
  };
  const [localEntityType, setLocalEntityType] = useState<string>(ALL);
  const entityType = controlledEntityType ?? localEntityType;
  const setEntityType = (next: string) => {
    setLocalEntityType(next);
    onEntityTypeChange?.(next);
  };
  const [dateFrom, setDateFrom] = useState<string>("");
  const [dateTo, setDateTo] = useState<string>("");
  const [exporting, setExporting] = useState(false);
  const [downgradeRecoveryAttempted, setDowngradeRecoveryAttempted] = useState(false);

  const queryClient = useQueryClient();
  const sessionState = queryClient.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
  const session = sessionState?.data ?? undefined;
  const sessionUserId = session?.user.id ?? null;
  const sharedBoardAccess = sessionUserId
    ? boardAccessQueryOptions(
        sessionUserId,
        session?.boardBootstrap,
        sessionState?.dataUpdatedAt ?? 0,
        () => {
          void queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
        },
      )
    : null;
  const cachedSharedBoardAccess = sharedBoardAccess
    ? queryClient.getQueryData<BoardAccessCacheValue>(sharedBoardAccess.queryKey)
    : undefined;
  const sharedBootstrapAuthoritative = hasBoardAccessPermissions(
    cachedSharedBoardAccess ?? sharedBoardAccess?.initialData,
  );

  const boardAccess = useQuery({
    queryKey: sharedBoardAccess ? sharedBoardAccess.queryKey : queryKeys.access.currentBoardAccess,
    queryFn: sharedBoardAccess ? sharedBoardAccess.queryFn : () => accessApi.getCurrentBoardAccess(),
    initialData: sharedBootstrapAuthoritative ? sharedBoardAccess?.initialData : undefined,
    initialDataUpdatedAt: sharedBootstrapAuthoritative ? sharedBoardAccess?.initialDataUpdatedAt : undefined,
    enabled: Boolean(companyId),
    staleTime: sharedBoardAccess && !sharedBootstrapAuthoritative ? 0 : 60_000,
    refetchOnWindowFocus: false,
  });
  const boardAccessAuthoritative = hasBoardAccessPermissions(boardAccess.data);
  const boardAccessPending =
    boardAccess.isLoading || (boardAccess.isFetching && !boardAccessAuthoritative);
  const lacksAgentAuditPermission =
    evaluateBoardAccessPermission(
      boardAccessAuthoritative ? boardAccess.data : undefined,
      companyId,
      "audit:view_agent_actions",
    ) === "denied";
  const lockedScopePresent = Boolean(lockedAgentId || lockedRunId || lockedEntity);
  const skipLockedDirectoryReads = Boolean(
    lockedScopePresent && (boardAccessPending || lacksAgentAuditPermission),
  );

  const agents = useQuery({
    ...companyAgentsQuery(companyId),
    enabled: Boolean(companyId) && !skipLockedDirectoryReads,
  });
  const userDirectory = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: ({ signal }) => accessApi.listUserDirectory(companyId, { signal }),
    enabled: Boolean(companyId) && !skipLockedDirectoryReads,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const agentMap = useMemo(
    () => new Map((agents.data ?? []).map((a) => [a.id, a])),
    [agents.data],
  );
  const userProfileMap = useMemo(
    () => buildCompanyUserProfileMap(userDirectory.data?.users),
    [userDirectory.data],
  );

  // The per-agent tab keeps the legacy privileged scope because it always
  // carries an attribution filter and must not silently downgrade to the basic
  // tier. Everywhere else the mode picks the scope, defaulting to all actors.
  const resolvedMode: AuditFeedMode = lockedAgentId || lockedRunId ? "agents" : mode ?? "all";
  const hasLockedScope = lockedScopePresent;

  const filters: AuditActionFilters = {
    actorScope: resolvedMode,
    agentId: lockedAgentId ?? (agent === ALL ? undefined : agent),
    runId: lockedRunId,
    responsibleUserId: responsibleUser === ALL ? undefined : responsibleUser,
    action: actionDomain === ALL ? undefined : actionDomain,
    entityType: lockedEntity?.type ?? (entityType === ALL ? undefined : entityType),
    entityId: lockedEntity?.id,
    from: toStartIso(dateFrom),
    to: toEndIso(dateTo),
  };

  const hasActiveFilters = Boolean(
    (!lockedAgentId && agent !== ALL)
      || responsibleUser !== ALL
      || actionDomain !== ALL
      || entityType !== ALL
      || dateFrom
      || dateTo,
  );
  const hasPrivilegedFilters = Boolean(!hasLockedScope && hasActiveFilters);
  const hasServerAttributionFilters = Boolean(
    filters.agentId !== undefined
      || filters.runId !== undefined
      || filters.responsibleUserId !== undefined
      || filters.action !== undefined
      || filters.entityType !== undefined
      || filters.entityId !== undefined
      || filters.from !== undefined
      || filters.to !== undefined,
  );
  const requiresPrivilegedPermission = resolvedMode === "agents" || hasServerAttributionFilters;
  const boardAccessPendingForPrivileged = boardAccessPending && requiresPrivilegedPermission;
  const clientPermissionDenied = lacksAgentAuditPermission && requiresPrivilegedPermission;

  const feed = useInfiniteQuery({
    queryKey: queryKeys.audit.agentActions(companyId, {
      actorScope: filters.actorScope,
      agentId: filters.agentId,
      runId: filters.runId,
      responsibleUserId: filters.responsibleUserId,
      action: filters.action,
      entityType: filters.entityType,
      entityId: filters.entityId,
      from: filters.from,
      to: filters.to,
    }),
    queryFn: ({ pageParam, signal }) =>
      auditApi.listAgentActions(
        companyId,
        { ...filters, limit: PAGE_SIZE, cursor: pageParam ?? undefined },
        { signal },
      ),
    enabled: Boolean(companyId) && !boardAccessPendingForPrivileged && !clientPermissionDenied,
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    // The shared retry policy already covers this: a 403 never retries, a
    // transient failure pauses across an outage and retries with backoff.
  });

  const feedView = useQueryView(feed);
  const permissionDenied =
    clientPermissionDenied || (feed.error instanceof ApiError && feed.error.status === 403);
  const hasBasicPage = feed.data?.pages.some((page) => page.accessTier === "basic") ?? false;
  const hasFullPage = feed.data?.pages.some((page) => page.accessTier === "full") ?? false;

  // Once the server answers at the basic tier the caller has lost the permission
  // that produced the privileged attribution on the pages already in the cache.
  // Drop those pages rather than rendering revoked "on behalf of" attribution
  // next to stripped rows — the recovery refetch below may never clear them.
  const items = useMemo(() => {
    const pages = feed.data?.pages ?? [];
    const visible = hasBasicPage ? pages.filter((page) => page.accessTier !== "full") : pages;
    return visible.flatMap((page) => page.items);
  }, [feed.data, hasBasicPage]);
  // Access may be revoked between cursor requests. Treat the least-privileged
  // page as authoritative until every cached page has been fetched again.
  const accessTier =
    hasBasicPage || lacksAgentAuditPermission ? "basic" : feed.data?.pages[0]?.accessTier;
  const hasMixedAccessTiers = hasBasicPage && hasFullPage;
  const canUseAdvancedControls = lockedAgentId || lockedRunId
    ? !lacksAgentAuditPermission
    : !lacksAgentAuditPermission && accessTier === "full";
  // The recovery refetch below gets one shot. If it does not clear the mixed
  // pages — it errored, or it somehow came back mixed again — the cache keeps
  // them, so `hasMixedAccessTiers` would stay true forever. Only call the feed
  // "recovering" while that attempt is outstanding; once it has settled, fall
  // through to normal rendering. Otherwise the banner permanently hides the
  // error state and its "Try again" button, with no way off the page. Falling
  // through is safe because `items` already excludes the privileged pages, so
  // an unrecovered cache renders as a plain basic-tier feed.
  const downgradeRecoveryExhausted = Boolean(
    hasMixedAccessTiers && downgradeRecoveryAttempted && !feed.isFetching,
  );
  const recoveringFromAccessDowngrade = Boolean(
    !hasLockedScope
      && !downgradeRecoveryExhausted
      && ((permissionDenied && hasPrivilegedFilters) || hasMixedAccessTiers),
  );
  // A reader without `audit:view_agent_actions` can still land on the
  // agent-actions mode through an old `/audit` deep link. Drop them into the
  // shared all-activity feed instead of blocking the whole page with the upsell.
  const fallingBackToAllActivity = Boolean(
    permissionDenied && !hasLockedScope && resolvedMode === "agents" && onModeChange,
  );
  // Keep both modes explicit in the Audit IA. Basic readers can see that Agent
  // Actions exists, but cannot switch into the privileged scope.
  const showModeToggle = Boolean(
    !hasLockedScope
      && onModeChange
      && !fallingBackToAllActivity
  );
  const auditFeedReady =
    !recoveringFromAccessDowngrade &&
    !fallingBackToAllActivity &&
    (permissionDenied ||
      (!boardAccessPendingForPrivileged &&
        feedView.kind !== "loading" &&
        feedView.kind !== "reconnecting"));
  usePageContentReady(auditFeedReady, null, { enabled: Boolean(companyId) });

  useEffect(() => {
    if (fallingBackToAllActivity) onModeChange?.("all");
  }, [fallingBackToAllActivity, onModeChange]);

  useEffect(() => {
    if (!hasLockedScope && (accessTier === "basic" || recoveringFromAccessDowngrade)) {
      setAgent(ALL);
      setResponsibleUser(ALL);
      setLocalActionDomain(ALL);
      setLocalEntityType(ALL);
      setDateFrom("");
      setDateTo("");
      if (controlledActionDomain && controlledActionDomain !== ALL) {
        if (onClearFilters) onClearFilters();
        else onActionDomainChange?.(ALL);
      }
      if (controlledEntityType && controlledEntityType !== ALL) {
        if (onClearFilters) onClearFilters();
        else onEntityTypeChange?.(ALL);
      }
    }
  }, [
    accessTier,
    controlledActionDomain,
    controlledEntityType,
    hasLockedScope,
    onActionDomainChange,
    onClearFilters,
    onEntityTypeChange,
    recoveringFromAccessDowngrade,
  ]);

  // Recover from a mid-pagination downgrade with exactly one refetch. `feed`
  // gets a new identity on every render, so an unguarded refetch here re-fires
  // on each render and hammers the endpoint while the tiers stay mixed.
  useEffect(() => {
    if (!hasMixedAccessTiers) {
      if (downgradeRecoveryAttempted) setDowngradeRecoveryAttempted(false);
      return;
    }
    if (downgradeRecoveryAttempted) return;
    setDowngradeRecoveryAttempted(true);
    void feed.refetch();
  }, [downgradeRecoveryAttempted, feed, hasMixedAccessTiers]);

  const clearFilters = () => {
    setAgent(ALL);
    setResponsibleUser(ALL);
    setLocalActionDomain(ALL);
    setLocalEntityType(ALL);
    setDateFrom("");
    setDateTo("");
    if (onClearFilters) onClearFilters();
    else {
      onActionDomainChange?.(ALL);
      onEntityTypeChange?.(ALL);
    }
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const blob = await auditApi.exportAgentActionsCsv(companyId, {
        actorScope: filters.actorScope,
        agentId: filters.agentId,
        runId: filters.runId,
        responsibleUserId: filters.responsibleUserId,
        action: filters.action,
        entityType: filters.entityType,
        entityId: filters.entityId,
        from: filters.from,
        to: filters.to,
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${resolvedMode === "agents" ? "agent-audit" : "activity"}-${companyId}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Browsers may read blob URLs lazily after click(), so keep the URL alive
      // long enough for the download to start.
      window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
      pushToast({ title: "Audit exported", body: "Your CSV download has started.", tone: "success" });
    } catch (error) {
      pushToast({
        title: "Export failed",
        body: describeError(error, { action: "export the audit log" }).body,
        tone: "error",
      });
    } finally {
      setExporting(false);
    }
  };

  if (permissionDenied && !recoveringFromAccessDowngrade && !fallingBackToAllActivity) {
    return <AuditUpsell />;
  }

  return (
    <div className="space-y-4">
      {!hideHeader ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-foreground">Activity</h2>
            <p className="mt-1 grid max-w-2xl text-sm text-muted-foreground">
              <span className="col-start-1 row-start-1" style={{ visibility: resolvedMode === "agents" ? "hidden" : "visible" }}>
                Everything happening in your organization, newest first — people, agents, and the system. Each line is one recorded action.
              </span>
              <span className="col-start-1 row-start-1" style={{ visibility: resolvedMode === "agents" ? "visible" : "hidden" }}>
                Every recorded agent action, newest first — with the responsible person and run behind each one.
              </span>
            </p>
          </div>
        </div>
      ) : null}

      {showModeToggle ? (
        <Tabs data-canonical-toolbar="audit-scope" value={resolvedMode} onValueChange={(value) => onModeChange?.(value as AuditFeedMode)}>
          <div className="design-view-toggle">
            <TabsList aria-label="Activity scope">
              <TabsTrigger value="all">Activity</TabsTrigger>
              <TabsTrigger
                value="agents"
                disabled={accessTier === "basic"}
                title={accessTier === "basic" ? "Agent Actions requires audit access" : undefined}
              >
                Agent Actions
              </TabsTrigger>
            </TabsList>
          </div>
        </Tabs>
      ) : null}

      {hasLockedScope ? (
        <div className="border-y border-border px-1 py-2 text-xs text-muted-foreground">
          {lockedRunId
            ? `Scoped to run ${lockedRunId.slice(0, 8)}`
            : lockedAgentId
              ? "Scoped to one agent"
              : `Scoped to ${lockedEntity?.label ?? lockedEntity?.type ?? "entity"}`}
        </div>
      ) : null}

      {canUseAdvancedControls ? <div data-canonical-toolbar="audit-activity" role="toolbar" aria-label="Audit filters" className="flex flex-wrap items-end gap-3 border-y border-border py-3">
        {canUseAdvancedControls && !lockedAgentId && !lockedRunId ? (
          <label className="grid gap-1 text-(length:--text-micro) font-medium text-muted-foreground">
            <span>Agent</span>
            <Select value={agent} onValueChange={setAgent}>
              <SelectTrigger className="w-40">
                <SelectValue placeholder="Agent" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All agents</SelectItem>
                {(agents.data ?? []).map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        ) : null}
        {canUseAdvancedControls ? (
          <label className="grid gap-1 text-(length:--text-micro) font-medium text-muted-foreground">
            <span>Responsible user</span>
            <Select value={responsibleUser} onValueChange={setResponsibleUser}>
              {/* Wide enough for "All responsible users" — w-44 truncated it. */}
              <SelectTrigger className="w-52">
                <SelectValue placeholder="Responsible user" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All responsible users</SelectItem>
                {(userDirectory.data?.users ?? []).map((u) => (
                  <SelectItem key={u.principalId} value={u.principalId}>
                    {u.user?.name ?? u.user?.email ?? u.principalId.slice(0, 8)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        ) : null}
        <label className="grid gap-1 text-(length:--text-micro) font-medium text-muted-foreground">
          <span>Action</span>
          <Select value={actionDomain} onValueChange={setActionDomain}>
            <SelectTrigger className="w-40">
              <SelectValue placeholder="Action" />
            </SelectTrigger>
            <SelectContent>
              {ACTION_DOMAINS.map((d) => (
                <SelectItem key={d.value} value={d.value}>
                  {d.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        {!lockedEntity ? (
          <label className="grid gap-1 text-(length:--text-micro) font-medium text-muted-foreground">
            <span>Entity</span>
            <Select value={entityType} onValueChange={setEntityType}>
              <SelectTrigger className="w-40">
                <SelectValue placeholder="Entity" />
              </SelectTrigger>
              <SelectContent>
                {ENTITY_TYPES.map((e) => (
                  <SelectItem key={e.value} value={e.value}>
                    {e.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        ) : null}
        <label className="grid gap-1 text-(length:--text-micro) font-medium text-muted-foreground">
          <span>From</span>
          <Input
            type="date"
            aria-label="From date"
            value={dateFrom}
            max={dateTo || undefined}
            onChange={(e) => setDateFrom(e.target.value)}
            className="w-36"
          />
        </label>
        <label className="grid gap-1 text-(length:--text-micro) font-medium text-muted-foreground">
          <span>To</span>
          <Input
            type="date"
            aria-label="To date"
            value={dateTo}
            min={dateFrom || undefined}
            onChange={(e) => setDateTo(e.target.value)}
            className="w-36"
          />
        </label>
        {hasActiveFilters ? (
          <Button variant="ghost" size="sm" onClick={clearFilters}>
            Clear filters
          </Button>
        ) : null}
        {canUseAdvancedControls ? (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto"
            onClick={handleExport}
            disabled={exporting || feed.isLoading || items.length === 0}
          >
            <Download className="mr-1.5 h-4 w-4" />
            {exporting ? "Exporting…" : "Export CSV"}
          </Button>
        ) : null}
      </div> : null}

      {recoveringFromAccessDowngrade || fallingBackToAllActivity ? (
        <Card>
          <CardContent className="py-14 text-center text-sm text-muted-foreground">
            Refreshing audit access…
          </CardContent>
        </Card>
      ) : feedView.kind === "loading" || feedView.kind === "reconnecting" ? (
        <Card>
          <CardContent className="py-14 text-center text-sm text-muted-foreground">Loading…</CardContent>
        </Card>
      ) : feedView.kind === "error" ? (
        <QueryErrorState
          error={feedView.error}
          action="load the audit log"
          onRetry={feedView.retry}
          retrying={feedView.isFetching}
        />
      ) : items.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
            <ScrollText className="h-10 w-10 text-muted-foreground/40" />
            <div>
              <p className="text-sm font-medium text-foreground">
                {hasActiveFilters ? "No actions match these filters" : "Nothing here yet"}
              </p>
              <p className="mt-1 max-w-md text-sm text-muted-foreground">
                {hasActiveFilters
                  ? "Try a wider date range or different filters."
                  : resolvedMode === "agents"
                    ? "As soon as your agents start doing things, their actions show up here."
                    : "As soon as anyone in your organization does something, it shows up here."}
              </p>
            </div>
            {hasActiveFilters ? (
              <Button variant="outline" size="sm" onClick={clearFilters}>
                Clear filters
              </Button>
            ) : null}
          </CardContent>
        </Card>
      ) : (
        <div className="border-y border-border">
          <ul className={cn("divide-y divide-border")} aria-label="Audit activity">
            {items.map((record) => (
              <AuditRow
                key={record.id}
                record={record}
                agentMap={agentMap}
                userProfileMap={userProfileMap}
              />
            ))}
          </ul>
        </div>
      )}

      {feed.hasNextPage ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (feed.isFetching) return;
              void feed.fetchNextPage();
            }}
            disabled={feed.isFetching}
          >
            {feed.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        </div>
      ) : null}

      <p className="text-xs text-muted-foreground">
        Recorded by Paperclip — entries can't be edited. Sensitive values are never stored.
      </p>
    </div>
  );
}

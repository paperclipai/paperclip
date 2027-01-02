import { useCallback, useMemo, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Check, Lock, MoreHorizontal, ShieldQuestion, X } from "lucide-react";
import type {
  Agent,
  ToolActionRequestAgentSummary,
  ToolActionRequestListItem,
  ToolActionRequestsResponse,
  ToolActionRequestTaskSummary,
  ToolActionRequestUserSummary,
} from "@paperclipai/shared";
import { googleWorkspaceToolTitle, humanizeConnectionDisplayName } from "@paperclipai/shared";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";
import { timeAgo } from "@/lib/timeAgo";
import { issuesApi } from "@/api/issues";
import { IssueThreadInteractionCard } from "@/components/IssueThreadInteractionCard";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { toolsApi } from "@/api/tools";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { MarkdownBody } from "@/components/MarkdownBody";
import { describeError } from "@/api/errors";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { Link } from "@/lib/router";
import { agentUrl, cn, issueUrl } from "@/lib/utils";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { AgentAvatar } from "@/components/AgentAvatar";
import { deriveInitials } from "@/components/Identity";
import { StatusIcon } from "@/components/StatusIcon";
import { DecisionCardFooter } from "@/components/DecisionCardFooter";
import { NeedsYouPanelRow } from "@/components/coordinator/NeedsYouCardKit";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AppLogo } from "./AppLogo";
import {
  beginOptimisticToolActionDecisions,
  findMatchingCascadeReviewItems,
  finishOptimisticToolActionDecisions,
  usePendingToolActionRequestsQuery,
} from "./useReviewCount";

type ReviewDecisionKind = "allow" | "always" | "decline";

/**
 * "Ask first" review queue (M1b float / M9 card, PAP-10859).
 *
 * Renders pending `tool_action_requests` as prosumer cards with three choices:
 *   • Allow once   → approve this single request
 *   • Always allow → approve + create a trust rule (won't ask again)
 *   • Decline      → reject this request
 *
 * Pass `connectionId` to scope the queue to a single app (App detail); omit it
 * to show every pending request (Needs attention page).
 *
 * `layout="decisions"` draws each request as a decision card with no section
 * heading, for the Reviews page, which carries its own title and count.
 */
export function ReviewQueueCard({
  connectionId,
  emptyState = "hidden",
  heading = "Waiting for your OK",
  plain = false,
  layout = "queue",
}: {
  connectionId?: string;
  emptyState?: "hidden" | "reassure";
  heading?: string;
  plain?: boolean;
  layout?: "queue" | "decisions";
}) {
  const { selectedCompanyId } = useCompany();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const query = usePendingToolActionRequestsQuery(selectedCompanyId);
  const view = useQueryView(query);

  const items = useMemo(() => {
    const all = query.data?.actionRequests ?? [];
    return connectionId ? all.filter((item) => item.connectionId === connectionId) : all;
  }, [query.data, connectionId]);

  const decideItem = useCallback(
    (item: ToolActionRequestListItem, decision: ReviewDecisionKind, reason?: string) => {
      if (!selectedCompanyId) return;
      const companyId = selectedCompanyId;
      const requestId = item.request.id;
      const cachedPending =
        queryClient.getQueryData<ToolActionRequestsResponse>(
          queryKeys.tools.actionRequests(companyId, "pending"),
        )?.actionRequests ?? [];
      const cascadeCandidates =
        decision === "always" ? findMatchingCascadeReviewItems(item, cachedPending) : [];

      const claimedItems = beginOptimisticToolActionDecisions(
        queryClient,
        companyId,
        item,
        cascadeCandidates,
      );
      if (!claimedItems) return;

      const affectedIssueIds = [
        ...new Set(
          claimedItems
            .map((entry) => entry.request.issueId)
            .filter((id): id is string => Boolean(id)),
        ),
      ];

      const request =
        decision === "decline"
          ? toolsApi.declineActionRequest(companyId, requestId, reason, { deferExecution: true })
          : toolsApi.approveActionRequest(companyId, requestId, decision === "always", { deferExecution: true });

      void request
        .then((result) => {
          const serverAutoApprovedIds =
            decision === "always" &&
            result &&
            "autoApprovedActionRequestIds" in result &&
            Array.isArray(result.autoApprovedActionRequestIds)
              ? result.autoApprovedActionRequestIds
              : null;
          const approvedIdSet =
            serverAutoApprovedIds !== null
              ? new Set<string>([requestId, ...serverAutoApprovedIds])
              : null;
          const skippedItems =
            approvedIdSet !== null
              ? claimedItems.filter((entry) => !approvedIdSet.has(entry.request.id))
              : [];
          const { remainingInFlight } = finishOptimisticToolActionDecisions(
            queryClient,
            companyId,
            claimedItems,
            "success",
            skippedItems.length > 0 ? { restoreItems: skippedItems } : undefined,
          );
          if (decision === "allow") {
            pushToast({ title: "Allowed once", body: `${actionLabel(item)} can run this time.`, tone: "success" });
          } else if (decision === "always") {
            const autoApprovedCount = serverAutoApprovedIds ? serverAutoApprovedIds.length : 0;
            pushToast({
              title: "Always allowed",
              body:
                autoApprovedCount > 0
                  ? `${actionLabel(item)} won’t ask again. Auto-approved ${autoApprovedCount} other matching ${autoApprovedCount === 1 ? "request" : "requests"}.`
                  : `${actionLabel(item)} won’t ask again.`,
              tone: "success",
            });
          } else {
            pushToast({ title: "Declined", body: `${actionLabel(item)} won’t run.`, tone: "info" });
          }
          void queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(companyId) });
          if (decision === "always") {
            void queryClient.invalidateQueries({ queryKey: queryKeys.tools.trustRules(companyId) });
          }
          const approvedIssueIds =
            approvedIdSet !== null
              ? [
                  ...new Set(
                    claimedItems
                      .filter((entry) => approvedIdSet.has(entry.request.id))
                      .map((entry) => entry.request.issueId)
                      .filter((id): id is string => Boolean(id)),
                  ),
                ]
              : affectedIssueIds;
          for (const issueId of approvedIssueIds) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.issues.interactions(issueId) });
          }
          if (remainingInFlight === 0 || skippedItems.length > 0) {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.tools.actionRequests(companyId, "pending"),
            });
          }
        })
        .catch((error) => {
          const { remainingInFlight } = finishOptimisticToolActionDecisions(
            queryClient,
            companyId,
            claimedItems,
            "error",
          );
          failToast(pushToast, error);
          for (const issueId of affectedIssueIds) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.issues.interactions(issueId) });
          }
          if (remainingInFlight === 0) {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.tools.actionRequests(companyId, "pending"),
            });
          }
        });
    },
    [selectedCompanyId, queryClient, pushToast],
  );

  const decisions = layout === "decisions";
  const needsAgentFallback = items.some(
    (item) => Boolean(item.requestedByAgentId) && !item.requestedByAgent,
  );
  const agentsQuery = useQuery({
    ...companyAgentsQuery(selectedCompanyId ?? "__none__"),
    enabled: !!selectedCompanyId && needsAgentFallback,
  });
  const agents = useMemo(() => indexAgentsById(agentsQuery.data ?? []), [agentsQuery.data]);

  if (!selectedCompanyId) return null;
  if (query.isLoading || view.kind === "reconnecting") return null;
  if (view.kind === "error") return <QueryErrorState error={query.error} action="load connection reviews" onRetry={view.retry} retrying={view.isFetching} />;

  if (items.length === 0) {
    if (emptyState === "hidden") return null;
    return (
      <div className={plain ? "py-5 text-sm text-muted-foreground" : "rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground"}>
        Nothing is waiting for your OK right now.
      </div>
    );
  }

  if (decisions) {
    return (
      <ul aria-label="Requests to review" className="flex flex-col gap-3">
        {items.map((item) => (
          <li key={item.request.id}>
            <ReviewRow
              item={item}
              plain={false}
              decision
              agent={item.requestedByAgentId ? agents.get(item.requestedByAgentId) ?? null : null}
              onDecide={decideItem}
            />
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center gap-2">
        <ShieldQuestion className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-sm font-bold text-foreground">{heading}</h2>
        <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-semibold text-muted-foreground">
          {items.length}
        </span>
      </div>
      <div className="space-y-3">
        {items.map((item) => (
          <ReviewRow
            key={item.request.id}
            item={item}
            plain={plain}
            agent={item.requestedByAgentId ? agents.get(item.requestedByAgentId) ?? null : null}
            onDecide={decideItem}
          />
        ))}
      </div>
    </section>
  );
}

function ReviewRow({
  item,
  plain,
  decision = false,
  agent = null,
  onDecide,
}: {
  item: ToolActionRequestListItem;
  plain: boolean;
  decision?: boolean;
  agent?: Agent | null;
  onDecide: (item: ToolActionRequestListItem, decision: ReviewDecisionKind, reason?: string) => void;
}) {
  const interactionQuery = useQuery({
    queryKey: queryKeys.issues.interactions(item.request.issueId ?? "__none__"),
    queryFn: () => issuesApi.listInteractions(item.request.issueId!),
    enabled: Boolean(item.request.issueId && item.request.interactionId),
  });
  const linkedInteraction = interactionQuery.data?.find(row => row.id === item.request.interactionId);

  const resolvedAgent: ToolActionRequestAgentSummary | null = item.requestedByAgent
    ?? (agent
      ? {
          id: agent.id,
          name: agent.name,
          urlKey: agent.urlKey,
          status: agent.status,
          appearance: agent.appearance ?? null,
          avatarUrl: null,
        }
      : null);
  const responsibleUser: ToolActionRequestUserSummary | null = item.responsibleUser ?? null;
  const rawConnectionName =
    item.connectionName?.trim()
    || (linkedInteraction?.kind === "request_confirmation"
      ? linkedInteraction.payload.toolAction?.appDisplayName?.trim()
      : null)
    || item.applicationName?.trim()
    || null;
  const connectionDisplayName = rawConnectionName
    ? humanizeConnectionDisplayName(rawConnectionName)
    : null;
  const brandKey =
    item.brandKey?.trim()
    || item.applicationName?.trim()
    || connectionDisplayName
    || null;
  const taskLink = (
    <ReviewTaskLink
      task={item.task ?? null}
      issueId={item.request.issueId}
      agentName={resolvedAgent?.name ?? null}
    />
  );
  const hasTaskLink = Boolean(item.task?.id || item.request.issueId);

  if (decision && interactionQuery.isLoading) {
    return (
      <article className="coordinator-decision-card space-y-3" aria-busy="true">
        <ReviewDecisionHeader
          connectionName={connectionDisplayName}
          brandKey={brandKey}
          agent={resolvedAgent}
          responsibleUser={responsibleUser}
          createdAt={item.request.createdAt}
        />
        <p className="text-sm text-muted-foreground">Loading request…</p>
      </article>
    );
  }

  if (linkedInteraction) {
    const card = (
      <IssueThreadInteractionCard
        interaction={linkedInteraction}
        presentationVariant={decision ? "apps-review" : "default"}
        primaryActionOnRight={decision}
        footerSlot={hasTaskLink ? taskLink : undefined}
        onAcceptInteraction={(_interaction, _keys, _options, rememberAction) => {
          onDecide(item, rememberAction ? "always" : "allow");
        }}
        onRejectInteraction={(_interaction, reason) => {
          onDecide(item, "decline", reason);
        }}
      />
    );
    if (decision) {
      return (
        <article className="coordinator-decision-card space-y-3">
          <ReviewDecisionHeader
            connectionName={connectionDisplayName}
            brandKey={brandKey}
            agent={resolvedAgent}
            responsibleUser={responsibleUser}
            createdAt={item.request.createdAt}
          />
          {card}
        </article>
      );
    }
    return (
      <div className={cn("space-y-3", !plain && "rounded-xl border border-border bg-card p-4")}>
        <ReviewProvenanceHeader
          label="Plugin review"
          agent={resolvedAgent}
          responsibleUser={responsibleUser}
          createdAt={item.request.createdAt}
        />
        {card}
      </div>
    );
  }

  const preview = item.request.previewMarkdown?.trim();
  const canAlwaysAllow = Boolean(item.requestedByAgentId && item.connectionId && !item.request.approvalId);

  if (decision) {
    const action = actionLabel(item);
    const risk = item.riskLevel ? RISK_LABELS[item.riskLevel] : null;
    const overflowMenu = canAlwaysAllow ? (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" className="-mr-1.5 size-7 text-muted-foreground" aria-label={`More for ${action}`}>
            <MoreHorizontal aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={`w-72 ${ANALYTICS_MASK_CLASS}`}>
          <DropdownMenuItem className="flex flex-col items-start gap-0.5 py-2" onSelect={() => onDecide(item, "always")}>
            <span className="text-sm text-foreground">Always allow</span>
            <span className="text-xs text-muted-foreground">This agent can run this action on this connection without asking again.</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null;
    return (
      <article className={cn("coordinator-decision-card space-y-3", ANALYTICS_MASK_CLASS)} aria-label={connectionDisplayName ? `${action} in ${connectionDisplayName}` : action}>
        <ReviewDecisionHeader
          connectionName={connectionDisplayName}
          brandKey={brandKey}
          agent={resolvedAgent}
          responsibleUser={responsibleUser}
          createdAt={item.request.createdAt}
          trailingAction={overflowMenu}
        />
        <div className="flex min-w-0 flex-col gap-2" data-review-tool-action-body>
          <NeedsYouPanelRow
            icon={<Lock />}
            title={connectionDisplayName ? `${connectionDisplayName} · ${action}` : action}
            meta={risk ? <span className={cn(risk.danger && "text-destructive")}>{risk.label}</span> : undefined}
          />
          {preview ? <div className="text-sm text-foreground"><MarkdownBody>{preview}</MarkdownBody></div> : null}
        </div>
        <DecisionCardFooter leading={hasTaskLink ? taskLink : undefined}>
          <Button type="button" variant="ghost" onClick={() => onDecide(item, "decline")}>
            Decline
          </Button>
          <Button type="button" onClick={() => onDecide(item, "allow")}>
            Allow once
          </Button>
        </DecisionCardFooter>
      </article>
    );
  }

  return (
    <div className={cn("space-y-2.5", plain ? "py-3" : "rounded-xl border border-border bg-card p-4")}>
      <ReviewProvenanceHeader
        label="Plugin review"
        agent={resolvedAgent}
        responsibleUser={responsibleUser}
        createdAt={item.request.createdAt}
      />
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
        <span className="font-bold text-foreground">{actionLabel(item)}</span>
        {item.applicationName && (
          <span className="text-muted-foreground">
            in {humanizeConnectionDisplayName(item.applicationName)}
          </span>
        )}
      </div>

      {preview ? (
        <div className="rounded-lg border border-border bg-background px-3 py-2 text-sm">
          <MarkdownBody>{preview}</MarkdownBody>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          An agent wants to run this action. Your connection policy requires approval first.
        </p>
      )}

      {item.requestedByAgentId && item.connectionId && !item.request.approvalId ? <p className="text-xs text-muted-foreground">Always allow lets this agent use this action with different arguments on this connection, within the current project when present.</p> : null}
      <DecisionCardFooter leading={hasTaskLink ? taskLink : undefined} className="pt-0.5">
        <Button size="sm" variant="ghost" onClick={() => onDecide(item, "decline")}>
          <X className="mr-1.5 h-3.5 w-3.5" />
          Decline
        </Button>
        {item.requestedByAgentId && item.connectionId && !item.request.approvalId ? (
          <Button size="sm" variant="outline" onClick={() => onDecide(item, "always")}>
            Always allow
          </Button>
        ) : null}
        <Button size="sm" onClick={() => onDecide(item, "allow")}>
          <Check className="mr-1.5 h-3.5 w-3.5" />
          Allow once
        </Button>
      </DecisionCardFooter>
    </div>
  );
}

function ReviewDecisionHeader({
  connectionName,
  brandKey,
  agent,
  responsibleUser,
  createdAt,
  trailingAction,
}: {
  connectionName: string | null;
  brandKey: string | null;
  agent: ToolActionRequestAgentSummary | null;
  responsibleUser: ToolActionRequestUserSummary | null;
  createdAt: Date | string;
  trailingAction?: ReactNode;
}) {
  const createdDate = new Date(createdAt);
  const createdIso = Number.isNaN(createdDate.getTime()) ? undefined : createdDate.toISOString();
  const createdTitle = Number.isNaN(createdDate.getTime()) ? undefined : createdDate.toLocaleString();

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5"
      data-review-provenance
    >
      <h2
        data-decision-prompt
        className="inline-flex min-w-0 items-center gap-2 text-base font-medium text-foreground"
      >
        <span className="min-w-0 truncate">
          {connectionName ? `Approve tool action from ${connectionName}` : "Approve tool action"}
        </span>
        {connectionName ? (
          <AppLogo
            name={connectionName}
            brandKey={brandKey ?? undefined}
            size={20}
            compact
            className="bg-transparent"
          />
        ) : null}
      </h2>
      <div className="ms-auto flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" data-attention-context>
        {agent ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs leading-4.5 text-muted-foreground">
            <span className="shrink-0">from</span>
            <Link
              to={agentUrl(agent)}
              data-review-requester-agent={agent.id}
              className="inline-flex min-w-0 items-center gap-1.5 rounded-sm font-medium text-foreground/90 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={`Requested by ${agent.name}`}
            >
              <AgentAvatar agent={agent} name={agent.name} size={20} />
              <span className="truncate">{agent.name}</span>
            </Link>
          </span>
        ) : null}
        {responsibleUser ? (
          <span
            data-review-responsible-user={responsibleUser.id}
            className="inline-flex min-w-0 items-center gap-1.5 text-xs leading-4.5 text-muted-foreground"
            title={`Responsible user: ${responsibleUser.name}`}
          >
            <span className="shrink-0">for</span>
            <Avatar size="xs" aria-hidden="true">
              {responsibleUser.avatarUrl ? <AvatarImage src={responsibleUser.avatarUrl} alt="" /> : null}
              <AvatarFallback>{deriveInitials(responsibleUser.name)}</AvatarFallback>
            </Avatar>
            <span className="truncate font-medium text-foreground/90">{responsibleUser.name}</span>
          </span>
        ) : null}
        <time
          className="shrink-0 whitespace-nowrap text-xs leading-4.5 text-muted-foreground"
          dateTime={createdIso}
          title={createdTitle}
        >
          {timeAgo(createdAt)}
        </time>
        {trailingAction}
      </div>
    </div>
  );
}

function ReviewProvenanceHeader({
  label,
  agent,
  responsibleUser,
  createdAt,
  trailingAction,
}: {
  label: string;
  agent: ToolActionRequestAgentSummary | null;
  responsibleUser: ToolActionRequestUserSummary | null;
  createdAt: Date | string;
  trailingAction?: ReactNode;
}) {
  const createdDate = new Date(createdAt);
  const createdIso = Number.isNaN(createdDate.getTime()) ? undefined : createdDate.toISOString();
  const createdTitle = Number.isNaN(createdDate.getTime()) ? undefined : createdDate.toLocaleString();

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5"
      data-review-provenance
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <span className="shrink-0 text-xs leading-4.5 text-muted-foreground">{label}</span>
        {agent ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 border-s border-border ps-2.5 text-xs leading-4.5 text-muted-foreground">
            <span className="shrink-0">from</span>
            <Link
              to={agentUrl(agent)}
              data-review-requester-agent={agent.id}
              className="inline-flex min-w-0 items-center gap-1.5 rounded-sm font-medium text-foreground/90 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={`Requested by ${agent.name}`}
            >
              <AgentAvatar agent={agent} name={agent.name} size={20} />
              <span className="truncate">{agent.name}</span>
            </Link>
          </span>
        ) : null}
      </div>
      <div className="ms-auto flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" data-attention-context>
        {responsibleUser ? (
          <span
            data-review-responsible-user={responsibleUser.id}
            className="inline-flex min-w-0 items-center gap-1.5 text-xs leading-4.5 text-muted-foreground"
            title={`Responsible user: ${responsibleUser.name}`}
          >
            <span className="shrink-0">for</span>
            <Avatar size="xs" aria-hidden="true">
              {responsibleUser.avatarUrl ? <AvatarImage src={responsibleUser.avatarUrl} alt="" /> : null}
              <AvatarFallback>{deriveInitials(responsibleUser.name)}</AvatarFallback>
            </Avatar>
            <span className="truncate font-medium text-foreground/90">{responsibleUser.name}</span>
          </span>
        ) : null}
        <time
          className="shrink-0 whitespace-nowrap text-xs leading-4.5 text-muted-foreground"
          dateTime={createdIso}
          title={createdTitle}
        >
          {timeAgo(createdAt)}
        </time>
        {trailingAction}
      </div>
    </div>
  );
}

function ReviewTaskLink({
  task,
  issueId,
  agentName,
}: {
  task: ToolActionRequestTaskSummary | null;
  issueId: string | null;
  agentName: string | null;
}) {
  const targetId = task?.id ?? issueId;
  if (!targetId) return null;
  const href = issueUrl({ id: targetId, identifier: task?.identifier });
  const identifier = task?.identifier?.trim() || null;
  const title = task?.title?.trim() || null;
  const tooltip = identifier && title
    ? `${identifier} · ${title}`
    : title ?? identifier ?? "Open task";

  return (
    <Link
      to={href}
      data-review-originating-task={targetId}
      title={tooltip}
      className="flex max-w-full min-w-0 items-center gap-1.5 rounded-sm text-(length:--text-compact) leading-5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {task?.status ? <StatusIcon status={task.status} size="sm" /> : null}
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        {identifier ? (
          <span className="shrink-0 font-mono text-xs">{identifier}</span>
        ) : null}
        {identifier && title ? <span aria-hidden="true">·</span> : null}
        {title ? (
          <span className={cn("min-w-0 truncate", ANALYTICS_MASK_CLASS)}>{title}</span>
        ) : !identifier ? (
          <span className="min-w-0 truncate">{agentName ? `Open task · ${agentName}` : "Open task"}</span>
        ) : null}
      </span>
      <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
    </Link>
  );
}

const RISK_LABELS: Record<NonNullable<ToolActionRequestListItem["riskLevel"]>, { label: string; danger: boolean }> = {
  low: { label: "Low risk", danger: false },
  medium: { label: "Medium risk", danger: false },
  high: { label: "High risk", danger: true },
  critical: { label: "Critical risk", danger: true },
  read: { label: "Reads data", danger: false },
  write: { label: "Changes data", danger: false },
  destructive: { label: "Destructive", danger: true },
};

export function indexAgentsById<T extends { id: string }>(agents: readonly T[]): Map<string, T> {
  const byId = new Map<string, T>();
  for (const agent of agents) byId.set(agent.id, agent);
  return byId;
}

function actionLabel(item: ToolActionRequestListItem): string {
  if (!item.toolTitle && !item.toolName) return "This action";
  return humanizeConnectionDisplayName(item.toolName ?? "", { title: googleWorkspaceToolTitle(item.toolName ?? "", item.toolTitle) });
}

function failToast(
  pushToast: ReturnType<typeof useToast>["pushToast"],
  error: unknown,
) {
  pushToast({
    title: "Couldn’t save that",
    body: describeError(error).body,
    tone: "error",
  });
}

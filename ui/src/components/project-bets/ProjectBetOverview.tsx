import { useMemo, useState, type ReactNode } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { ActivityEvent, Agent, Project } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { activityApi } from "../../api/activity";
import { agentsApi } from "../../api/agents";
import { costsApi } from "../../api/costs";
import { issuesApi } from "../../api/issues";
import { useAttentionViewFeed } from "../../hooks/useAttentionViews";
import { formatActivityVerb } from "../../lib/activity-format";
import { queryKeys } from "../../lib/queryKeys";
import { timeAgo } from "../../lib/timeAgo";
import { agentUrl, cn, formatCents, formatDurationMs, issueUrl } from "../../lib/utils";
import { MarkdownBody } from "../MarkdownBody";
import { BetFact, BetMark, BetPill } from "./BetParts";
import {
  buildProjectActivity,
  formatTargetDate,
  isOverBudget,
  issueProgress,
  issueStatusLabel,
  issueStatusTone,
  leadAttentionItems,
  plural,
  projectBetState,
  projectCycle,
  railIssues,
} from "./project-bets";

/** Top-level tasks whose run time we add up; each costs one request. */
const AGENT_TIME_TASK_LIMIT = 40;
const RAIL_ISSUE_LIMIT = 8;
const ACTIVITY_PREVIEW = 8;

export interface ProjectBetOverviewProps {
  project: Project;
  companyId: string;
  /** Title row: tile, editable name and the page's own controls. */
  title: ReactNode;
  /** Plugin summary, launchers and other project slots, kept under "Done when". */
  slots?: ReactNode;
  /** Budget policy in cents, when one is active (the project's stake). */
  budgetCents: number | null;
  onOpenTasks: () => void;
  onOpenConfiguration: () => void;
  onOpenBudget: () => void;
}

/**
 * The project as a bet: a question for you when work waits on you, what
 * "done" means, what happened, and a right rail with status, cycle, budget,
 * spend, agent time and the project's tasks.
 */
export function ProjectBetOverview({
  project,
  companyId,
  title,
  slots,
  budgetCents,
  onOpenTasks,
  onOpenConfiguration,
  onOpenBudget,
}: ProjectBetOverviewProps) {
  const [showAllActivity, setShowAllActivity] = useState(false);

  const issuesQuery = useQuery({
    queryKey: [...queryKeys.issues.listByProject(companyId, project.id), "bet-overview"],
    queryFn: () => issuesApi.listAll(companyId, { projectId: project.id, includeAgentCreatedTasks: true }),
  });
  const issues = useMemo(() => issuesQuery.data ?? [], [issuesQuery.data]);
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
  });
  const costsQuery = useQuery({
    queryKey: [...queryKeys.costs(companyId), "by-project", "all"],
    queryFn: () => costsApi.byProject(companyId),
    staleTime: 30_000,
  });
  const eventsQuery = useQuery({
    queryKey: [...queryKeys.activity(companyId), "project", project.id],
    queryFn: () => activityApi.list(companyId, { entityType: "project", entityId: project.id, limit: 30 }),
  });
  const attentionFeed = useAttentionViewFeed(companyId, "mine");
  const waiting = useMemo(
    () => leadAttentionItems(attentionFeed.data?.items).filter((item) => item.project?.id === project.id),
    [attentionFeed.data?.items, project.id],
  );

  const topLevelIssues = useMemo(
    () => issues.filter((issue) => !issue.parentId).slice(0, AGENT_TIME_TASK_LIMIT),
    [issues],
  );
  const costSummaries = useQueries({
    queries: topLevelIssues.map((issue) => ({
      queryKey: queryKeys.issues.costSummary(issue.id),
      queryFn: () => issuesApi.getCostSummary(issue.id),
      staleTime: 60_000,
    })),
  });
  const agentTime = useMemo(() => {
    if (!issuesQuery.data) return null;
    if (costSummaries.some((summary) => !summary.data)) return null;
    const total = costSummaries.reduce((sum, summary) => sum + (summary.data?.runtimeMs ?? 0), 0);
    const partial = issues.filter((issue) => !issue.parentId).length > AGENT_TIME_TASK_LIMIT;
    return { total, partial };
  }, [costSummaries, issues, issuesQuery.data]);

  const spentCents = costsQuery.data
    ? costsQuery.data.find((row) => row.projectId === project.id)?.costCents ?? 0
    : null;
  const overBudget = isOverBudget(spentCents, budgetCents);
  const state = projectBetState(project, { waitingCount: waiting.length, overBudget });
  const cycle = projectCycle(project.targetDate);
  const progress = issueProgress(issues);
  const lead = project.leadAgentId ? (agents ?? []).find((agent: Agent) => agent.id === project.leadAgentId) ?? null : null;

  const activity = useMemo(() => buildProjectActivity({
    issues,
    events: eventsQuery.data ?? [],
    attention: waiting,
    describeEvent: (event: ActivityEvent) => {
      const actor = event.actorName ?? (event.actorType === "system" ? "Paperclip" : "Someone");
      const verb = formatActivityVerb(event.action, event.details);
      return /\s(on|to|in|from)$/.test(verb) ? `${actor} ${verb} this project` : `${actor} ${verb}`;
    },
    issueHref: (issue) => issueUrl(issue),
  }), [eventsQuery.data, issues, waiting]);
  const shownActivity = showAllActivity ? activity : activity.slice(0, ACTIVITY_PREVIEW);
  const shownIssues = railIssues(issues).slice(0, RAIL_ISSUE_LIMIT);
  const description = project.description?.trim();

  return (
    <div className="flex flex-col gap-10 lg:flex-row lg:items-start lg:gap-12">
      <div className="flex min-w-0 flex-1 flex-col gap-7">
        {title}

        {waiting.length > 0 && (
          <section aria-label="Question for you" className="flex flex-col gap-3 rounded-xl border border-(--rf-held)/40 bg-(--rf-held-bg) p-4">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <BetMark tone="held" className="mt-0" />
              {waiting.length === 1 ? "Question for you" : `${waiting.length} questions for you`}
            </h2>
            <ul className="flex flex-col gap-2">
              {waiting.slice(0, 3).map((item) => {
                const href = item.subject.href ?? item.relatedIssue?.href ?? null;
                const titleText = item.subject.title ?? item.whyNow;
                return (
                  <li key={item.id} className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-base text-foreground">{titleText}</span>
                      {item.subject.title && item.whyNow ? <span className="text-sm text-muted-foreground">{item.whyNow}</span> : null}
                    </div>
                    {href ? (
                      <Link to={href} className="inline-flex h-8 shrink-0 items-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90">
                        Answer
                      </Link>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            <span className="text-sm text-muted-foreground">
              {waiting.length > 3 ? `${waiting.length - 3} more in Decisions. ` : ""}
              The agents on this project wait for your answer.
            </span>
          </section>
        )}

        <section aria-label="Done when" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-foreground">Done when</h2>
            <button type="button" onClick={onOpenConfiguration} className="text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
              Edit
            </button>
          </div>
          {description ? (
            <MarkdownBody className="text-sm leading-relaxed text-foreground">{description}</MarkdownBody>
          ) : null}
          {project.goals.length > 0 ? (
            <ul className="flex flex-col gap-2" aria-label="Goals">
              {project.goals.map((goal) => (
                <li key={goal.id} className="flex items-start gap-2.5">
                  <BetMark tone="idle" />
                  <Link to={`/goals/${goal.id}`} className="text-sm text-foreground underline-offset-2 hover:underline">{goal.title}</Link>
                </li>
              ))}
            </ul>
          ) : null}
          {!description && project.goals.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing written yet. Describe what finished looks like, or link a goal, in Configuration.</p>
          ) : null}
        </section>

        {slots}

        <section aria-label="Activity" className="flex flex-col gap-4 border-t border-border pt-6">
          <h2 className="text-base font-semibold text-foreground">Activity</h2>
          {activity.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {issuesQuery.isLoading || eventsQuery.isLoading ? "Loading activity…" : "Nothing has happened on this project yet."}
            </p>
          ) : (
            <ol className="flex flex-col">
              {shownActivity.map((entry, index) => (
                <li key={entry.id} className="flex gap-3">
                  <div className="flex flex-col items-center">
                    <BetMark tone={entry.tone} />
                    {index < shownActivity.length - 1 ? <span className="mt-1 w-px flex-1 bg-border" /> : null}
                  </div>
                  <div className="flex min-w-0 flex-col gap-0.5 pb-5">
                    {entry.href ? (
                      <Link to={entry.href} className="text-sm text-foreground underline-offset-2 hover:underline">{entry.text}</Link>
                    ) : (
                      <span className="text-sm text-foreground">{entry.text}</span>
                    )}
                    <time dateTime={entry.at.toISOString()} className="text-sm tabular-nums text-(--rf-ink-3)">{timeAgo(entry.at)}</time>
                  </div>
                </li>
              ))}
            </ol>
          )}
          {activity.length > ACTIVITY_PREVIEW ? (
            <button
              type="button"
              onClick={() => setShowAllActivity(!showAllActivity)}
              className="self-start text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              {showAllActivity ? "Show less" : `Show all ${activity.length}`}
            </button>
          ) : null}
        </section>
      </div>

      <aside aria-label="Project facts" className="flex w-full shrink-0 flex-col gap-6 lg:w-72">
        <div className="flex flex-col gap-2.5">
          <span className="text-sm text-muted-foreground">Status</span>
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <BetMark tone={state.tone} className="mt-0" />
            {state.label}
          </span>
          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-(--rf-hover)"
            role="progressbar"
            aria-label="Tasks done"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.done}
          >
            <div
              className={cn("h-full rounded-full bg-muted-foreground", state.tone === "done" && "bg-(--rf-done)")}
              style={{ width: progress.total ? `${(progress.done / progress.total) * 100}%` : "0%" }}
            />
          </div>
          <span className="text-sm tabular-nums text-muted-foreground">
            {issuesQuery.isLoading ? "Counting tasks…" : `${progress.done} of ${plural(progress.total, "task")} done`}
          </span>
        </div>

        <div className="flex flex-col">
          <BetFact label="Cycle">{cycle.relation ? `${cycle.label} · ${cycle.relation}` : cycle.label}</BetFact>
          <BetFact label="Target date">{formatTargetDate(project.targetDate) ?? "None"}</BetFact>
          <BetFact label="Lead">
            {lead ? <Link to={agentUrl(lead)} className="underline-offset-2 hover:underline">{lead.name}</Link> : "No lead"}
          </BetFact>
          <BetFact label="Budget">
            {budgetCents !== null ? formatCents(budgetCents) : (
              <button type="button" onClick={onOpenBudget} className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">Set a budget</button>
            )}
          </BetFact>
          <BetFact label="Spent" tone={overBudget ? "failed" : undefined}>
            {spentCents === null ? "–" : formatCents(spentCents)}
          </BetFact>
          <BetFact label="Agent time">
            {agentTime === null ? "–" : `${agentTime.partial ? "At least " : ""}${agentTime.total > 0 ? formatDurationMs(agentTime.total) : "None yet"}`}
          </BetFact>
        </div>

        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-muted-foreground">Tasks</span>
            {issues.length > 0 ? (
              <button type="button" onClick={onOpenTasks} className="text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                All {issues.length}
              </button>
            ) : null}
          </div>
          {shownIssues.length === 0 ? (
            <span className="text-sm text-(--rf-ink-3)">{issuesQuery.isLoading ? "Loading…" : "No tasks yet."}</span>
          ) : shownIssues.map((issue) => (
            <div key={issue.id} className="flex items-start justify-between gap-3">
              <Link to={issueUrl(issue)} className="min-w-0 truncate text-sm text-foreground underline-offset-2 hover:underline" title={issue.title}>
                {issue.title}
              </Link>
              <BetPill tone={issueStatusTone(issue.status)}>{issueStatusLabel(issue.status)}</BetPill>
            </div>
          ))}
        </div>
      </aside>
    </div>
  );
}

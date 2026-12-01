import { useEffect, useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CalendarClock, CircleCheck, Loader2, OctagonAlert } from "lucide-react";
import type { Agent, StandupHealth, StandupScheduleResult, StandupUpdate } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Button } from "@/components/ui/button";
import { Link, useSearchParams } from "@/lib/router";
import { agentsApi } from "../api/agents";
import { standupsApi } from "../api/standups";
import { MarkdownBody } from "../components/MarkdownBody";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { agentRouteRef, cn } from "../lib/utils";

const standupKeys = {
  list: (companyId: string) => ["standups", companyId] as const,
  schedule: (companyId: string) => ["standups", companyId, "schedule"] as const,
};

const SKIPPED_STATUSES = new Set(["terminated", "pending_approval"]);

function localDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function dayLabel(date: string, today: string) {
  const yesterday = localDate(new Date(Date.parse(`${today}T12:00:00`) - 24 * 60 * 60 * 1000));
  const formatted = new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, {
    weekday: "long", month: "short", day: "numeric", timeZone: "UTC",
  });
  if (date === today) return { lead: "Today", rest: formatted };
  if (date === yesterday) return { lead: "Yesterday", rest: formatted };
  return { lead: formatted, rest: null };
}

function timeOf(iso: string) {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** "0 9 * * *" → "9:00 AM". Anything fancier shows as written. */
function describeCron(cron: string | null, timezone: string | null) {
  if (!cron) return null;
  const match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(cron.trim());
  const zone = timezone ? ` ${timezone.replace(/^.*\//, "").replace(/_/g, " ")} time` : "";
  if (!match) return `on schedule ${cron}${zone}`;
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  const label = new Date(Date.UTC(2000, 0, 1, hour, minute)).toLocaleTimeString(undefined, {
    hour: "numeric", minute: "2-digit", timeZone: "UTC",
  });
  return `every day at ${label}${zone}`;
}

/** Team = a lead plus everyone who reports to them, directly or further down. */
function buildTeams(agents: Agent[]) {
  const children = new Map<string, string[]>();
  for (const agent of agents) {
    if (!agent.reportsTo) continue;
    children.set(agent.reportsTo, [...(children.get(agent.reportsTo) ?? []), agent.id]);
  }
  const teams = new Map<string, Set<string>>();
  for (const lead of agents) {
    if (!children.has(lead.id)) continue;
    const members = new Set<string>([lead.id]);
    const stack = [...(children.get(lead.id) ?? [])];
    while (stack.length) {
      const id = stack.pop()!;
      if (members.has(id)) continue;
      members.add(id);
      stack.push(...(children.get(id) ?? []));
    }
    teams.set(lead.id, members);
  }
  return teams;
}

function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

const HEALTH: Record<StandupHealth, { label: string; className: string; icon: typeof CircleCheck }> = {
  on_track: { label: "On track", className: "text-emerald-500", icon: CircleCheck },
  at_risk: { label: "At risk", className: "text-amber-500", icon: AlertTriangle },
  blocked: { label: "Blocked", className: "text-amber-400", icon: OctagonAlert },
};

function HealthTag({ health }: { health: StandupHealth }) {
  const meta = HEALTH[health];
  const Icon = meta.icon;
  return <span className={cn("inline-flex items-center gap-1 text-xs font-medium", meta.className)}>
    <Icon className="size-3.5" aria-hidden />{meta.label}
  </span>;
}

function Kbd({ children }: { children: string }) {
  return <kbd className="ml-1.5 rounded border border-border px-1 font-mono text-[10px] leading-4 text-muted-foreground">{children}</kbd>;
}

function Section({ label, children, tone }: { label: string; children: string; tone?: "blocker" }) {
  return <div className={cn("grid grid-cols-[4.5rem_1fr] gap-3", tone === "blocker" && "rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2")}>
    <span className={cn("pt-0.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground", tone === "blocker" && "text-amber-500")}>{label}</span>
    <MarkdownBody className="min-w-0 text-sm leading-relaxed [&_ul]:my-0 [&_p]:my-0" softBreaks linkIssueReferences>{children}</MarkdownBody>
  </div>;
}

function UpdateCard({ update, agent }: { update: StandupUpdate; agent: Agent | undefined }) {
  const name = agent?.name ?? "Unknown agent";
  const flagged = update.health !== "on_track" || !!update.blockers;
  return <article className={cn("rounded-lg border border-border bg-card", flagged && "border-l-2 border-l-amber-500")}>
    <header className="flex items-center gap-2.5 border-b border-border px-3 py-2">
      {agent ? <AgentAvatar agent={agent} size={24} /> : <span className="size-6 rounded-full bg-muted" />}
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        {agent ? <Link to={`/agents/${agentRouteRef(agent)}`} className="truncate text-sm font-medium hover:underline">{name}</Link>
          : <span className="truncate text-sm font-medium">{name}</span>}
        {agent?.title && <span className="hidden truncate text-xs text-muted-foreground sm:inline">{agent.title}</span>}
      </div>
      <HealthTag health={update.health} />
      <time dateTime={update.updatedAt} className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{timeOf(update.updatedAt)}</time>
    </header>
    <div className="flex flex-col gap-2.5 px-3 py-2.5">
      {update.blockers && <Section label="Blocker" tone="blocker">{update.blockers}</Section>}
      <Section label="Done">{update.done}</Section>
      {update.next && <Section label="Next">{update.next}</Section>}
    </div>
  </article>;
}

export function Standup() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const agentFilter = params.get("agent");
  const teamFilter = params.get("team");
  const blockersOnly = params.get("blockers") === "1";
  const today = localDate();

  useEffect(() => { setBreadcrumbs([{ label: "Standup" }]); }, [setBreadcrumbs]);

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? ""),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const updatesQuery = useQuery({
    queryKey: standupKeys.list(selectedCompanyId ?? ""),
    queryFn: () => standupsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
    refetchInterval: 60_000,
  });
  const scheduleQuery = useQuery({
    queryKey: standupKeys.schedule(selectedCompanyId ?? ""),
    queryFn: () => standupsApi.schedule(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const ensureSchedule = useMutation<StandupScheduleResult>({
    mutationFn: () => standupsApi.ensureSchedule(selectedCompanyId!, {
      timezone: scheduleQuery.data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
      ...(scheduleQuery.data?.cronExpression ? { cronExpression: scheduleQuery.data.cronExpression } : {}),
    }),
    onSuccess: () => {
      if (selectedCompanyId) void queryClient.invalidateQueries({ queryKey: standupKeys.schedule(selectedCompanyId) });
    },
  });

  const agents = useMemo(() => (agentsQuery.data ?? []).filter((agent) => agent.status !== "terminated"), [agentsQuery.data]);
  const agentsById = useMemo(() => new Map((agentsQuery.data ?? []).map((agent) => [agent.id, agent])), [agentsQuery.data]);
  const teams = useMemo(() => buildTeams(agents), [agents]);
  const leads = useMemo(() => agents.filter((agent) => teams.has(agent.id)), [agents, teams]);
  const workingAgents = useMemo(() => agents.filter((agent) => !SKIPPED_STATUSES.has(agent.status)), [agents]);

  const inScope = useMemo(() => {
    if (agentFilter) return new Set([agentFilter]);
    if (teamFilter && teams.has(teamFilter)) return teams.get(teamFilter)!;
    return null;
  }, [agentFilter, teamFilter, teams]);

  const visible = useMemo(() => (updatesQuery.data ?? []).filter((update) =>
    (!inScope || inScope.has(update.agentId)) && (!blockersOnly || update.health !== "on_track" || !!update.blockers),
  ), [updatesQuery.data, inScope, blockersOnly]);

  const days = useMemo(() => {
    const byDay = new Map<string, StandupUpdate[]>();
    for (const update of visible) byDay.set(update.standupDate, [...(byDay.get(update.standupDate) ?? []), update]);
    // Blocked and at-risk first within a day: those are what a reader is scanning for.
    const rank: Record<StandupHealth, number> = { blocked: 0, at_risk: 1, on_track: 2 };
    return [...byDay.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([date, updates]) => ({ date, updates: [...updates].sort((a, b) => rank[a.health] - rank[b.health]) }));
  }, [visible]);

  const postedToday = useMemo(() => new Set((updatesQuery.data ?? [])
    .filter((update) => update.standupDate === today).map((update) => update.agentId)), [updatesQuery.data, today]);
  const waiting = workingAgents.filter((agent) => !postedToday.has(agent.id) && (!inScope || inScope.has(agent.id)));
  const scheduled = new Set(scheduleQuery.data?.scheduledAgentIds ?? []);
  const unscheduled = workingAgents.filter((agent) => !scheduled.has(agent.id));
  const blockedToday = (updatesQuery.data ?? []).filter((update) => update.standupDate === today && update.health === "blocked").length;

  function setParam(key: string, value: string | null) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    if (key === "agent" && value) next.delete("team");
    if (key === "team" && value) next.delete("agent");
    setParams(next, { replace: true });
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      if (event.key.toLowerCase() !== "b") return;
      event.preventDefault();
      const next = new URLSearchParams(window.location.search);
      if (next.get("blockers") === "1") next.delete("blockers"); else next.set("blockers", "1");
      setParams(next, { replace: true });
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setParams]);

  const scheduleText = describeCron(scheduleQuery.data?.cronExpression ?? null, scheduleQuery.data?.timezone ?? null);
  const loading = agentsQuery.isLoading || updatesQuery.isLoading;
  const selectClass = "h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-6">
    <header className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold">Standup</h1>
          <p className="text-sm text-muted-foreground">
            {scheduleText && scheduled.size > 0
              ? `Each agent posts what it did, what's next and what's blocking it, ${scheduleText}.`
              : "Each agent posts what it did, what's next and what's blocking it, once a day."}
          </p>
        </div>
        {unscheduled.length > 0 && !scheduleQuery.isLoading && <Button size="sm" variant="outline" disabled={ensureSchedule.isPending} onClick={() => ensureSchedule.mutate()}>
          {ensureSchedule.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <CalendarClock className="size-3.5" />}
          {scheduled.size === 0 ? "Turn on daily updates" : `Add ${unscheduled.length} ${unscheduled.length === 1 ? "agent" : "agents"} to daily updates`}
        </Button>}
      </div>
      {ensureSchedule.data && ensureSchedule.data.skipped.some((item) => !SKIPPED_STATUSES.has(item.reason)) && <p role="alert" className="text-xs text-amber-500">
        Some agents couldn’t be added: {ensureSchedule.data.skipped.filter((item) => !SKIPPED_STATUSES.has(item.reason))
          .map((item) => `${agentsById.get(item.agentId)?.name ?? item.agentId} (${item.reason})`).join(", ")}
      </p>}
      {ensureSchedule.error && <p role="alert" className="text-xs text-amber-500">{(ensureSchedule.error as Error).message}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Filter by team" className={selectClass} value={teamFilter ?? ""} onChange={(event) => setParam("team", event.target.value || null)}>
          <option value="">All teams</option>
          {leads.map((lead) => <option key={lead.id} value={lead.id}>{lead.name}’s team</option>)}
        </select>
        <select aria-label="Filter by agent" className={selectClass} value={agentFilter ?? ""} onChange={(event) => setParam("agent", event.target.value || null)}>
          <option value="">All agents</option>
          {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
        <Button size="sm" variant={blockersOnly ? "secondary" : "ghost"} aria-pressed={blockersOnly} onClick={() => setParam("blockers", blockersOnly ? null : "1")}
          className={cn(blockersOnly && "text-amber-500")}>
          <OctagonAlert className="size-3.5" />Blockers only<Kbd>B</Kbd>
        </Button>
        {blockedToday > 0 && !blockersOnly && <span className="text-xs text-amber-500">{blockedToday} blocked today</span>}
      </div>
    </header>

    {waiting.length > 0 && !loading && <section aria-label="Waiting for today's update" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-dashed border-border px-3 py-2">
      <span className="text-xs text-muted-foreground">No update yet today</span>
      <div className="flex flex-wrap items-center gap-2">
        {waiting.slice(0, 24).map((agent) => <button key={agent.id} type="button" title={agent.name} onClick={() => setParam("agent", agent.id)}
          className="inline-flex items-center gap-1.5 rounded-full py-0.5 pl-0.5 pr-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
          <AgentAvatar agent={agent} size={20} muted />{agent.name}
        </button>)}
        {waiting.length > 24 && <span className="text-xs text-muted-foreground">+{waiting.length - 24} more</span>}
      </div>
    </section>}

    {loading ? <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Loading standups…</div>
      : updatesQuery.error ? <div role="alert" className="flex flex-col items-start gap-2 py-10">
        <p className="text-sm">Couldn’t load standups.</p>
        <Button size="sm" variant="outline" onClick={() => void updatesQuery.refetch()}>Try again</Button>
      </div>
      : days.length === 0 ? <div className="flex flex-col items-start gap-1 py-10">
        <p className="text-sm font-medium">{blockersOnly ? "Nothing blocked" : "No updates yet"}</p>
        <p className="text-sm text-muted-foreground">{blockersOnly ? "No agent in this view has reported a blocker in the last two weeks."
          : scheduled.size ? "Updates appear here as agents post them each morning." : "Turn on daily updates and each agent will post here every morning."}</p>
      </div>
      : days.map(({ date, updates }) => {
        const label = dayLabel(date, today);
        const blocked = updates.filter((update) => update.health === "blocked").length;
        return <section key={date} aria-label={label.lead} className="flex flex-col gap-2">
          <h2 className="sticky top-0 z-10 flex items-baseline gap-2 bg-background/95 py-1.5 text-sm backdrop-blur">
            <span className="font-semibold">{label.lead}</span>
            {label.rest && <span className="text-muted-foreground">{label.rest}</span>}
            <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground">
              {updates.length} {updates.length === 1 ? "update" : "updates"}{blocked > 0 && <span className="text-amber-500"> · {blocked} blocked</span>}
            </span>
          </h2>
          {updates.map((update) => <UpdateCard key={update.id} update={update} agent={agentsById.get(update.agentId)} />)}
        </section>;
      })}
  </div>;
}

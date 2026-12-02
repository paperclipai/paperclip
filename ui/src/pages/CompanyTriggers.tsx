import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import type { Agent, RoutineListItem } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { routinesApi } from "@/api/routines";
import { AgentAvatar } from "@/components/AgentAvatar";
import { PageTabBar } from "@/components/PageTabBar";
import { describeSchedule } from "@/components/ScheduleEditor";
import { RoutineCreateDialog } from "@/components/routine-page/RoutineCreateDialog";
import { routinePath } from "@/components/routine-page/routine-routes";
import { SettingsPage, SettingsPageHeader } from "@/components/settings/SettingsGroup";
import { TriggersPausedBanner } from "@/components/settings/TriggersPausedBanner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useSearchParams } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";

const tabs = [
  { value: "all", label: "All" },
  { value: "schedules", label: "Schedules" },
  { value: "connector-events", label: "Connector events" },
  { value: "app-events", label: "App events" },
  { value: "webhooks", label: "Webhooks" },
] as const;

type TriggerKind = Exclude<(typeof tabs)[number]["value"], "all">;
type TriggerState = "Needs setup" | "On" | "Off";
interface TriggerRow {
  id: string;
  name: string;
  destination: string;
  kind: TriggerKind;
  when: string;
  state: TriggerState;
  agent: Agent | undefined;
  href: string;
  lastResult: string | null;
  hasRunHistory?: boolean;
  lastRunAt: Date | string | null;
}

function routineTriggerRows(routines: RoutineListItem[], agents: Map<string, Agent>): TriggerRow[] {
  return routines.filter((routine) => routine.status !== "archived").flatMap((routine) =>
    routine.triggers.map((trigger): TriggerRow => {
      const connectorEvent = trigger.signingMode === "app_webhook";
      const kind = trigger.kind === "schedule" || trigger.kind === "heartbeat" ? "schedules"
        : connectorEvent ? "connector-events" : trigger.kind === "api" ? "app-events" : "webhooks";
      const when = trigger.kind === "schedule" && trigger.cronExpression
        ? [describeSchedule(trigger.cronExpression), trigger.timezone].filter(Boolean).join(" · ")
        : trigger.kind === "heartbeat" ? "When the standing check is due"
          : connectorEvent ? "When a subscribed connector event arrives"
            : trigger.kind === "api" ? "When called through the API" : "When the webhook receives a request";
      return {
        id: trigger.id,
        name: trigger.label || routine.title,
        destination: "Creates a task in Paperclip",
        kind,
        when,
        state: trigger.setupPending || !routine.assigneeAgentId ? "Needs setup"
          : trigger.enabled && routine.status === "active" ? "On" : "Off",
        agent: routine.assigneeAgentId ? agents.get(routine.assigneeAgentId) : undefined,
        href: routinePath(routine.id),
        lastResult: trigger.lastResult,
        lastRunAt: trigger.lastFiredAt,
      };
    }),
  );
}

export function CompanyTriggers() {
  const { selectedCompanyId, selectedCompany } = useCompany();
  const [search, setSearch] = useState("");
  const [params, setParams] = useSearchParams();
  const [createOpen, setCreateOpen] = useState(false);
  const companyId = selectedCompanyId ?? "";
  const routines = useQuery({
    queryKey: queryKeys.routines.list(companyId),
    queryFn: () => routinesApi.list(companyId),
    enabled: Boolean(companyId),
  });
  const agents = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(companyId),
  });
  const channels = useQuery({
    queryKey: queryKeys.chatEndpoints.list(companyId),
    queryFn: () => chatEndpointsApi.list(companyId),
    enabled: Boolean(companyId),
  });
  const rows = useMemo(() => {
    const companyAgents = agents.data ?? [];
    const agentsById = new Map(companyAgents.map((agent) => [agent.id, agent]));
    const items = routineTriggerRows(routines.data ?? [], agentsById);
    for (const agent of companyAgents) {
      const heartbeat = agent.runtimeConfig.heartbeat as { enabled?: boolean; intervalSec?: number } | undefined;
      if (!heartbeat || !heartbeat.intervalSec || agent.status === "terminated") continue;
      const interval = heartbeat.intervalSec;
      items.push({
        id: `heartbeat:${agent.id}`,
        name: `${agent.name} heartbeat`,
        destination: "Starts an agent run in Paperclip",
        kind: "schedules",
        when: interval % 60 === 0 ? `Every ${interval / 60} min` : `Every ${interval} sec`,
        state: heartbeat.enabled && agent.status !== "paused" ? "On" : "Off",
        agent,
        href: `/agents/${agent.id}/runtime`,
        lastResult: null,
        lastRunAt: agent.lastHeartbeatAt,
      });
    }
    for (const endpoint of channels.data ?? []) {
      if (endpoint.status === "revoked" || endpoint.status === "archived") continue;
      const assigned = agentsById.get(endpoint.assignedAgentId);
      items.push({
        id: `channel:${endpoint.id}`,
        name: endpoint.botLabel || endpoint.providerAccountLabel || `${endpoint.assignedAgentName} channel`,
        destination: endpoint.providerAccountLabel ? `Posts to ${endpoint.providerAccountLabel}` : `Posts through ${endpoint.provider}`,
        kind: endpoint.provider === "github" ? "app-events" : "connector-events",
        when: endpoint.provider === "github" ? "When GitHub sends a subscribed event"
          : endpoint.requireAtMention ? "When mentioned in a message" : "When a message arrives",
        state: endpoint.status === "active" ? "On" : endpoint.status === "paused" ? "Off" : "Needs setup",
        agent: assigned,
        href: `/apps/chat/${endpoint.id}`,
        lastResult: null,
        lastRunAt: null,
        hasRunHistory: false,
      });
    }
    return items.sort((a, b) => Number(b.state === "Needs setup") - Number(a.state === "Needs setup") || a.name.localeCompare(b.name));
  }, [agents.data, channels.data, routines.data]);
  const availableTabs = tabs.filter((tab) => tab.value === "all" || rows.some((row) => row.kind === tab.value));
  const tab = availableTabs.find((item) => item.value === params.get("tab"))?.value ?? "all";
  const needle = search.trim().toLowerCase();
  const filtered = rows.filter((row) => (tab === "all" || row.kind === tab) &&
    [row.name, row.destination, row.when, row.agent?.name].some((value) => value?.toLowerCase().includes(needle)));

  const changeTab = (next: string) => {
    const updated = new URLSearchParams(params);
    if (next === "all") updated.delete("tab");
    else updated.set("tab", next);
    setParams(updated);
  };

  return (
    <SettingsPage className="max-w-6xl">
      <SettingsPageHeader
        title="Triggers"
        description="See what starts agents on a schedule or when an event arrives."
        actions={<Button size="sm" onClick={() => setCreateOpen(true)}><Plus className="size-4" /> New trigger</Button>}
      />
      <TriggersPausedBanner />
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs value={tab} onValueChange={changeTab}>
            <PageTabBar items={availableTabs} value={tab} onValueChange={changeTab} />
          </Tabs>
          <Input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search triggers" aria-label="Search triggers" className="w-full sm:w-56" />
        </div>
        {routines.isError || agents.isError || channels.isError ? <p role="alert" className="text-sm text-destructive">Could not load triggers.</p>
          : routines.isPending || agents.isPending || channels.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading triggers…</p>
          : filtered.length === 0 ? <p className="py-4 text-sm text-muted-foreground">{needle ? "No triggers match your search." : "No triggers yet."}</p>
          : (
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full min-w-lg text-left text-sm">
                <thead className="border-b border-border text-xs text-muted-foreground">
                  <tr>{["Name", "When it fires", "Runs as", "Status", "Last run"].map((label) => (
                    <th key={label} scope="col" className="px-3 py-2 font-medium">{label}</th>
                  ))}</tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filtered.map((row) => (
                    <tr key={row.id} className="hover:bg-accent/40">
                      <td className="px-3 py-2">
                        <Link to={row.href} className="font-medium underline-offset-4 hover:underline">{row.name}</Link>
                        <p className="text-xs text-muted-foreground">{row.destination}</p>
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">{row.when}</td>
                      <td className="px-3 py-2">
                        {row.agent ? <span className="inline-flex items-center gap-2"><AgentAvatar agent={row.agent} size={20} />{row.agent.name}</span> : <span className="text-muted-foreground">Unassigned</span>}
                      </td>
                      <td className="px-3 py-2"><Badge variant={row.state === "On" && !selectedCompany?.triggersPaused ? "secondary" : "outline"}>{row.state === "On" && selectedCompany?.triggersPaused ? "Paused" : row.state}</Badge></td>
                      <td className="px-3 py-2 text-muted-foreground">
                        {row.lastRunAt ? [row.lastResult?.replaceAll("_", " ").replace(/^./, (first) => first.toUpperCase()), timeAgo(row.lastRunAt)].filter(Boolean).join(" · ") : row.hasRunHistory === false ? "Unavailable" : "Never run"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>
      {createOpen && companyId ? <RoutineCreateDialog companyId={companyId} open={createOpen} onOpenChange={setCreateOpen} /> : null}
    </SettingsPage>
  );
}

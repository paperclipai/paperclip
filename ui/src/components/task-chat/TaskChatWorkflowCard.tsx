import { useId, useMemo } from "react";
import { ChevronRight, Workflow } from "lucide-react";
import { useSecondTick } from "@/hooks/useSecondTick";
import { cn, formatDurationMs, formatTokens } from "@/lib/utils";
import { useTaskChatExpansion } from "./expansion-state";
import { TaskChatSubagentStatusDot } from "./TaskChatSubagentCard";
import type { TaskChatWorkflowAgent, TaskChatWorkflowItem } from "./task-chat-model";

/*
 * A background workflow: one card with its phases, and a row per agent in each
 * phase. It keeps updating after the reply that launched it, until the
 * workflow ends.
 */

const HEADER_CLASS =
  "flex w-full min-w-0 items-start gap-2 text-left hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function Meta({ parts }: { parts: Array<string | null> }) {
  const shown = parts.filter(Boolean);
  if (shown.length === 0) return null;
  return <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{shown.join(" · ")}</span>;
}

function elapsedLabel(startedAtMs: number | null, endedAtMs: number | null): string | null {
  return startedAtMs === null || endedAtMs === null ? null : formatDurationMs(endedAtMs - startedAtMs);
}

function AgentRow({ agent }: { agent: TaskChatWorkflowAgent }) {
  const running = agent.status === "running";
  useSecondTick(running);
  const elapsed = running
    ? elapsedLabel(agent.startedAtMs, Date.now())
    : agent.durationMs === null ? null : formatDurationMs(agent.durationMs);
  const activity = running || agent.status === "failed" ? agent.activity : undefined;
  return (
    <li className="flex min-w-0 items-start gap-2 px-2 py-1" data-testid="task-chat-workflow-agent">
      <TaskChatSubagentStatusDot status={agent.status} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("min-w-0 flex-1 truncate text-sm", agent.status === "queued" ? "text-muted-foreground" : "text-foreground")} title={agent.model}>
            {agent.label}
          </span>
          <Meta parts={[agent.totalTokens ? `${formatTokens(agent.totalTokens)} tokens` : null, elapsed]} />
        </span>
        {activity ? (
          <span className={cn("truncate text-xs", running ? "text-muted-foreground" : "text-(--status-task-icon-blocked)")} title={activity}>
            {activity}
          </span>
        ) : null}
      </span>
    </li>
  );
}

function AgentList({ agents, hidden, label }: { agents: readonly TaskChatWorkflowAgent[]; hidden: number; label: string }) {
  return (
    <ol className="flex min-w-0 flex-col" aria-label={label}>
      {agents.map((agent) => <AgentRow key={agent.id} agent={agent} />)}
      {hidden > 0 ? <li className="px-2 py-1 text-xs text-muted-foreground">{hidden} more not shown</li> : null}
    </ol>
  );
}

function Phase({ workflow, phase, agents }: {
  workflow: TaskChatWorkflowItem;
  phase: TaskChatWorkflowItem["phases"][number];
  agents: readonly TaskChatWorkflowAgent[];
}) {
  // A later phase has no agents yet when it first renders, so a live workflow
  // opens every phase and each fills in as its agents start.
  const startsOpen = workflow.status === "running" || agents.some((agent) => agent.status !== "completed");
  const [open, setOpen] = useTaskChatExpansion(`${workflow.id}:phase:${phase.index}`, startsOpen);
  const bodyId = useId();
  const empty = phase.total === 0;
  return (
    <section className="min-w-0" data-testid="task-chat-workflow-phase">
      <button
        type="button"
        className={cn(HEADER_CLASS, "items-center rounded-md px-2 py-1 text-xs")}
        onClick={() => setOpen(!open)}
        disabled={empty}
        aria-expanded={open && !empty}
        aria-controls={open && !empty ? bodyId : undefined}
      >
        <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground", open && !empty && "rotate-90", empty && "invisible")} aria-hidden />
        <span className={cn("min-w-0 flex-1 truncate font-medium", empty ? "text-muted-foreground" : "text-foreground")}>{phase.title}</span>
        {empty ? null : <Meta parts={[`${phase.done}/${phase.total}`]} />}
      </button>
      {open && !empty ? (
        <div id={bodyId} className="ml-3.5 border-l border-border pl-1">
          <AgentList agents={agents} hidden={Math.max(0, phase.total - agents.length)} label={`${phase.title} agents`} />
        </div>
      ) : null}
    </section>
  );
}

function statusLine(workflow: TaskChatWorkflowItem): string {
  const { total, running, completed, failed } = workflow.counts;
  const noun = total === 1 ? "agent" : "agents";
  if (workflow.status === "running") {
    if (total === 0) return "Starting";
    return [`${running} running`, `${completed} done`, failed > 0 ? `${failed} failed` : null].filter(Boolean).join(" · ");
  }
  const outcome = workflow.status === "failed" ? "Failed" : workflow.status === "cancelled" ? "Stopped" : `Ran ${total} ${noun}`;
  if (workflow.status !== "completed") return `${outcome} · ${completed} of ${total} ${noun} done`;
  return failed > 0 ? `${outcome} · ${failed} failed` : outcome;
}

export function TaskChatWorkflowCard({ workflow, defaultExpanded }: { workflow: TaskChatWorkflowItem; defaultExpanded?: boolean }) {
  const running = workflow.status === "running";
  useSecondTick(running);
  const [open, setOpen] = useTaskChatExpansion(`workflow:${workflow.id}`, defaultExpanded ?? running);
  const bodyId = useId();
  const { byPhase, unphased } = useMemo(() => {
    const byPhase = new Map(workflow.phases.map((phase) => [phase.index, [] as TaskChatWorkflowAgent[]]));
    const unphased: TaskChatWorkflowAgent[] = [];
    for (const agent of workflow.agents) (byPhase.get(agent.phase ?? -1) ?? unphased).push(agent);
    return { byPhase, unphased };
  }, [workflow.phases, workflow.agents]);
  const unphasedTotal = workflow.counts.total - workflow.phases.reduce((total, phase) => total + phase.total, 0);
  return (
    <section
      className="min-w-0 rounded-lg border border-border bg-card"
      data-testid="task-chat-workflow-card"
      data-workflow-status={workflow.status}
      aria-label={`Workflow ${workflow.name}`}
    >
      <button
        type="button"
        className={cn(HEADER_CLASS, "rounded-lg px-3 py-2")}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
      >
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground"><Workflow className="size-3.5" aria-hidden /></span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={workflow.description}>{workflow.name}</span>
            <Meta parts={[
              workflow.totalTokens > 0 ? `${formatTokens(workflow.totalTokens)} tokens` : null,
              elapsedLabel(workflow.startedAtMs, running ? Date.now() : workflow.finishedAtMs),
            ]} />
          </span>
          <span className={cn("truncate text-xs", workflow.status === "failed" ? "text-(--status-task-icon-blocked)" : "text-muted-foreground")}>
            {statusLine(workflow)}
          </span>
        </span>
        <span className="flex h-5 shrink-0 items-center gap-1.5">
          <TaskChatSubagentStatusDot status={workflow.status} />
          <ChevronRight className={cn("size-3.5 text-muted-foreground", open && "rotate-90")} aria-hidden />
        </span>
      </button>
      {open ? (
        <div id={bodyId} className="flex min-w-0 flex-col gap-0.5 px-2 pb-2">
          {workflow.phases.map((phase) => (
            <Phase key={phase.index} workflow={workflow} phase={phase} agents={byPhase.get(phase.index) ?? []} />
          ))}
          {unphasedTotal > 0 ? (
            <AgentList agents={unphased} hidden={Math.max(0, unphasedTotal - unphased.length)} label="Agents" />
          ) : null}
          {workflow.counts.total === 0 && workflow.phases.length === 0 ? (
            <p className="px-2 py-1 text-xs text-muted-foreground">No agents have started.</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

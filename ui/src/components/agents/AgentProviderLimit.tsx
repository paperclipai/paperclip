import type { Agent } from "@paperclipai/shared";
import { Clock } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { activeProviderLimit, formatLimitCountdown, useCountdownNow } from "@/lib/provider-limit";

type LimitAgent = Pick<Agent, "providerLimit" | "name">;

function exactTime(iso: string) {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : iso;
}

function limitTitle(agent: LimitAgent, resetAt: string, reported: boolean): string {
  return `${agent.name} reached its provider usage limit. New work starts at ${exactTime(resetAt)}${
    reported ? "" : " (no reset time was reported, so Paperclip waits a default period)"
  }.`;
}

export function AgentProviderLimitBadge({
  agent,
  className,
}: {
  agent: LimitAgent | null | undefined;
  className?: string;
}) {
  const now = useCountdownNow(agent?.providerLimit?.resetAt);
  const limit = activeProviderLimit(agent, now);
  if (!agent || !limit) return null;
  const countdown = formatLimitCountdown(limit.resetAt, now);
  if (!countdown) return null;
  return (
    <Badge
      variant="outline"
      data-testid="agent-provider-limit"
      title={limitTitle(agent, limit.resetAt, limit.reported)}
      aria-label={`Provider limit, back in ${countdown}`}
      className={cn(
        "border-amber-500/40 bg-amber-500/10 px-1.5 text-(length:--text-nano) text-amber-700 dark:text-amber-300",
        className,
      )}
    >
      <Clock />
      <span className="font-mono">{`Back in ${countdown}`}</span>
    </Badge>
  );
}

export function AgentProviderLimitStatus({ agent }: { agent: LimitAgent }) {
  const now = useCountdownNow(agent.providerLimit?.resetAt);
  const limit = activeProviderLimit(agent, now);
  if (!limit || !formatLimitCountdown(limit.resetAt, now)) return null;
  return (
    <div data-testid="agent-provider-limit-status" className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <AgentProviderLimitBadge agent={agent} />
      <span className="min-w-0 truncate">
        {`Provider limit${limit.since ? ` since ${exactTime(limit.since)}` : ""}; new work starts at ${exactTime(limit.resetAt)}.`}
      </span>
    </div>
  );
}

const TERMINAL_TASK_STATUSES = new Set(["done", "cancelled"]);

export function TaskAgentProviderLimitNotice({
  agent,
  taskStatus,
}: {
  agent: LimitAgent | null | undefined;
  taskStatus: string;
}) {
  const now = useCountdownNow(agent?.providerLimit?.resetAt);
  const limit = activeProviderLimit(agent, now);
  if (!agent || !limit || TERMINAL_TASK_STATUSES.has(taskStatus)) return null;
  const countdown = formatLimitCountdown(limit.resetAt, now);
  if (!countdown) return null;
  return (
    <div
      data-testid="task-agent-provider-limit"
      className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
    >
      <Clock className="h-3.5 w-3.5 shrink-0" />
      <span>
        {agent.name} reached its provider usage limit. Work on this task resumes in{" "}
        <span className="font-mono">{countdown}</span> ({exactTime(limit.resetAt)}).
      </span>
    </div>
  );
}

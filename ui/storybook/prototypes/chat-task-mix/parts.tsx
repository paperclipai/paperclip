import {
  ArrowRight,
  Check,
  CheckCheck,
  CircleCheck,
  CircleHelp,
  ListChecks,
  MessageSquare,
  Plus,
  ShieldQuestion,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { StatusIcon } from "@/components/StatusIcon";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { storybookAgents } from "../../fixtures/paperclipData";
import { mixTask, type MixItem, type MixTask } from "./fixtures";

export const mayer = { ...storybookAgents.find((agent) => agent.id === "agent-qa")!, name: "Mayer" };
export const codex = storybookAgents.find((agent) => agent.id === "agent-codex")!;

export const agentFor = (name: string) => (name === "CodexCoder" ? codex : mayer);

export const taskHref = (task: MixTask) => `/PAP/issues/${task.identifier ?? "new"}`;

function iconFor(item: MixItem): LucideIcon {
  switch (item.kind) {
    case "task_suggested": return Sparkles;
    case "task_created": return Plus;
    case "task_moved": return ArrowRight;
    case "task_finished": return CircleCheck;
    case "request_open": return item.ask?.options ? CircleHelp : ShieldQuestion;
    case "request_closed": return CheckCheck;
    case "request_resolved":
      return item.outcome === "answered" ? MessageSquare : item.outcome === "reviewed" ? ListChecks : Check;
  }
}

export function ItemIcon({ item, className }: { item: MixItem; className?: string }) {
  const Icon = iconFor(item);
  return <Icon className={cn("size-3.5 shrink-0", className)} aria-hidden="true" />;
}

export function TaskGlyph({ task, size = "md" }: { task: MixTask; size?: "sm" | "md" | "lg" }) {
  return <StatusIcon status={task.status} size={size} />;
}

export function TaskId({ task, className }: { task: MixTask; className?: string }) {
  return (
    <span className={cn("shrink-0 font-mono text-xs text-muted-foreground", className)}>
      {task.identifier ?? "New task"}
    </span>
  );
}

/** Inline reference to a task inside a sentence. */
export function TaskChip({ task, showTitle = true }: { task: MixTask; showTitle?: boolean }) {
  return (
    <a
      href={taskHref(task)}
      className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-1.5 py-0.5 align-middle text-label transition-colors hover:bg-accent"
    >
      <TaskGlyph task={task} size="sm" />
      <span className="font-mono text-xs text-muted-foreground">{task.identifier}</span>
      {showTitle ? <span className="min-w-0 truncate text-foreground">{task.title}</span> : null}
    </a>
  );
}

export function AskActions({ item, size = "sm", className }: { item: MixItem; size?: "xs" | "sm"; className?: string }) {
  if (!item.ask) return null;
  return (
    <span className={cn("flex shrink-0 items-center gap-2", className)}>
      {item.ask.secondary ? (
        <Button type="button" variant="ghost" size={size} className="shadow-none">{item.ask.secondary}</Button>
      ) : null}
      <Button type="button" variant="cta" size={size} className="shadow-none">{item.ask.primary}</Button>
    </span>
  );
}

export function OptionPills({ item, className }: { item: MixItem; className?: string }) {
  if (!item.ask?.options) return null;
  return (
    <span className={cn("flex flex-wrap items-center gap-1.5", className)}>
      {item.ask.options.map((option) => (
        <span
          key={option}
          className="inline-flex h-7 items-center rounded-full border border-border bg-background px-3 text-label text-foreground"
        >
          {option}
        </span>
      ))}
    </span>
  );
}

export function AgentName({ name, size = 20 }: { name: string; size?: 16 | 20 | 24 }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <AgentAvatar agent={agentFor(name)} size={size} />
      <span className="text-label font-label text-foreground">{name}</span>
    </span>
  );
}

/** The lightest treatment: one borderless line, the weight of "Ran two commands". */
export function QuietLine({ item, inset = false, showTime = true }: { item: MixItem; inset?: boolean; showTime?: boolean }) {
  const task = mixTask(item);
  const milestone = item.weight === "milestone";
  return (
    <a
      href={taskHref(task)}
      className={cn(
        "flex min-h-8 items-center gap-2 rounded-sm text-label text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        inset ? "px-3" : "px-1",
      )}
    >
      <span className="flex size-5 shrink-0 items-center justify-center">
        {milestone ? <StatusIcon status={item.statusAt ?? task.status} size="sm" /> : <ItemIcon item={item} />}
      </span>
      <span className={cn("shrink-0", item.actor === "system" && "italic")}>{item.verb}</span>
      <span className="min-w-0 truncate text-foreground">{milestone ? task.title : item.title}</span>
      {item.detail ? <span className="shrink-0">· {item.detail}</span> : null}
      <TaskId task={task} />
      {showTime ? (
        <span className="ml-auto shrink-0 pl-3 text-(length:--text-micro) tabular-nums">{item.ago}</span>
      ) : null}
    </a>
  );
}

export function Eyebrow({ children, tone = "muted" }: { children: React.ReactNode; tone?: "muted" | "info" }) {
  return (
    <span
      className={cn(
        "text-xs font-medium",
        tone === "info" ? "text-info" : "text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

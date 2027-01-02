import type { ReactNode } from "react";
import { Clock, Copy, Plus, Terminal, ThumbsDown, ThumbsUp } from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { MarkdownBody } from "@/components/MarkdownBody";
import { Button } from "@/components/ui/button";
import { storybookAgents } from "../../fixtures/paperclipData";

const mayer = { ...storybookAgents.find((agent) => agent.id === "agent-qa")!, name: "Mayer" };

const REQUEST =
  "Remind me this afternoon to switch the Daily Discord importance briefing to Private once the UI is live.";

const REPLY = [
  "Got it — I've scheduled a reminder for **today at 2:00 PM CST (America/Chicago)** (20:00 UTC) to ping you here to switch [Daily Discord importance briefing](/PAP/routines/daily-discord-importance-briefing) to **Private** once the UI is live.",
  "Let me know if you'd like me to move it to a different time this afternoon.",
].join("\n\n");

const toolbarButton =
  "inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

export function ThreadItem({ children, tight = false }: { children: ReactNode; tight?: boolean }) {
  return (
    <div data-conversation-typography="" className={tight ? "mt-3" : "mt-6"}>
      {children}
    </div>
  );
}

function HumanMessage() {
  return (
    <div data-conversation-typography="">
      <div data-conversation-message="human" className="flex w-full min-w-0 flex-col items-end gap-1">
        <div
          data-conversation-text="human"
          className="min-w-0 max-w-(--pct-85) break-words rounded-2xl rounded-br-tail bg-(--liveness-blue) px-3.5 py-2 text-copy text-white"
        >
          <MarkdownBody className="paperclip-markdown-on-accent">{REQUEST}</MarkdownBody>
        </div>
        <span className="px-1 text-(length:--text-micro) text-muted-foreground">4h ago</span>
      </div>
    </div>
  );
}

function AgentMessage() {
  return (
    <ThreadItem>
      <div data-conversation-message="agent" className="flex w-full min-w-0 flex-col items-start gap-1">
        <span className="flex items-center gap-2">
          <span className="flex size-5 shrink-0 items-center justify-center">
            <AgentAvatar agent={mayer} size={24} />
          </span>
          <span className="text-label font-label text-foreground">Mayer</span>
        </span>
        <span className="flex min-h-8 w-full min-w-0 items-center gap-2 text-muted-foreground">
          <span className="flex h-8 min-w-0 flex-1 items-center gap-2 text-xs">
            <span className="flex size-5 shrink-0 items-center justify-center">
              <Terminal className="size-3.5" aria-hidden="true" />
            </span>
            <span className="truncate">Ran two commands</span>
          </span>
        </span>
        <div
          data-conversation-text="final"
          className="w-full min-w-0 max-w-full break-words bg-transparent px-1 py-2 text-copy text-foreground"
        >
          <MarkdownBody>{REPLY}</MarkdownBody>
        </div>
        <div data-thread-tail="" className="flex w-full items-center justify-between gap-2 px-1">
          <span className="text-(length:--text-micro) text-muted-foreground">4h ago</span>
          <div className="flex items-center gap-0.5">
            <span className={toolbarButton}><Copy className="size-3.5" aria-hidden="true" /></span>
            <span className={toolbarButton}><ThumbsUp className="size-3.5" aria-hidden="true" /></span>
            <span className={toolbarButton}><ThumbsDown className="size-3.5" aria-hidden="true" /></span>
          </div>
        </div>
      </div>
    </ThreadItem>
  );
}

export function MonitorStrip() {
  return (
    <div role="note" className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <Clock className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="flex min-w-0 flex-col gap-2">
            <div className="text-sm font-medium text-foreground">Resumes in 15m</div>
            <div className="text-xs text-muted-foreground">Today, 2:00 PM · Attempt 1</div>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" className="shrink-0 shadow-none">Check now</Button>
      </div>
    </div>
  );
}

function Composer() {
  return (
    <div className="paperclip-task-chat-composer rounded-(--coordinator-card-radius) border border-border bg-card px-2.5 py-2 shadow-(--shadow-task-composer) dark:border-0 dark:bg-muted dark:shadow-none">
      <div className="flex items-center gap-2">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground">
          <Plus className="size-4" aria-hidden="true" />
        </span>
        <span className="flex min-h-8 min-w-0 flex-1 items-center px-1 text-sm leading-8 text-muted-foreground">Send a message</span>
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full">
          <AgentAvatar agent={mayer} size={24} />
        </span>
      </div>
    </div>
  );
}

export interface ChatFrameProps {
  label: string;
  title: string;
  note: string;
  children?: ReactNode;
  dock?: ReactNode;
  aside?: ReactNode;
}

export function ChatFrame({ label, title, note, children, dock, aside }: ChatFrameProps) {
  return (
    <div className="coordinator-workspace flex flex-col bg-background text-foreground">
      <div data-variant-caption="" className="flex items-baseline gap-3 border-b border-border bg-muted/40 px-6 py-3">
        <span className="font-mono text-xs text-muted-foreground">{label}</span>
        <span className="text-sm font-semibold text-foreground">{title}</span>
        <span className="min-w-0 text-xs text-muted-foreground">{note}</span>
      </div>
      <div className="flex">
        <div className="flex min-w-0 flex-1 flex-col px-6">
          <div className="mx-auto flex w-full max-w-(--tc-shell-max-w) flex-col pb-8 pt-6">
            <HumanMessage />
            <AgentMessage />
            {children}
          </div>
          <div
            data-conversation-typography=""
            className="mx-auto flex w-full max-w-(--tc-shell-max-w) shrink-0 flex-col gap-2 pb-4"
          >
            {dock}
            <MonitorStrip />
            <Composer />
          </div>
        </div>
        {aside}
      </div>
    </div>
  );
}

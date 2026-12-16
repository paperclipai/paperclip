import type { ReactNode } from "react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { cn } from "@/lib/utils";

export function ChatThreadFrame({
  title = "Launch Slack in Paperclip",
  identifier = "PAP-10529",
  narrow = false,
  children,
}: {
  title?: string;
  identifier?: string;
  narrow?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "mx-auto flex w-full flex-col bg-background text-foreground",
        narrow ? "max-w-sm border-x border-border" : "max-w-3xl",
      )}
    >
      <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="font-mono">{identifier}</span>
            <span>·</span>
            <span>Task chat</span>
          </div>
          <h1 className="truncate text-sm font-semibold text-foreground">{title}</h1>
        </div>
      </header>
      <div className="flex flex-col gap-5 px-4 py-5">{children}</div>
    </div>
  );
}

export function ViewerMessage({ children }: { children: ReactNode }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-lg rounded-2xl rounded-br-sm bg-primary px-3.5 py-2.5 text-sm leading-relaxed text-primary-foreground">
        {children}
      </div>
    </div>
  );
}

export function AgentMessage({
  name = "Launch Planner",
  timestamp = "1:24 PM",
  prose,
  children,
}: {
  name?: string;
  timestamp?: string;
  prose?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <AgentAvatar name={name} size={24} />
        <span className="text-sm font-semibold text-foreground">{name}</span>
        <span className="font-mono text-xs text-muted-foreground">{timestamp}</span>
      </div>
      {prose ? (
        <div className="space-y-2 text-sm leading-relaxed text-foreground">
          {prose}
        </div>
      ) : null}
      {children ? <div className="flex flex-col gap-3">{children}</div> : null}
    </div>
  );
}

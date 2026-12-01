import { lazy, Suspense, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp, CircleAlert, Inbox, PenLine, Plus, X } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Kbd } from "@/components/Kbd";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { sessionPath, sessionsLocationState, type useSessions } from "@/hooks/useSessions";
import { modKeyLabel } from "@/lib/nav-shortcuts";
import { queryKeys } from "@/lib/queryKeys";
import { useNavigate } from "@/lib/router";
import {
  closePane,
  focusPane,
  MAX_SESSION_PANES,
  openFreshPane,
  sessionPanesStore,
  settlePane,
  showInFocusedPane,
  useSessionPanes,
  type SessionPane,
} from "@/lib/session-panes";
import { pickDefaultSessionAgent } from "@/lib/sessions";
import { cn } from "@/lib/utils";
import { PaperclipLoading } from "@/components/AnimatedPaperclipIcon";

const TaskDetailSurface = lazy(() => import("@/pages/IssueDetail").then((module) => ({ default: module.TaskDetailSurface })));

export function SessionTaskDetail(props: ComponentProps<typeof TaskDetailSurface>) {
  return <Suspense fallback={<PaperclipLoading />}><TaskDetailSurface {...props} /></Suspense>;
}

type SessionsState = ReturnType<typeof useSessions>;

export const NEW_SESSION_PANE_KEYS = () => [modKeyLabel(), "T"];
export const CLOSE_SESSION_PANE_KEYS = () => [modKeyLabel(), "W"];

export const FRESH_PANE_SUGGESTIONS = [
  { label: "Triage my inbox", icon: Inbox },
  { label: "What's blocking the $10k goal?", icon: CircleAlert },
  { label: "Draft today's follow-ups", icon: PenLine },
] as const;

/** New sessions from a blank pane go to the Chief of Staff, else the usual default. */
export function freshPaneAgent(agents: readonly Agent[], state: Pick<SessionsState, "sessions">): Agent | null {
  return agents.find((agent) => /chief of staff/i.test(agent.name) && agent.status !== "terminated")
    ?? pickDefaultSessionAgent(agents, state.sessions);
}

function titleFrom(text: string) {
  const line = text.trim().split("\n")[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

/** "What should we work on?": a blank pane whose first message starts a session. */
export function FreshSessionPane({ pane, focused, state, onStarted }: {
  pane: SessionPane; focused: boolean; state: SessionsState; onStarted: (ref: string) => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const queryClient = useQueryClient();
  const agent = freshPaneAgent(state.agents, state);
  useEffect(() => {
    if (focused) inputRef.current?.focus();
  }, [focused, pane.id]);
  async function send(body: string) {
    const message = body.trim();
    if (!message || sending || !state.companyId) return;
    setSending(true);
    setError(null);
    try {
      const issue = await issuesApi.create(state.companyId, {
        title: titleFrom(message),
        description: message,
        status: "todo",
        priority: "medium",
        ...(agent ? { assigneeAgentId: agent.id } : {}),
        idempotencyKey: `session-pane:${pane.id}:${message.length}`,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(state.companyId) });
      setText("");
      onStarted(issue.identifier ?? issue.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t start the session. Try again.");
    } finally {
      setSending(false);
    }
  }
  return (
    <div className="flex h-full min-h-(--sz-420px) flex-col items-center justify-center gap-6 px-6 py-10">
      <div className="flex max-w-md flex-col items-center gap-2 text-center">
        <h2 className="font-serif text-3xl tracking-tight">What should we work on?</h2>
        <p className="text-(length:--text-compact) leading-relaxed text-muted-foreground">
          Your agents can read your sources, run tools and draft work for you.
        </p>
      </div>
      <div className="flex flex-col items-center gap-2">
        {FRESH_PANE_SUGGESTIONS.map(({ label, icon: Icon }) => (
          <button key={label} type="button" disabled={sending}
            onClick={() => { setText(label); void send(label); }}
            className="inline-flex items-center gap-2 rounded-full border border-border px-3.5 py-1.5 text-(length:--text-compact) text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
            <Icon className="size-4 text-muted-foreground" aria-hidden />
            {label}
          </button>
        ))}
      </div>
      <form className="w-full max-w-lg rounded-xl border border-border bg-card p-3"
        onSubmit={(event) => { event.preventDefault(); void send(text); }}>
        <textarea ref={inputRef} value={text} rows={2} disabled={sending}
          aria-label={agent ? `Message ${agent.name}` : "Message an agent"}
          placeholder={agent ? `Ask ${agent.name}…` : "Ask an agent…"}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send(text);
            }
          }}
          className="w-full resize-none bg-transparent text-(length:--text-compact) outline-none placeholder:text-muted-foreground" />
        <div className="mt-1 flex items-center gap-2">
          {agent && <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-(length:--text-micro) text-muted-foreground">
            <AgentAvatar agent={agent} size={16} />{agent.name}
          </span>}
          {error && <span role="alert" className="min-w-0 flex-1 truncate text-(length:--text-micro) text-destructive">{error}</span>}
          <Button type="submit" size="icon-sm" className="ml-auto size-7 rounded-full" disabled={!text.trim() || sending} aria-label="Start session">
            <ArrowUp aria-hidden />
          </Button>
        </div>
      </form>
    </div>
  );
}

function PaneFrame({ pane, focused, multi, onFocus, onClose, children }: {
  pane: SessionPane; focused: boolean; multi: boolean; onFocus: () => void; onClose: () => void; children: ReactNode;
}) {
  return (
    <section aria-label={pane.ref ? `Session ${pane.ref}` : "New session"} data-session-pane={pane.id} data-focused={focused || undefined}
      onMouseDownCapture={onFocus} onFocusCapture={onFocus}
      className={cn("group/pane relative flex min-w-0 flex-1 flex-col",
        multi && "overflow-y-auto border-r border-border last:border-r-0",
        multi && focused && "outline outline-1 -outline-offset-1 outline-primary/60")}>
      {multi && (
        <button type="button" onClick={onClose} aria-label="Close pane"
          className="absolute right-2 top-2 z-20 flex size-7 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/pane:opacity-100">
          <X className="size-4" aria-hidden />
        </button>
      )}
      {children}
    </section>
  );
}

/**
 * Tiled session panes. One pane renders exactly as before (the route's task
 * thread, scrolled by #main-content); two to four panes sit side by side, each
 * scrolling on its own, with the focused one outlined.
 */
export function SessionPanes({ routeRef, state, emptyState }: { routeRef: string | null; state: SessionsState; emptyState: ReactNode }) {
  const panes = useSessionPanes();
  const navigate = useNavigate();
  const multi = panes.panes.length > 1;

  // The focused pane mirrors the route: a row click or reload shows there.
  useEffect(() => {
    sessionPanesStore.update((current) => showInFocusedPane(current, routeRef));
  }, [routeRef]);

  const goTo = (ref: string | null) => navigate(ref ? sessionPath({ identifier: ref, id: ref }, state.url.search) : `/sessions${state.url.search ? `?${state.url.search}` : ""}`,
    { state: ref ? sessionsLocationState(state.url.search) : undefined });

  const focus = (pane: SessionPane) => {
    if (panes.focusedId === pane.id) return;
    sessionPanesStore.update((current) => focusPane(current, pane.id));
    if (pane.ref !== routeRef) goTo(pane.ref);
  };
  const close = (id: string) => {
    sessionPanesStore.update((current) => closePane(current, id));
    const next = sessionPanesStore.get();
    const focused = next.panes.find((pane) => pane.id === next.focusedId)!;
    if (focused.ref !== routeRef) goTo(focused.ref);
  };

  // ⌘T opens a blank pane; ⌘W closes the focused one. Browsers keep these
  // keys for tabs, so they fire in the desktop app; ⌘K offers both too.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key === "t") {
        event.preventDefault();
        sessionPanesStore.update(openFreshPane);
        if (routeRef) goTo(null);
      } else if (key === "w" && sessionPanesStore.get().panes.length > 1) {
        event.preventDefault();
        close(sessionPanesStore.get().focusedId);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const render = (pane: SessionPane) => {
    const focused = pane.id === panes.focusedId;
    if (pane.fresh) {
      return <FreshSessionPane pane={pane} focused={focused} state={state}
        onStarted={(ref) => { sessionPanesStore.update((current) => settlePane(current, pane.id, ref)); if (focused) goTo(ref); }} />;
    }
    if (!pane.ref) return emptyState;
    return multi ? <SessionTaskDetail key={pane.ref} issueRef={pane.ref} /> : <SessionTaskDetail key={pane.ref} />;
  };

  if (!multi) return <>{render(panes.panes[0]!)}</>;
  return (
    <div className="-mx-4 flex h-full min-h-0 md:-mx-6" data-session-panes={panes.panes.length}>
      {panes.panes.map((pane) => (
        <PaneFrame key={pane.id} pane={pane} focused={pane.id === panes.focusedId} multi
          onFocus={() => focus(pane)} onClose={() => close(pane.id)}>
          <div className={cn("flex min-h-full flex-col", pane.ref && !pane.fresh && "px-4")}>{render(pane)}</div>
        </PaneFrame>
      ))}
    </div>
  );
}

/** Header control: open another pane (shows the ⌘T hint). */
export function NewPaneButton({ className }: { className?: string }) {
  const panes = useSessionPanes();
  const navigate = useNavigate();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="New session pane" className={cn("size-8", className)}
          disabled={panes.panes.length >= MAX_SESSION_PANES}
          onClick={() => { sessionPanesStore.update(openFreshPane); navigate("/sessions"); }}>
          <Plus aria-hidden />
        </Button>
      </TooltipTrigger>
      <TooltipContent className="flex items-center gap-2">New session pane <Kbd keys={NEW_SESSION_PANE_KEYS()} /></TooltipContent>
    </Tooltip>
  );
}

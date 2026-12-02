import { useEffect, useState, type ReactNode } from "react";
import { Ban, Check, ChevronDown, ChevronLeft, ChevronUp, Clock, Ellipsis, ExternalLink, Send } from "lucide-react";
import { modKeyLabel } from "@/lib/nav-shortcuts";
import { HotkeyTooltip } from "@/components/HotkeyTooltip";
import { Kbd } from "@/components/Kbd";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { AgentWave, InboxThreadPriority, InboxThreadSourceTile } from "./InboxThreadList";
import { PRIORITY_NAMES, SOURCE_WHERE, laterOptions, type InboxThread } from "./inbox-threads";

/**
 * One thread, opened in place of the list (Wonder prototype OmniThread; the
 * same in-place model as Agentbox's Focus pane). The bar reads
 * "‹ INBOX / TITLE", then "n of N", previous/next, Done, Later, Hide, the
 * priority and More. The body is a centred 860px column: the title, who it is
 * from, the messages, then what you can do.
 */

function BarIcon({ label, keyHint, onClick, disabled, children }: { label: string; keyHint?: string; onClick?: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <HotkeyTooltip label={label} keys={keyHint ? [keyHint] : undefined} side="bottom">
      <button
        type="button"
        aria-label={label}
        aria-keyshortcuts={keyHint}
        disabled={disabled}
        onClick={onClick}
        className="flex size-8 items-center justify-center rounded-full border border-(--rf-hairline-strong) text-muted-foreground transition-[background-color,scale] hover:bg-(--rf-raised) hover:text-foreground enabled:active:scale-[0.97] disabled:opacity-40"
      >
        {children}
      </button>
    </HotkeyTooltip>
  );
}

function NavIcon({ label, keyHint, onClick, disabled, children }: { label: string; keyHint: string; onClick: () => void; disabled: boolean; children: ReactNode }) {
  return (
    <HotkeyTooltip label={label} keys={[keyHint]} side="bottom">
      <button
        type="button"
        aria-keyshortcuts={keyHint}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-[background-color,scale] hover:bg-(--rf-raised) hover:text-foreground enabled:active:scale-[0.97] disabled:opacity-40"
      >
        {children}
      </button>
    </HotkeyTooltip>
  );
}

export interface InboxThreadViewProps {
  thread: InboxThread;
  pos: number;
  total: number;
  onBack: () => void;
  onNav: (direction: 1 | -1) => void;
  onDone?: () => void;
  onLater?: () => void;
  onHide?: () => void;
  /** The one action that leaves the Inbox: open the source. */
  onOpenSource?: () => void;
  /** Message cards, oldest first. */
  children?: ReactNode;
  /** What you can do: options, a resolver, a reply box. */
  actions?: ReactNode;
  /** Pinned under the column (the reply bar). */
  dock?: ReactNode;
}

export function InboxThreadView({ thread, pos, total, onBack, onNav, onDone, onLater, onHide, onOpenSource, children, actions, dock }: InboxThreadViewProps) {
  const where = SOURCE_WHERE[thread.source];
  return (
    <div className="flex min-h-[calc(100dvh-3rem)] min-w-0 flex-1 flex-col" data-testid="inbox-thread-view" data-thread={thread.id}>
      <div className="sticky top-0 z-10 flex h-14 shrink-0 items-center gap-3 border-b border-border bg-background px-4 sm:px-7">
        <HotkeyTooltip label="Back to inbox" keys={["esc"]} side="bottom">
          <button
            type="button"
            aria-keyshortcuts="Escape"
            aria-label="Back to inbox"
            onClick={onBack}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-[background-color,scale] hover:bg-(--rf-raised) hover:text-foreground active:scale-[0.97]"
          >
            <ChevronLeft className="size-4" />
          </button>
        </HotkeyTooltip>
        <span className="hidden shrink-0 font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-(--rf-ink-3) sm:inline">Inbox /</span>
        <span className="min-w-0 max-w-[380px] truncate font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">{thread.title}</span>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {total > 0 && pos > 0 ? (
            <span className="hidden w-14 text-right font-mono text-xs tabular-nums text-(--rf-ink-3) sm:inline">{pos} of {total}</span>
          ) : null}
          <NavIcon label="Previous" keyHint="K" disabled={pos <= 1} onClick={() => onNav(-1)}><ChevronUp className="size-4" /></NavIcon>
          <NavIcon label="Next" keyHint="J" disabled={pos < 1 || pos >= total} onClick={() => onNav(1)}><ChevronDown className="size-4" /></NavIcon>
          <span className="mr-1" />
          {onDone ? <BarIcon label="Done" keyHint="E" onClick={onDone}><Check className="size-4" /></BarIcon> : null}
          {onLater ? <BarIcon label="Later" keyHint="L" onClick={onLater}><Clock className="size-4" /></BarIcon> : null}
          {onHide ? <BarIcon label="Hide" keyHint="X" onClick={onHide}><Ban className="size-4" /></BarIcon> : null}
          <span
            title={`Priority: ${PRIORITY_NAMES[thread.priority]}`}
            className="hidden h-8 w-[104px] items-center gap-2 rounded-lg border border-(--rf-hairline-strong) px-3 text-[13px] text-foreground sm:inline-flex"
          >
            <InboxThreadPriority priority={thread.priority} />
            {PRIORITY_NAMES[thread.priority]}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="More" className="flex size-8 items-center justify-center rounded-full border border-(--rf-hairline-strong) text-muted-foreground hover:bg-(--rf-raised) hover:text-foreground">
                <Ellipsis className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={pos >= total} onSelect={() => onNav(1)}>Skip</DropdownMenuItem>
              {onOpenSource && thread.openLabel ? (
                <DropdownMenuItem onSelect={onOpenSource}>
                  {thread.openLabel}
                  <Kbd reveal keys="O" />
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <div className="mx-auto flex w-full max-w-[860px] flex-1 flex-col px-4 pb-7 pt-10 sm:px-7">
        <h1 className="text-balance text-[32px] font-semibold leading-[1.2] tracking-[-0.6px] text-foreground">{thread.title}</h1>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <InboxThreadSourceTile source={thread.source} />
          <span className="text-[13px] text-muted-foreground">
            {thread.who}{thread.ctx ? ` · ${thread.ctx}` : ""} on {where}
          </span>
          {thread.tag ? (
            <span
              className={cn(
                "inline-flex h-6 items-center rounded-full border px-2.5 text-xs font-medium",
                thread.tone === "bad" ? "border-(--rf-failed) text-(--rf-failed)"
                  : thread.tone === "you" ? "border-(--rf-held) text-(--rf-held)"
                    : "border-(--rf-hairline-strong) text-muted-foreground",
              )}
            >
              {thread.tag}
            </span>
          ) : null}
        </div>
        <div className="mt-8 flex flex-col gap-3">{children}</div>
        {actions ? <div className="mt-4 flex flex-col gap-3 empty:hidden">{actions}</div> : null}
        {dock ? <div className="sticky bottom-0 mt-auto bg-background pb-2 pt-8">{dock}</div> : null}
      </div>
    </div>
  );
}

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).map((word) => word[0]).join("").slice(0, 2).toUpperCase() || "?";
}

/** One message in the thread: a bordered card with who, when and the text. */
export function InboxMessageCard({ who, at, children, me = false }: { who: string; at?: string | null; children: ReactNode; me?: boolean }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border bg-(--rf-panel) p-5" data-inbox-message>
      <div className="flex items-center gap-2.5">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-6 items-center justify-center rounded-full text-[11px] font-medium",
            me ? "bg-foreground font-semibold text-background" : "border border-(--rf-hairline-strong) text-muted-foreground",
          )}
        >
          {initials(who)}
        </span>
        <span className="text-sm font-medium text-foreground">{who}</span>
        {at ? (
          <time dateTime={at} title={new Date(at).toLocaleString()} className="text-[13px] text-(--rf-ink-3)">
            {new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
          </time>
        ) : null}
      </div>
      <div className="min-w-0 text-[15px] leading-[1.6] text-foreground">{children}</div>
    </div>
  );
}

/** The action card: a "Read:" line, then what you can do (prototype `x.act`). */
export function InboxActionCard({ read, children }: { read?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-(--rf-hairline-strong) bg-(--rf-raised) p-4" data-inbox-action-card>
      {read ? (
        <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <AgentWave className="text-muted-foreground" />
          <span className="min-w-0 flex-1">{read}</span>
        </div>
      ) : null}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** Numbered options, the first one recommended (prototype `opts`). 1–9 pick. */
export function InboxOptions({ options, onPick, busy }: { options: readonly { label: string; recommended?: boolean }[]; onPick: (index: number) => void; busy?: boolean }) {
  const [selected, setSelected] = useState(0);
  return (
    <div className="-mx-2 flex flex-col" role="group" aria-label="Options">
      {options.map((option, index) => (
        <button
          key={option.label}
          type="button"
          disabled={busy}
          data-selected={selected === index || undefined}
          onMouseEnter={() => setSelected(index)}
          onClick={() => onPick(index)}
          className="flex h-11 items-center gap-3 rounded-lg px-3 text-left disabled:opacity-60 data-[selected]:bg-(--rf-hover,var(--accent))"
        >
          <span
            className={cn(
              "flex size-6 items-center justify-center rounded-md border text-xs font-medium",
              selected === index ? "border-transparent bg-foreground text-background" : "border-(--rf-hairline-strong) text-foreground",
            )}
          >
            {index + 1}
          </span>
          <span className="text-sm font-medium text-foreground">{option.label}</span>
          {option.recommended ? <span className="ml-auto text-xs text-muted-foreground">Recommended</span> : null}
        </button>
      ))}
    </div>
  );
}

/**
 * The reply box (prototype composer): "To {who} in the thread", the text, then
 * Discard and Send ⌘↵. Nothing is sent until you press Send.
 */
export function InboxReplyBox({
  to,
  placeholder,
  sendLabel = "Send",
  busy = false,
  note,
  onSend,
  autoFocusSignal,
  compact = false,
}: {
  /** Folded to the prototype's one-line ask bar until focused or typed in. */
  compact?: boolean;
  to: string;
  placeholder?: string;
  sendLabel?: string;
  busy?: boolean;
  note?: ReactNode;
  onSend: (body: string) => Promise<unknown> | void;
  autoFocusSignal?: number;
}) {
  const [body, setBody] = useState("");
  const [area, setArea] = useState<HTMLTextAreaElement | null>(null);
  const [open, setOpen] = useState(!compact);
  const [focusOnOpen, setFocusOnOpen] = useState(false);
  useEffect(() => {
    if (!autoFocusSignal) return;
    setOpen(true);
    area?.focus();
  }, [autoFocusSignal, area]);
  useEffect(() => {
    if (focusOnOpen && area) {
      area.focus();
      setFocusOnOpen(false);
    }
  }, [area, focusOnOpen]);
  const send = async () => {
    if (!body.trim() || busy) return;
    await onSend(body);
    setBody("");
  };
  if (!open) {
    return (
      <button
        type="button"
        data-inbox-reply="folded"
        onClick={() => { setOpen(true); setFocusOnOpen(true); }}
        className="flex h-12 w-full items-center gap-3 rounded-xl border border-border bg-(--rf-panel) px-4 text-left text-sm text-muted-foreground hover:border-(--rf-hairline-strong)"
      >
        <span className="flex-1">{placeholder ?? `Reply to ${to}…`}</span>
        <Kbd reveal keys="R" />
      </button>
    );
  }
  return (
    <div
      className="flex flex-col rounded-xl border border-(--rf-hairline-strong) bg-(--rf-raised)"
      data-inbox-reply
      onBlur={(event) => { if (compact && !body.trim() && !event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false); }}
    >
      <div className="flex items-center gap-2.5 px-5 pt-5">
        <span aria-hidden="true" className="flex size-6 items-center justify-center rounded-full bg-foreground text-[11px] font-semibold text-background">Me</span>
        <span className="flex h-7 items-center gap-1.5 rounded-md border border-(--rf-hairline-strong) px-2 text-[13px] text-foreground">
          <span className="text-(--rf-ink-3)">To</span>{to}
        </span>
        <span className="text-[13px] text-muted-foreground">in the thread</span>
      </div>
      <div className="px-5 pb-4 pt-2 sm:pl-[52px]">
        <textarea
          ref={setArea}
          autoFocus={compact}
          value={body}
          rows={2}
          aria-label={`Reply to ${to}`}
          placeholder={placeholder ?? "Write a reply…"}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void send();
            }
            if (event.key === "Escape") {
              event.stopPropagation();
              event.currentTarget.blur();
            }
          }}
          className="w-full resize-none bg-transparent text-[15px] leading-[1.6] text-foreground outline-none placeholder:text-(--rf-ink-3)"
        />
      </div>
      <div className="flex items-center gap-3 border-t border-border px-5 py-3">
        <span className="min-w-0 flex-1 truncate text-[13px] text-(--rf-ink-3)">{note}</span>
        <button type="button" disabled={!body} onClick={() => setBody("")} className="px-3 py-2 text-[13px] text-muted-foreground hover:text-foreground disabled:opacity-40">
          Discard
        </button>
        <button
          type="button"
          disabled={busy}
          data-empty={!body.trim() || undefined}
          onClick={() => { if (body.trim()) void send(); else area?.focus(); }}
          className="inline-flex h-9 items-center gap-2 rounded-lg bg-foreground px-4 text-[13px] font-medium text-background transition-[opacity,scale] hover:opacity-90 active:scale-[0.97] data-[empty]:opacity-40"
        >
          <Send className="size-3.5" />
          {sendLabel}
          <Kbd reveal keys={[modKeyLabel(), "↵"]} className="ml-0" />
        </button>
      </div>
    </div>
  );
}

/** "Open in Gmail to reply": the explicit way out, like the Thread Actions frame. */
export function InboxOpenSourceButton({ label, onOpen }: { label: string; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="inline-flex h-9 items-center gap-2 self-start rounded-lg border border-(--rf-hairline-strong) px-3 text-[13px] text-foreground hover:bg-(--rf-raised)"
    >
      {label}
      <ExternalLink className="size-3.5 text-muted-foreground" />
      <Kbd reveal keys="O" className="ml-1" />
    </button>
  );
}

/** The prototype's Later picker: four times, 1–4 picks, Enter takes the third. */
export function InboxLaterPicker({ onPick, onClose, now }: { onPick: (until: string, said: string) => void; onClose: () => void; now?: Date }) {
  const options = laterOptions(now);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); onClose(); return; }
      const pick = event.key === "Enter" ? 2 : /^[1-4]$/.test(event.key) ? Number(event.key) - 1 : -1;
      if (pick >= 0) { event.preventDefault(); event.stopImmediatePropagation(); onPick(options[pick]!.until, options[pick]!.said); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[200px]" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Later"
        onMouseDown={(event) => event.stopPropagation()}
        className="flex w-[400px] max-w-[calc(100vw-32px)] flex-col rounded-xl bg-(--rf-raised) p-1.5 shadow-[0_0_0_1px_oklch(1_0_0/0.08),0_24px_64px_rgba(0,0,0,0.5)]"
      >
        <span className="truncate px-3 pb-2 pt-2 text-[13px] text-muted-foreground">Later: when should this come back?</span>
        {options.map((option, index) => (
          <button
            key={option.label}
            type="button"
            autoFocus={index === 2}
            onClick={() => onPick(option.until, option.said)}
            className={cn("flex h-10 items-center justify-between rounded-lg px-3 text-left text-sm text-foreground hover:bg-accent", index === 2 && "bg-accent")}
          >
            {option.label}
            <Kbd reveal keys={String(index + 1)} />
          </button>
        ))}
      </div>
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";
import { AudioLines, Keyboard, LoaderCircle, Mic, Pause, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ApiError } from "../../api/client";
import { hexDictationApi, type HexDictationState } from "../../api/hexDictation";
import {
  applyRamble,
  type RambleCard,
  type RambleCardFields,
  type RambleNamed,
  type RamblePriority,
} from "./ramble-parse";

type Phase = "checking" | "starting" | "listening" | "transcribing" | "idle" | "filing";

type ProblemKind = Exclude<HexDictationState, "ready"> | "notask" | "failed";

interface Problem {
  kind: ProblemKind;
  detail?: string | null;
}

const PROBLEM_COPY: Record<ProblemKind, { text: string; action: string | null }> = {
  "not-installed": { text: "Ramble uses Hex to hear you, and Hex isn't on this computer.", action: null },
  "not-running": { text: "Ramble uses Hex to hear you. Hex isn't open.", action: "Open Hex" },
  "no-model": { text: "Hex has no speech model loaded. Pick one in Hex.", action: "Open Hex" },
  busy: { text: "Hex is busy with another app. Try again when it's done.", action: "Retry" },
  notask: { text: "Didn't hear a task. Try: “Fix the login bug in widgets.”", action: "Talk again" },
  failed: { text: "Hex couldn't turn that into text.", action: "Talk again" },
};

const PRIORITY_OPTIONS: Array<{ value: RamblePriority; label: string }> = [
  { value: "critical", label: "Urgent" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

export interface RambleCaptureProps {
  agents: RambleNamed[];
  projects: RambleNamed[];
  defaultProjectId: string | null;
  /** Creates the tasks. Resolves with the cards that could not be created, which stay on screen. */
  onFile: (cards: RambleCard[]) => Promise<RambleCard[]>;
  /** Back to the typed composer. */
  onExit: () => void;
  /**
   * The dialog owns Escape (Radix hears it first). It calls this and closes
   * Ramble only when it returns false: Esc stops listening first, then leaves.
   */
  escapeHandlerRef?: MutableRefObject<(() => boolean) | null>;
}

function problemFromError(error: unknown): Problem {
  if (error instanceof ApiError) {
    const body = error.body as { state?: unknown; error?: unknown } | null;
    const state = typeof body?.state === "string" ? body.state : null;
    if (state === "not-installed" || state === "not-running" || state === "no-model" || state === "busy") {
      return { kind: state, detail: typeof body?.error === "string" ? body.error : null };
    }
    return { kind: "failed", detail: error.message };
  }
  return { kind: "failed", detail: error instanceof Error ? error.message : null };
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

function WaveBars({ active }: { active: boolean }) {
  return (
    <span aria-hidden className="flex h-4 items-center gap-[3px]">
      {[0, 1, 2, 3, 4].map((bar) => (
        <span
          key={bar}
          className={cn(
            "w-[3px] rounded-full bg-current transition-all",
            active ? "animate-pulse" : "opacity-40",
          )}
          style={{
            height: active ? `${[40, 80, 100, 70, 45][bar]}%` : "30%",
            animationDelay: `${bar * 120}ms`,
            animationDuration: "900ms",
          }}
        />
      ))}
    </span>
  );
}

function ChipSelect({
  label,
  value,
  onChange,
  options,
  flash,
  dashed,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
  flash: boolean;
  dashed?: boolean;
}) {
  return (
    <label
      className={cn(
        "relative inline-flex h-6 items-center rounded-full border px-2 text-xs text-muted-foreground transition-colors",
        "hover:bg-accent hover:text-accent-foreground focus-within:ring-2 focus-within:ring-ring/40",
        dashed ? "border-dashed" : "border-border",
        flash && "border-primary bg-primary/10 text-foreground",
      )}
    >
      <span className="sr-only">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="cursor-pointer appearance-none bg-transparent pr-0.5 outline-none"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function RambleCapture({
  agents,
  projects,
  defaultProjectId,
  onFile,
  onExit,
  escapeHandlerRef,
}: RambleCaptureProps) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [cards, setCards] = useState<RambleCard[]>([]);
  const [selected, setSelected] = useState(0);
  const [removed, setRemoved] = useState<Array<{ card: RambleCard; index: number }>>([]);
  const [flashes, setFlashes] = useState<Record<string, string[]>>({});
  const [typed, setTyped] = useState("");
  const [lastHeard, setLastHeard] = useState<string | null>(null);

  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const keyCounter = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const titleRefs = useRef(new Map<string, HTMLInputElement>());
  const mountedRef = useRef(true);

  const ctx = useMemo(() => ({ agents, projects }), [agents, projects]);
  const makeKey = useCallback(() => `ramble-${(keyCounter.current += 1)}`, []);

  const agentOptions = useMemo(
    () => [{ value: "", label: "Auto" }, ...agents.map((agent) => ({ value: agent.id, label: agent.name }))],
    [agents],
  );
  const projectOptions = useMemo(
    () => [{ value: "", label: "# No project" }, ...projects.map((project) => ({ value: project.id, label: `# ${project.name}` }))],
    [projects],
  );

  const flash = useCallback((key: string, fields: string[]) => {
    setFlashes((current) => ({ ...current, [key]: fields }));
    window.setTimeout(() => {
      if (!mountedRef.current) return;
      setFlashes((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }, 1400);
  }, []);

  const file = useCallback(
    async (toFile: RambleCard[]) => {
      const ready = toFile.filter((card) => card.title.trim());
      if (ready.length === 0 || phaseRef.current === "filing") return;
      setPhase("filing");
      try {
        const failed = await onFile(ready);
        if (!mountedRef.current) return;
        setCards(failed);
        setSelected(0);
        setPhase("idle");
        if (failed.length > 0) setProblem({ kind: "failed", detail: "Some tasks couldn't be created. They're still here." });
      } catch (error) {
        if (!mountedRef.current) return;
        setPhase("idle");
        setProblem(problemFromError(error));
      }
    },
    [onFile],
  );

  const ingest = useCallback(
    (text: string) => {
      const before = cardsRef.current;
      const result = applyRamble(text, before, ctx, makeKey);
      const cardsOut = result.cards.map((card) =>
        before.some((existing) => existing.key === card.key) || card.projectId || !defaultProjectId
          ? card
          : { ...card, projectId: defaultProjectId },
      );
      setCards(cardsOut);
      if (result.removed.length > 0) {
        setRemoved((current) => [...current, ...result.removed.map((card) => ({ card, index: cardsOut.length }))]);
      }
      for (const change of result.changed) flash(change.key, change.fields);
      if (result.added > 0) setSelected(cardsOut.length - 1);
      const understood = result.added > 0 || result.changed.length > 0 || result.removed.length > 0 || result.file;
      setProblem(understood || cardsOut.length > 0 ? null : { kind: "notask" });
      if (result.file) void file(cardsOut);
    },
    [ctx, defaultProjectId, file, flash, makeKey],
  );

  const startListening = useCallback(async () => {
    if (phaseRef.current === "listening" || phaseRef.current === "starting" || phaseRef.current === "filing") return;
    setProblem(null);
    setPhase("starting");
    try {
      await hexDictationApi.start();
      if (!mountedRef.current) {
        void hexDictationApi.cancel().catch(() => undefined);
        return;
      }
      setPhase("listening");
    } catch (error) {
      if (!mountedRef.current) return;
      setPhase("idle");
      setProblem(problemFromError(error));
    }
  }, []);

  const stopListening = useCallback(async () => {
    if (phaseRef.current !== "listening") return;
    setPhase("transcribing");
    try {
      const { text, heard } = await hexDictationApi.stop();
      if (!mountedRef.current) return;
      setPhase("idle");
      if (!heard) {
        if (cardsRef.current.length === 0) setProblem({ kind: "notask" });
        return;
      }
      setLastHeard(text);
      ingest(text);
    } catch (error) {
      if (!mountedRef.current) return;
      setPhase("idle");
      setProblem(problemFromError(error));
    }
  }, [ingest]);

  const cancelListening = useCallback(async () => {
    if (phaseRef.current !== "listening") return;
    setPhase("idle");
    await hexDictationApi.cancel().catch(() => undefined);
  }, []);

  const toggleListening = useCallback(() => {
    if (phaseRef.current === "listening") void stopListening();
    else if (phaseRef.current === "idle") void startListening();
  }, [startListening, stopListening]);

  const runProblemAction = useCallback(async () => {
    if (!problem) return;
    if (problem.kind === "not-running" || problem.kind === "no-model") {
      setPhase("checking");
      try {
        const status = problem.kind === "not-running" ? await hexDictationApi.open() : null;
        if (problem.kind === "no-model") await hexDictationApi.showWindow();
        if (!mountedRef.current) return;
        if (status && status.state !== "ready") {
          setPhase("idle");
          setProblem({ kind: status.state === "not-installed" ? "not-installed" : status.state, detail: status.message });
          return;
        }
        setPhase("idle");
        if (problem.kind === "not-running") void startListening();
        else setProblem(null);
      } catch (error) {
        if (!mountedRef.current) return;
        setPhase("idle");
        setProblem(problemFromError(error));
      }
      return;
    }
    void startListening();
  }, [problem, startListening]);

  // Check Hex and start listening as soon as Ramble opens, like Todoist's Ramble.
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    void (async () => {
      try {
        const status = await hexDictationApi.status();
        if (cancelled) return;
        if (status.state !== "ready") {
          setPhase("idle");
          setProblem({ kind: status.state, detail: status.message });
          return;
        }
        setPhase("idle");
        void startListening();
      } catch (error) {
        if (cancelled) return;
        setPhase("idle");
        setProblem(problemFromError(error));
      }
    })();
    rootRef.current?.focus();
    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (phaseRef.current === "listening" || phaseRef.current === "starting") {
        void hexDictationApi.cancel().catch(() => undefined);
      }
    };
  }, [startListening]);

  useEffect(() => {
    if (!escapeHandlerRef) return;
    escapeHandlerRef.current = () => {
      if (phaseRef.current === "listening" || phaseRef.current === "starting") {
        void cancelListening();
        return true;
      }
      const root = rootRef.current;
      const focused = document.activeElement;
      if (root && focused instanceof HTMLElement && focused !== root && root.contains(focused) && isTypingTarget(focused)) {
        root.focus();
        return true;
      }
      return phaseRef.current === "filing" || phaseRef.current === "transcribing";
    };
    return () => {
      escapeHandlerRef.current = null;
    };
  }, [cancelListening, escapeHandlerRef]);

  const updateCard = useCallback((key: string, patch: Partial<RambleCardFields>) => {
    setCards((current) => current.map((card) => (card.key === key ? { ...card, ...patch } : card)));
  }, []);

  const removeCard = useCallback((index: number) => {
    const card = cardsRef.current[index];
    if (!card) return;
    setCards((current) => current.filter((_, i) => i !== index));
    setRemoved((current) => [...current, { card, index }]);
    setSelected((current) => Math.max(0, Math.min(current, cardsRef.current.length - 2)));
  }, []);

  const restoreCard = useCallback(() => {
    setRemoved((current) => {
      const last = current[current.length - 1];
      if (!last) return current;
      setCards((cardsNow) => {
        const next = [...cardsNow];
        next.splice(Math.min(last.index, next.length), 0, last.card);
        return next;
      });
      setSelected(last.index);
      return current.slice(0, -1);
    });
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const meta = event.metaKey || event.ctrlKey;
    if (meta && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void file(cardsRef.current);
      return;
    }
    if (isTypingTarget(event.target)) return;
    const onButton = event.target instanceof HTMLButtonElement;
    if (event.key === " " && !onButton) {
      event.preventDefault();
      event.stopPropagation();
      toggleListening();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelected((current) => Math.max(0, Math.min(cardsRef.current.length - 1, current + step)));
    } else if (event.key === "Enter" && !onButton) {
      const card = cardsRef.current[selected];
      if (!card) return;
      event.preventDefault();
      event.stopPropagation();
      titleRefs.current.get(card.key)?.focus();
    } else if (event.key === "Backspace" || event.key === "Delete") {
      if (cardsRef.current.length === 0) return;
      event.preventDefault();
      removeCard(selected);
    } else if (event.key.toLowerCase() === "z" && !meta) {
      event.preventDefault();
      restoreCard();
    }
  };

  const submitTyped = () => {
    const text = typed.trim();
    if (!text) return;
    setTyped("");
    ingest(text);
  };

  const listening = phase === "listening";
  const busy = phase === "checking" || phase === "starting" || phase === "transcribing" || phase === "filing";
  const fileable = cards.filter((card) => card.title.trim()).length;
  const stateLabel =
    phase === "checking"
      ? "Checking Hex"
      : phase === "starting"
        ? "Starting"
        : listening
          ? "Listening"
          : phase === "transcribing"
            ? "Writing it down"
            : phase === "filing"
              ? `Adding ${fileable} ${fileable === 1 ? "task" : "tasks"}`
              : "Paused";
  const problemCopy = problem ? PROBLEM_COPY[problem.kind] : null;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex max-h-[70vh] min-h-[320px] flex-col outline-none"
      aria-label="Ramble"
    >
      <div className="flex items-center gap-3 border-b border-border px-4 py-3">
        <span className={cn("flex items-center gap-2 text-sm font-medium", listening ? "text-primary" : "text-foreground")}>
          <AudioLines className="size-4" />
          Ramble
        </span>
        <span className={cn("flex items-center gap-2 text-xs", listening ? "text-primary" : "text-muted-foreground")}>
          {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <WaveBars active={listening} />}
          {stateLabel}
        </span>
        <div className="ml-auto flex items-center gap-1">
          {listening ? (
            <Button size="xs" variant="outline" onClick={() => void stopListening()}>
              <Pause />
              Done talking
            </Button>
          ) : phase === "idle" && (!problem || problem.kind === "notask" || problem.kind === "failed") ? (
            <Button size="xs" variant="outline" onClick={() => void startListening()}>
              <Mic />
              {cards.length > 0 ? "Keep talking" : "Talk"}
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" onClick={onExit} title="Type the task instead">
            <Keyboard />
            Type instead
          </Button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3">
        {problemCopy ? (
          <div className="mb-3 flex items-center gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm">
            <span className="flex-1">
              {problemCopy.text}
              {problem?.detail && problem.kind === "failed" ? (
                <span className="block text-xs text-muted-foreground">{problem.detail}</span>
              ) : null}
            </span>
            {problemCopy.action ? (
              <Button size="xs" variant="outline" onClick={() => void runProblemAction()} disabled={busy}>
                {problemCopy.action}
              </Button>
            ) : null}
          </div>
        ) : null}

        {cards.length === 0 ? (
          <div className="flex h-full min-h-[160px] flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
            {listening ? (
              <>
                <p className="text-foreground">Say what needs doing, one task per sentence.</p>
                <p>
                  Try “Fix the login bug in widgets, high priority, give it to Codex.” Then press Space or Done
                  talking.
                </p>
              </>
            ) : phase === "transcribing" ? (
              <p>Turning what you said into tasks…</p>
            ) : !problem ? (
              <p>Press Space or Talk, then say your tasks.</p>
            ) : null}
          </div>
        ) : (
          <ol className="flex flex-col gap-2" aria-label="Tasks heard">
            {cards.map((card, index) => {
              const changed = flashes[card.key] ?? [];
              return (
                <li
                  key={card.key}
                  onMouseDown={() => setSelected(index)}
                  className={cn(
                    "group rounded-lg border px-3 py-2 transition-colors",
                    index === selected ? "border-ring/60 bg-accent/40" : "border-border",
                    changed.includes("title") && "border-primary bg-primary/5",
                  )}
                >
                  <div className="flex items-start gap-2">
                    <input
                      ref={(element) => {
                        if (element) titleRefs.current.set(card.key, element);
                        else titleRefs.current.delete(card.key);
                      }}
                      value={card.title}
                      onChange={(event) => updateCard(card.key, { title: event.target.value })}
                      onFocus={() => setSelected(index)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
                          event.preventDefault();
                          event.stopPropagation();
                          rootRef.current?.focus();
                        }
                      }}
                      placeholder="Task title"
                      aria-label={`Task ${index + 1} title`}
                      className="min-w-0 flex-1 bg-transparent text-sm font-medium outline-none placeholder:text-muted-foreground"
                    />
                    <button
                      type="button"
                      onClick={() => removeCard(index)}
                      className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                      aria-label={`Remove ${card.title || "task"}`}
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <ChipSelect
                      label="Assignee"
                      value={card.agentId ?? ""}
                      onChange={(value) => updateCard(card.key, { agentId: value || null })}
                      options={agentOptions}
                      flash={changed.includes("agentId")}
                    />
                    <ChipSelect
                      label="Priority"
                      value={card.priority ?? "medium"}
                      onChange={(value) => updateCard(card.key, { priority: value as RamblePriority })}
                      options={PRIORITY_OPTIONS}
                      flash={changed.includes("priority")}
                    />
                    <ChipSelect
                      label="Project"
                      value={card.projectId ?? ""}
                      onChange={(value) => updateCard(card.key, { projectId: value || null })}
                      options={projectOptions}
                      flash={changed.includes("projectId")}
                      dashed={!card.projectId}
                    />
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        {lastHeard && cards.length > 0 ? (
          <p className="mt-3 truncate text-xs text-muted-foreground" title={lastHeard}>
            Heard: “{lastHeard}”
          </p>
        ) : null}
      </div>

      <div className="flex items-center gap-2 border-t border-border px-4 py-3">
        <input
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
              event.preventDefault();
              event.stopPropagation();
              submitTyped();
            }
          }}
          placeholder="Or type what you'd say, then ↵"
          aria-label="Type what you'd say"
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
        {removed.length > 0 ? (
          <Button size="xs" variant="ghost" onClick={restoreCard} title="Bring back the last removed task (Z)">
            Undo
          </Button>
        ) : null}
        <Button
          size="sm"
          onClick={() => void file(cards)}
          disabled={fileable === 0 || phase === "filing"}
          title="Add the tasks (⌘↵)"
        >
          {phase === "filing" ? <LoaderCircle className="animate-spin" /> : null}
          {fileable > 0 ? `Add ${fileable} ${fileable === 1 ? "task" : "tasks"}` : "Add tasks"}
        </Button>
      </div>
      <p className="sr-only" aria-live="polite">
        {stateLabel}. {cards.length} {cards.length === 1 ? "task" : "tasks"}.
      </p>
    </div>
  );
}

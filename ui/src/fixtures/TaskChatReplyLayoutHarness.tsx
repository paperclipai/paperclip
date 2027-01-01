import { useEffect, useState } from "react";
import { revealWords, wordCount } from "../../storybook/support/design-sandbox/word-reveal";
import { parseCssTimeMs } from "@/components/task-chat/motion-tokens";
import { CoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { TaskChatBubbleActions } from "@/components/task-chat/TaskChatBubbleActions";
import { TaskChatRunnerTurn } from "@/components/task-chat/TaskChatRunnerTurn";
import { TaskChatThreadView } from "@/components/task-chat/TaskChatThreadView";
import { TaskChatPresentationProvider } from "@/components/task-chat/presentation-mode";
import { buildTurnTimelineRows } from "@/components/task-chat/transcript-adapter";
import type { TaskChatItem, TaskChatMessageItem, TaskChatTurnItem } from "@/components/task-chat/task-chat-model";

const prompt: TaskChatMessageItem = {
  id: "prompt", kind: "message", author: "human", isCurrentUser: true, text: "Summarize the results.", timestamp: "Just now",
};
const startedAt = Date.now();
const answer: TaskChatMessageItem = {
  id: "answer", kind: "message", author: "agent", authorName: "Engineer", channel: "final", sourceRunId: "run",
  atMs: startedAt, text: "The first group completed the review and checked every item on the list. The second group repeated the review and recorded its results in the same order. Both groups reported the same findings.\n\nThe full report is ready for review.",
};
const params = new URLSearchParams(location.search);
const cases = params.has("calls");
const sendingCase = params.has("sending");
const history = cases ? [prompt] : Array.from({ length: 14 }, (_, index) => ({ ...prompt, id: `prompt-${index}` }));
const count = cases ? Math.min(6, Math.max(0, Number(params.get("calls")) || 0)) : 0;
const names = ["Read", "Grep", "Bash", "Read", "Bash", "Bash"];
const targets = ["report.md", "review", "pnpm test", "results.md", "git diff --check", "git status --short"];
const calls: TaskChatItem[] = names.slice(0, count).map((name, index) => ({
  kind: "tool", id: `tool-${index}`, name, rawName: name, status: "completed", target: targets[index],
  detail: index === 0 ? "Both groups reported the same findings." : "Completed successfully.",
}));
const work: TaskChatItem[] = params.has("work") || calls.length ? [
  { ...answer, id: "progress", text: "I’ll check the report.", channel: "progress", interstitial: true },
  ...calls,
  ...(calls.length ? [] : [{ id: "check", kind: "protocol" as const, surface: "provider_activity" as const, family: "verification" as const,
    eventType: "verification.recorded", status: "completed" as const, title: "Verification", summary: "Review completed.",
    details: [{label: "Check", value: "Review completed."}], steps: [], links: [], children: [] }]),
] : [];
const turn: TaskChatTurnItem = {
  id: "turn", kind: "turn", settled: true, historical: true, standaloneHeader: true, agentName: answer.authorName,
  items: buildTurnTimelineRows(work, false), summary: { durationLabel: "18s", toolCount: 0, added: 0, removed: 0 },
};
const phases = ["streaming", "final", "completed", "saved"] as const;

export function TaskChatReplyLayoutHarness({ coordinator }: { coordinator: boolean }) {
  const [index, setIndex] = useState(cases ? 3 : 0);
  const phase = phases[index];
  const [words, setWords] = useState(3);
  const previewStream = phase === "final" && (cases || work.length > 0);
  useEffect(() => {
    if (!previewStream) return;
    const tick = parseCssTimeMs(getComputedStyle(document.documentElement).getPropertyValue("--motion-sandbox-word-tick"));
    const total = wordCount(answer.text);
    let count = 3;
    const timer = window.setInterval(() => {
      count += 3;
      setWords(count);
      if (count >= total) window.clearInterval(timer);
    }, tick * 3);
    return () => window.clearInterval(timer);
  }, [previewStream]);
  useEffect(() => {
    if (!cases || phase === "saved") return;
    const timer = window.setTimeout(() => setIndex(index + 1), [1800, 4200, 700][index]);
    return () => window.clearTimeout(timer);
  }, [index, phase]);
  const advance = () => {
    setWords(3);
    setIndex((index + 1) % phases.length);
  };
  const liveItems: TaskChatItem[] = [...work];
  if (phase === "final") {
    liveItems.push({ ...answer, streaming: previewStream, text: previewStream ? revealWords(answer.text, words) : answer.text });
  } else if (!cases && !work.length) {
    liveItems.push({ ...answer, channel: "progress", interstitial: true });
  }
  const tail = phase === "streaming" || phase === "final"
    ? <TaskChatRunnerTurn runId="run" status="running" agentName={answer.authorName} startedAtMs={startedAt - 18_000}
        items={liveItems} />
    : null;
  const items = sendingCase ? [
    { ...prompt, optimistic: phase === "streaming" ? "pending" as const : undefined, createdAtIso: new Date(startedAt).toISOString() },
    { ...prompt, id: "next", text: "The next message." },
  ] : phase === "completed" ? [...history, { ...turn, finalResponse: answer }]
    : phase === "saved" ? [...history, { ...answer, id: "saved", createdAtIso: new Date(startedAt).toISOString(), attachedTurn: turn }]
    : history;
  return (
    <CoordinatorPresentation.Provider value={coordinator}>
      <TaskChatPresentationProvider mode={coordinator ? "streamlined" : "production"}>
        <div className={`flex h-dvh flex-col ${coordinator ? "coordinator-workspace" : ""}`}>
          {cases ? <nav className="flex flex-wrap items-center justify-center gap-3 border-b border-border p-3 text-sm" aria-label="Prototype cases">
            <label htmlFor="calls">Tool calls</label>
            <select id="calls" value={count} className="rounded-md border border-border bg-background px-2 py-1"
              onChange={event => { const url = new URL(location.href); url.searchParams.set("calls", event.target.value); location.assign(url); }}>
              {[0, 1, 2, 3, 4, 5, 6].map(value => <option key={value} value={value}>{value === 6 ? "6+" : value}</option>)}
            </select>
            <button type="button" className="rounded-md bg-muted px-3 py-1 font-medium hover:bg-accent" onClick={advance}>
              {phase === "saved" ? "Replay" : "Advance reply"}
            </button>
            <output className="text-muted-foreground" aria-label="Reply state">{phase}</output>
          </nav> : <>
            <button type="button" onClick={advance}>{phase === "saved" ? "Replay" : "Advance reply"}</button>
            <output>{phase}</output>
          </>}
          <div className={cases ? "mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col px-4 py-6" : "contents"}>
            <TaskChatThreadView items={items} tail={sendingCase ? null : tail}
              renderMessageActions={item => item.author === "agent" && <TaskChatBubbleActions copyText={item.text} />} />
          </div>
        </div>
      </TaskChatPresentationProvider>
    </CoordinatorPresentation.Provider>
  );
}

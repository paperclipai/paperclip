import { useState } from "react";
import { CoordinatorPresentation } from "@/components/coordinator/CoordinatorPresentation";
import { TaskChatBubbleActions } from "@/components/task-chat/TaskChatBubbleActions";
import { TaskChatRunnerTurn } from "@/components/task-chat/TaskChatRunnerTurn";
import { TaskChatThreadView } from "@/components/task-chat/TaskChatThreadView";
import { TaskChatPresentationProvider } from "@/components/task-chat/presentation-mode";
import type { TaskChatMessageItem, TaskChatTurnItem } from "@/components/task-chat/task-chat-model";

const prompt: TaskChatMessageItem = {
  id: "prompt", kind: "message", author: "human", isCurrentUser: true, text: "Summarize the results.", timestamp: "Just now",
};
const history = Array.from({ length: 14 }, (_, index) => ({ ...prompt, id: `prompt-${index}` }));
const startedAt = Date.now();
const answer: TaskChatMessageItem = {
  id: "answer", kind: "message", author: "agent", authorName: "Engineer", channel: "final", sourceRunId: "run",
  atMs: startedAt, text: "The first group completed the review and checked every item on the list. The second group repeated the review and recorded its results in the same order. Both groups reported the same findings.\n\nThe full report is ready for review.",
};
const turn: TaskChatTurnItem = {
  id: "turn", kind: "turn", settled: true, historical: true, standaloneHeader: true, agentName: answer.authorName,
  items: [], summary: { durationLabel: "18s", toolCount: 0, added: 0, removed: 0 },
};
const phases = ["streaming", "final", "completed", "saved"] as const;

export function TaskChatReplyLayoutHarness({ coordinator }: { coordinator: boolean }) {
  const [index, setIndex] = useState(0);
  const phase = phases[index];
  const tail = phase === "streaming" || phase === "final"
    ? <TaskChatRunnerTurn runId="run" status="running" agentName={answer.authorName} startedAtMs={startedAt}
        items={[phase === "streaming" ? { ...answer, channel: "progress", interstitial: true } : answer]} />
    : null;
  const items = phase === "completed" ? [...history, { ...turn, finalResponse: answer }]
    : phase === "saved" ? [...history, { ...answer, id: "saved", createdAtIso: new Date(startedAt).toISOString(), attachedTurn: turn }]
    : history;
  return (
    <CoordinatorPresentation.Provider value={coordinator}>
      <TaskChatPresentationProvider mode={coordinator ? "streamlined" : "production"}>
        <div className={`flex h-dvh flex-col ${coordinator ? "coordinator-workspace" : ""}`}>
          <button type="button" onClick={() => setIndex(index + 1)} disabled={phase === "saved"}>Advance reply</button>
          <output>{phase}</output>
          <TaskChatThreadView items={items} tail={tail}
            renderMessageActions={item => item.author === "agent" && <TaskChatBubbleActions copyText={item.text} />} />
        </div>
      </TaskChatPresentationProvider>
    </CoordinatorPresentation.Provider>
  );
}

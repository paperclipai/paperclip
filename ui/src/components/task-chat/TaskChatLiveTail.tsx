import { lazy, Suspense, type ReactElement } from "react";
import { groupImageResources } from "./image-resources";
import { TaskChatMessageBody } from "./TaskChatBubble";
import type { TaskChatItem, TaskChatRuntimeRequestDecision, TaskChatRuntimeRequestItem } from "./task-chat-model";
import { TaskChatToolCard } from "./TaskChatToolCard";
import { TaskChatUsageReadout } from "./TaskChatUsageReadout";
import { TaskChatRunnerActivityGroup } from "./TaskChatRunnerActivityGroup";
import { TaskChatThinking } from "./TaskChatThinking";
import { buildTurnTimelineRows } from "./transcript-adapter";
import { visibleTranscriptPlaceholder } from "./TaskChatShimmer";

const LazyTaskChatProtocolCard = lazy(() =>
  import("./TaskChatProtocolCard").then((m) => ({
    default: m.TaskChatProtocolCard,
  })),
);

/**
 * Live body for legacy runner transcripts. The adapter drops debug plumbing;
 * the same activity group as the native runner shows one rolling current row
 * with friendly tool labels and explicitly expandable history. The status pill
 * above this body (`TaskChatLiveRunPill`) owns the run-status affordance.
 *
 * Stable assistant and runtime-request boundaries compact the rows into an
 * ordered turn timeline. Commentary remains readable above the activity group
 * it introduced, and resolved request receipts keep their original slot.
 */
export function TaskChatLiveTail({
  items,
  emptyMessage,
  excludeFinal = false,
  onRuntimeRequestDecision,
}: {
  items: readonly TaskChatItem[];
  /** Shown when nothing renderable has streamed yet (queued / pre-first-token). */
  emptyMessage?: string;
  /** New-runner turn renders final-answer messages in its dedicated response slot. */
  excludeFinal?: boolean;
  onRuntimeRequestDecision?: (
    item: TaskChatRuntimeRequestItem,
    decision: TaskChatRuntimeRequestDecision,
  ) => void | Promise<void>;
}) {
  const visibleItems = excludeFinal
    ? items.filter((item) => item.kind !== "message" || item.interstitial)
    : items;
  const rows = groupImageResources(buildTurnTimelineRows(visibleItems, true))
    .map((item) => renderTailRow(item, onRuntimeRequestDecision))
    .filter((row): row is ReactElement => row != null);

  if (rows.length === 0) {
    const placeholder = visibleTranscriptPlaceholder(emptyMessage);
    return placeholder ? (
      <div className="px-1 py-1 text-xs text-muted-foreground/70">{placeholder}</div>
    ) : null;
  }

  return <div className="flex flex-col gap-2">{rows}</div>;
}

function renderTailRow(
  item: TaskChatItem,
  onRuntimeRequestDecision?: (
    item: TaskChatRuntimeRequestItem,
    decision: TaskChatRuntimeRequestDecision,
  ) => void | Promise<void>,
): ReactElement | null {
  switch (item.kind) {
    case "message": {
      if (!item.text.trim()) return null;
      return <TaskChatMessageBody key={item.id} item={item} testId="task-chat-live-text" replayPartial />;
    }
    case "tool":
      return (
        <div key={item.id}>
          <TaskChatToolCard item={item} />
        </div>
      );
    case "usage":
      return (
        <div key={item.id}>
          <TaskChatUsageReadout item={item} />
        </div>
      );
    case "thinking":
      return <TaskChatThinking key={item.id} item={item} />;
    case "activity_phase":
      return (
        <TaskChatRunnerActivityGroup
          key={item.id}
          item={item}
        />
      );
    case "protocol":
      return (
        <Suspense key={item.id} fallback={null}>
          <LazyTaskChatProtocolCard item={item} onRuntimeRequestDecision={onRuntimeRequestDecision} />
        </Suspense>
      );
    // Markers, interactions, briefs, statuses, turns, and dropped debug kinds
    // cannot appear as direct live-tail rows.
    default:
      return null;
  }
}

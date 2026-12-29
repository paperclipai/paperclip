import type { ReactNode } from "react";
import { ThreadItem } from "../chat-task-events/ChatFrame";
import { MIX_ITEMS, type MixItem } from "./fixtures";
import { QuietLine } from "./parts";
import { FinishedReply, TodayAskCard, TodaySuggestionCard } from "./StreamVariants";

/**
 * Follow-up to variant 03: the quiet lines without the dock. History becomes
 * lines; anything that needs the viewer stays a card at the place in the feed
 * where it was raised, exactly as the chat positions it today.
 *
 * `scope` picks the events. "today" keeps only what the chat already receives,
 * so the frame is a pure restyle. "all" adds the move to review, the finish and
 * the open approval, none of which reach the chat today.
 */
function LineFeed({ scope }: { scope: "today" | "all" }) {
  const blocks: ReactNode[] = [];
  let run: MixItem[] = [];

  const flush = () => {
    if (!run.length) return;
    const lines = run;
    run = [];
    blocks.push(
      <ThreadItem key={`lines:${lines[0]!.id}`} tight>
        <div className="flex flex-col">
          {lines.map((item) => <QuietLine key={item.id} item={item} />)}
        </div>
      </ThreadItem>,
    );
  };
  const card = (item: MixItem, node: ReactNode) => {
    flush();
    blocks.push(<ThreadItem key={item.id}>{node}</ThreadItem>);
  };

  for (const item of MIX_ITEMS) {
    switch (item.kind) {
      case "task_created":
      case "request_resolved":
      case "request_closed":
        run.push(item);
        break;
      case "task_moved":
        if (scope === "all") run.push(item);
        break;
      case "task_finished":
        if (scope === "all") run.push(item);
        else card(item, <FinishedReply item={item} />);
        break;
      case "request_open":
        if (scope === "all" || item.ask?.options) card(item, <TodayAskCard item={item} />);
        break;
      case "task_suggested":
        card(item, <TodaySuggestionCard item={item} />);
        break;
    }
  }
  flush();
  return <>{blocks}</>;
}

/** 11 · Only the look of history changes. Same events as the shipped chat, no dock. */
export function LinesOnly() {
  return <LineFeed scope="today" />;
}

/** 12 · The same lines, plus the three events the chat does not receive today. */
export function LinesWithMissingEvents() {
  return <LineFeed scope="all" />;
}

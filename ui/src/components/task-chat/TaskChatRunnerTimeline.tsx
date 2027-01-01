import { useId, type ReactNode } from "react";
import { Terminal } from "lucide-react";
import { ActivityDisclosureButton, CompletedActivityLabel, ExpandedActivity } from "./TaskChatRunnerActivityGroup";
import { useTaskChatExpansion } from "./expansion-state";
import { TaskChatMessageBody } from "./TaskChatBubble";
import { humanizeToolName, isGenericToolName } from "./tool-taxonomy";
import { groupImageResources } from "./image-resources";
import type { TaskChatActivityPhaseItem, TaskChatTurnChildItem, TaskChatTurnItem } from "./task-chat-model";

function isRunnerWorkRow(row: TaskChatTurnChildItem) {
  // A workflow that is still running stays in view below the reply's fold.
  return row.kind === "activity_phase" || row.kind === "subagent_group" || (row.kind === "workflow" && row.status !== "running");
}

type Activity = TaskChatActivityPhaseItem["items"][number];

function callName(item: Activity): string | undefined {
  if (item.kind === "tool") return item.appToolName || item.rawName || item.name;
  if (item.kind === "protocol" && item.surface === "provider_activity" && item.family === "tool_execution") {
    return item.details.find(detail => detail.label === "Name")?.value || item.title;
  }
}

function commandLabel(count: number, name: string | null | undefined, checks: boolean) {
  if (!count || (count === 1 && (isGenericToolName(name) || name === "Unnamed tool"))) {
    return checks ? "Ran checks" : "Activity";
  }
  if (count === 1) return humanizeToolName(name);
  const number = ["", "", "two", "three", "four", "five"][count];
  return number ? `Ran ${number} commands` : "Ran commands";
}

export function compactWorkLabel(marks: readonly import("@/api/activity").RunWorkMark[] | undefined, start = -Infinity, end = Infinity) {
  const work = marks?.filter(mark => Date.parse(mark.at) >= start && Date.parse(mark.at) < end);
  if (!work?.length) return undefined;
  const tools = work.filter(mark => mark.kind === "tool");
  return commandLabel(tools.length, tools[0]?.name, work.some(mark => mark.kind === "check"));
}

/** Live and saved replies share one fold. Plans, files and requests keep their slots. */
export function TaskChatRunnerTimeline({ turnId, rows, completed, keepText = false, history, renderChild }: {
  turnId: string;
  rows: readonly TaskChatTurnChildItem[];
  completed: boolean;
  /** Text after a steered message can answer it, so the fold hides only the work. */
  keepText?: boolean;
  history?: TaskChatTurnItem["workHistory"];
  renderChild: (row: TaskChatTurnChildItem) => ReactNode;
}) {
  const [expanded, setExpanded] = useTaskChatExpansion(`${turnId}:work`, false);
  const controls = useId();
  const phases = rows.filter(row => row.kind === "activity_phase");
  const activities = phases.flatMap(phase => phase.items);
  const names = activities.map(callName).filter((name): name is string => Boolean(name));
  const checks = activities.some(item => item.kind === "protocol" && item.surface === "provider_activity" && item.family === "verification");
  const localLabel = phases.some(phase => (phase.interstitial && !keepText) || phase.items.length) || rows.some(row => row.kind !== "activity_phase" && isRunnerWorkRow(row))
    ? commandLabel(names.length, names[0], checks) : null;
  const label = history?.label ?? localLabel;
  const fold = completed && Boolean(label);
  const single = names.length === 1 || (!names.length && activities.length === 1);
  const historyMessage = history?.message;
  if (!rows.length && !fold) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="task-chat-turn-timeline" data-work-disclosure={fold ? "" : undefined}>
      {fold && <ActivityDisclosureButton expanded={expanded} controls={controls} onToggle={() => {
        if (!expanded) history?.inspect();
        setExpanded(!expanded);
      }}>
        <CompletedActivityLabel icon={Terminal} label={label!} />
      </ActivityDisclosureButton>}
      <div id={controls} className="contents">
        {expanded && historyMessage && <div role="status" className="text-xs text-muted-foreground">{historyMessage}</div>}
        {groupImageResources(rows).map(row => fold && !expanded && isRunnerWorkRow(row) && !(keepText && row.kind === "activity_phase" && row.interstitial) ? null : (
          <div key={row.id} className="min-w-0" data-testid="task-chat-turn-timeline-row"
            data-timeline-row-id={row.id} data-thread-anchor={row.id}>
            {fold && row.kind === "activity_phase" ? <>
              {row.interstitial && <TaskChatMessageBody item={row.interstitial} testId="task-chat-phase-interstitial" />}
              {expanded && <ol className="flex min-w-0 flex-col gap-1 pl-2" aria-label="Activity history">
                {row.items.map(item => <ExpandedActivity key={item.id} item={item} active={false}
                  showDetails={single && (Boolean(callName(item)) || activities.length === 1)} />)}
              </ol>}
            </> : renderChild(row)}
          </div>
        ))}
      </div>
    </div>
  );
}

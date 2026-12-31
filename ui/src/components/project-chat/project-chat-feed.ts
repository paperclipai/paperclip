import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import type { TaskChatItem } from "@/components/task-chat/task-chat-model";

export interface ProjectChatFeedRow {
  key: string;
  ms: number;
  item: TaskChatItem | null;
  lane: string | null;
  node: HTMLDivElement;
  className?: string;
}

export interface ProjectChatFeedLane {
  issueId: string | null;
  ready: boolean;
  failed: boolean;
  dock: boolean;
  windowStart: number;
  hasOlder: boolean;
  loadingOlder: boolean;
  olderError: boolean;
  loadOlder: () => unknown;
  rows: readonly ProjectChatFeedRow[];
  tail: HTMLDivElement | null;
}

export type ProjectChatFeedLanes = ReadonlyMap<string, ProjectChatFeedLane>;

const EMPTY_LANE: ProjectChatFeedLane = {
  issueId: null,
  ready: false,
  failed: false,
  dock: false,
  windowStart: -Infinity,
  hasOlder: false,
  loadingOlder: false,
  olderError: false,
  loadOlder: () => undefined,
  rows: [],
  tail: null,
};

function sameRows(left: readonly ProjectChatFeedRow[], right: readonly ProjectChatFeedRow[]) {
  return left.length === right.length && left.every((row, index) => {
    const other = right[index]!;
    return row.node === other.node && row.ms === other.ms && row.item === other.item && row.className === other.className;
  });
}

export function createProjectChatFeed() {
  let lanes: ProjectChatFeedLanes = new Map();
  const listeners = new Set<() => void>();
  const replace = (next: ProjectChatFeedLanes) => {
    lanes = next;
    listeners.forEach((listener) => listener());
  };
  return {
    host: null as HTMLDivElement | null,
    lanes: () => lanes,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(lane: string, patch: Partial<ProjectChatFeedLane>) {
      const current = lanes.get(lane) ?? EMPTY_LANE;
      const changed = (Object.keys(patch) as (keyof ProjectChatFeedLane)[]).some((key) => key === "rows"
        ? !sameRows(current.rows, patch.rows!)
        : !Object.is(current[key], patch[key]));
      if (changed) replace(new Map(lanes).set(lane, { ...current, ...patch }));
    },
    remove(lane: string) {
      if (!lanes.has(lane)) return;
      const next = new Map(lanes);
      next.delete(lane);
      replace(next);
    },
  };
}

export type ProjectChatFeed = ReturnType<typeof createProjectChatFeed>;

export function useProjectChatFeedValue<T>(feed: ProjectChatFeed, select: (lanes: ProjectChatFeedLanes) => T): T {
  return useSyncExternalStore(feed.subscribe, useCallback(() => select(feed.lanes()), [feed, select]));
}

export interface ProjectChatLaneSlot {
  feed: ProjectChatFeed;
  lane: string;
  shell: HTMLElement | null;
  active: boolean;
  docked: boolean;
}

export const ProjectChatLaneSlotContext = createContext<ProjectChatLaneSlot | null>(null);
export const useProjectChatLaneSlot = () => useContext(ProjectChatLaneSlotContext);

export function createProjectChatFeedNode(lane: string | null, anchor?: string) {
  const node = document.createElement("div");
  node.dataset.conversationTypography = "";
  if (lane) node.dataset.projectChatLane = lane;
  if (anchor) node.dataset.threadAnchor = anchor;
  return node;
}

export function orderProjectChatRows(rows: readonly ProjectChatFeedRow[], windowStart: number) {
  const shown = new Set<string>();
  const firstCopy = ({ item }: ProjectChatFeedRow) => {
    if (item?.kind !== "pending_question" && item?.kind !== "decision_receipt") return true;
    if (shown.has(item.id)) return false;
    shown.add(item.id);
    return true;
  };
  return rows
    .filter((row) => (!(row.ms < windowStart) || row.item?.kind === "pending_question") && firstCopy(row))
    .map((row, index) => ({ row, index }))
    .sort((left, right) => left.row.ms - right.row.ms || left.index - right.index)
    .map(({ row }) => row);
}

export function arrangeProjectChatNodes(host: HTMLElement, nodes: readonly HTMLElement[]) {
  const wanted = new Set<Node>(nodes);
  for (const child of [...host.childNodes]) if (!wanted.has(child)) child.remove();
  let cursor = host.firstChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextSibling;
    else host.insertBefore(node, cursor);
  }
}

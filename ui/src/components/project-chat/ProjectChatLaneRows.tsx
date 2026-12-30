import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { TaskChatItem } from "@/components/task-chat/task-chat-model";
import { createProjectChatFeedNode, type ProjectChatFeed, type ProjectChatFeedRow, type ProjectChatLaneSlot } from "./project-chat-feed";

export interface ProjectChatLaneItem {
  item: TaskChatItem;
  content: ReactNode;
  className?: string;
}

function AttachNode({ feed, node }: { feed: ProjectChatFeed; node: HTMLDivElement }) {
  useLayoutEffect(() => {
    if (!node.parentNode) feed.host?.append(node);
  }, [feed, node]);
  return null;
}

export function ProjectChatLaneRows({ slot, items, itemTimes, header, tail, tailClassName }: {
  slot: ProjectChatLaneSlot;
  items: readonly ProjectChatLaneItem[];
  itemTimes?: ReadonlyMap<string, number>;
  header: ReactNode;
  tail: ReactNode;
  tailClassName?: string;
}) {
  const { feed, lane, shell, active } = slot;
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const [tailNode] = useState(() => createProjectChatFeedNode(lane));
  const rows = useMemo(() => {
    let latest = -Infinity;
    return items.map(({ item, className }): ProjectChatFeedRow => {
      const key = item.kind === "message" ? item.renderKey ?? item.id : item.id;
      const time = itemTimes?.get(item.id);
      if (time !== undefined && Number.isFinite(time)) latest = Math.max(latest, time);
      let node = nodes.current.get(key);
      if (!node) {
        node = createProjectChatFeedNode(lane, key);
        nodes.current.set(key, node);
      }
      return { key, ms: latest, item, lane, node, className };
    });
  }, [items, itemTimes, lane]);
  useLayoutEffect(() => {
    const kept = new Set(rows.map((row) => row.key));
    for (const key of nodes.current.keys()) if (!kept.has(key)) nodes.current.delete(key);
    for (const { node, item } of rows) {
      if (!item) continue;
      node.dataset.threadItemKind = item.kind === "message" ? item.author : item.kind;
      if (item.kind === "message") node.id = `comment-${item.id}`;
    }
    feed.publish(lane, { rows });
  }, [feed, lane, rows]);
  useLayoutEffect(() => {
    tailNode.className = tailClassName ?? "";
    feed.publish(lane, { tail: tailNode });
  }, [feed, lane, tailNode, tailClassName]);
  useLayoutEffect(() => () => {
    feed.publish(lane, { rows: [], tail: null });
    tailNode.remove();
  }, [feed, lane, tailNode]);
  return (
    <>
      {active && shell && header ? createPortal(<div className="mx-auto w-full max-w-(--tc-shell-max-w) empty:hidden">{header}</div>, shell.querySelector("[data-project-chat-header]") ?? shell) : null}
      {rows.map((row, index) => createPortal(<><AttachNode feed={feed} node={row.node} />{items[index]!.content}</>, row.node, row.key))}
      {createPortal(tail, tailNode)}
    </>
  );
}

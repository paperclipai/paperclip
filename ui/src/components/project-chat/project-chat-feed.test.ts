// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { arrangeProjectChatNodes, createProjectChatFeed, createProjectChatFeedNode, orderProjectChatRows, type ProjectChatFeedRow } from "./project-chat-feed";

const row = (key: string, ms: number, lane: string | null): ProjectChatFeedRow => ({ key, ms, lane, item: null, node: createProjectChatFeedNode(lane, key) });

describe("project chat feed", () => {
  it("orders rows of several conversations by time and hides what is older than the loaded window", () => {
    const rows = [row("a1", 1, "a"), row("a4", 4, "a"), row("b2", 2, "b"), row("p3", 3, null)];
    expect(orderProjectChatRows(rows, -Infinity).map(({ key }) => key)).toEqual(["a1", "b2", "p3", "a4"]);
    expect(orderProjectChatRows(rows, 2).map(({ key }) => key)).toEqual(["b2", "p3", "a4"]);
  });

  it("shows a request or a past answer once when several conversations track its task", () => {
    const copies = (["pending_question", "decision_receipt"] as const).flatMap((kind, index) => ["a", "b"].map((lane) => ({
      ...row(`${lane}-${kind}`, index, lane), item: { id: kind, kind } as unknown as ProjectChatFeedRow["item"],
    })));
    expect(orderProjectChatRows(copies, -Infinity).map(({ key }) => key)).toEqual(["a-pending_question", "a-decision_receipt"]);
    expect(orderProjectChatRows(copies.filter(({ lane }) => lane === "b"), -Infinity)).toHaveLength(2);
  });

  it("adds, moves and removes nodes without touching the ones that stay in place", () => {
    const host = document.createElement("div");
    const [a, b, c, d] = ["a", "b", "c", "d"].map((key) => createProjectChatFeedNode(null, key)) as HTMLDivElement[];
    arrangeProjectChatNodes(host, [a!, b!, d!]);
    const insert = vi.spyOn(host, "insertBefore");
    arrangeProjectChatNodes(host, [a!, b!, c!, d!]);
    expect([...host.children]).toEqual([a, b, c, d]);
    expect(insert).toHaveBeenCalledTimes(1);
    arrangeProjectChatNodes(host, [b!, d!]);
    expect([...host.children]).toEqual([b, d]);
  });

  it("tells listeners only about real changes", () => {
    const feed = createProjectChatFeed();
    const changed = vi.fn();
    feed.subscribe(changed);
    const rows = [row("a1", 1, "a")];
    feed.publish("a", { ready: true, rows });
    feed.publish("a", { ready: true, rows: [...rows] });
    expect(changed).toHaveBeenCalledTimes(1);
    feed.remove("a");
    feed.remove("a");
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

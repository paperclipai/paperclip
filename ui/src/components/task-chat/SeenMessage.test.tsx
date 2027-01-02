// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageReactions } from "./MessageThreadControls";
import { messageWithoutSign, SEEN_DELAY_MS, SeenMessageProvider } from "./SeenMessage";
import type { TaskChatItem, TaskChatMessageItem } from "./task-chat-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const person = (id: string, extra: Partial<TaskChatMessageItem> = {}): TaskChatMessageItem => ({ id, kind: "message", author: "human", text: "Hi", ...extra });
const agent = (id: string, extra: Partial<TaskChatMessageItem> = {}): TaskChatMessageItem => ({ id, kind: "message", author: "agent", text: "Done.", ...extra });
const turn = (extra: object) => ({ id: "turn", kind: "turn", items: [], settled: true, summary: { toolCount: 0, added: 0, removed: 0 }, ...extra }) as TaskChatItem;
const thinking = { id: "think", kind: "thinking", text: "Let me look" } as unknown as TaskChatItem;
const protocol = (surface: string, carried?: boolean) => ({ id: surface, kind: "protocol", surface, carried }) as unknown as TaskChatItem;
const task = (createdAt: string) => ({ id: "task", kind: "task_handoff", handoff: { createdAt } }) as TaskChatItem;
const reaction = (type: "agent" | "user") => ({ reactions: [{ emoji: "👍", actors: [{ type, id: type, createdAt: "" }] }] });
const replyTo = (id: string) => ({ replyTo: { id, authorName: "You", excerpt: "Hi" } });

it.each<[string, TaskChatItem[], TaskChatItem[], string | null]>([
  ["a message the agent is only thinking about", [person("a")], [thinking], "a"],
  ["only the last message of a burst", [person("a"), person("b")], [], "b"],
  ["a message that is not saved yet", [person("a", { optimistic: "pending" })], [], null],
  ["a message with a saved reply", [person("a"), agent("r")], [], null],
  ["a message whose reply is streaming", [person("a")], [agent("r")], null],
  ["an empty reply that has just started", [person("a")], [agent("r", { text: " " })], "a"],
  ["a message whose turn asks the person something", [person("a")], [protocol("runtime_request")], null],
  ["a message sent while an earlier question waits", [person("a")], [protocol("runtime_request", true)], "a"],
  ["a message whose turn only reports activity", [person("a")], [protocol("provider_activity")], "a"],
  ["a message the agent reacted to", [person("a", reaction("agent"))], [], null],
  ["a message only the person reacted to", [person("a", reaction("user"))], [], "a"],
  ["a message after a reply to an earlier one", [person("a"), person("b"), agent("r", replyTo("a"))], [], "b"],
  ["a message whose turn was stopped", [person("a"), turn({})], [], null],
  ["a message sent into a running turn", [agent("r"), person("a")], [thinking], "a"],
  ["a message after a note from another task", [person("a"), agent("n", { chatMessage: {} as never })], [], "a"],
])("finds the message without a sign: %s", (_name, items, live, expected) => {
  expect(messageWithoutSign(items, live)?.id ?? null).toBe(expected);
});

let container: HTMLDivElement, root: ReturnType<typeof createRoot>;
const NOW = Date.parse("2020-01-01T00:00:00.000Z");
beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

const eyes = () => container.querySelectorAll('[data-testid="task-chat-seen"]').length;
function show(items: TaskChatItem[], { sent = NOW, waiting = true, started = [] as TaskChatItem[] } = {}) {
  act(() => root.render(
    <SeenMessageProvider items={items} live={[]} startedTasks={started} waiting={waiting} sentAt={() => sent}>
      {items.map((item) => <MessageReactions key={item.id} messageId={item.id} />)}
    </SeenMessageProvider>,
  ));
}
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

it("shows 👀 after the delay and takes it away when the reply arrives", () => {
  show([person("a")]);
  wait(SEEN_DELAY_MS - 1);
  expect(eyes()).toBe(0);
  wait(1);
  expect(eyes()).toBe(1);
  show([person("a"), agent("r")]);
  expect(eyes()).toBe(0);
});

it("shows no 👀 for a quick reply, a started task or a turn that ended", () => {
  show([person("a")]);
  show([person("a"), agent("r")]);
  wait(SEEN_DELAY_MS);
  expect(eyes()).toBe(0);
  show([person("b")], { started: [task("2020-01-01T00:00:01.000Z")] });
  wait(SEEN_DELAY_MS);
  expect(eyes()).toBe(0);
  show([person("b")], { started: [task("2019-12-31T23:59:59.000Z")] });
  wait(SEEN_DELAY_MS);
  expect(eyes()).toBe(1);
  show([person("b")], { waiting: false });
  expect(eyes()).toBe(0);
});

it("shows 👀 at once after a reload when the message has waited long enough", () => {
  show([person("a")], { sent: NOW - 60_000 });
  wait(0);
  expect(eyes()).toBe(1);
});

it("moves 👀 to the newest message of a burst", () => {
  show([person("a")]);
  wait(SEEN_DELAY_MS);
  show([person("a"), person("b")], { sent: NOW + SEEN_DELAY_MS });
  expect(eyes()).toBe(0);
  wait(SEEN_DELAY_MS);
  expect(eyes()).toBe(1);
});

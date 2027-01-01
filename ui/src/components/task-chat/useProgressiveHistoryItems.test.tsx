// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HISTORY_STEP_ITEMS, HISTORY_TAIL_ITEMS, useProgressiveHistoryItems } from "./useProgressiveHistoryItems";

type Options = Parameters<typeof useProgressiveHistoryItems>[1];

let container: HTMLDivElement;
let root: Root;
let frames: FrameRequestCallback[];
let result: { items: { id: string }[]; pending: boolean };

beforeEach(() => {
  frames = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { frames[id - 1] = () => {}; });
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

const messages = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => ({ id: `message-${from + index}` }));
const base: Options = { enabled: true, startComplete: false, historyKey: "chat", revealed: true };

function Probe({ items, options }: { items: { id: string }[]; options: Options }): ReactNode {
  result = useProgressiveHistoryItems(items, options);
  return null;
}
const show = (items: { id: string }[], options = base) => act(() => root.render(<Probe items={items} options={options} />));
const nextFrame = () => act(() => frames.splice(0).forEach((frame) => frame(0)));
function revealAll() {
  const sizes = [result.items.length];
  while (result.pending) {
    nextFrame();
    sizes.push(result.items.length);
    if (sizes.length > 30) throw new Error("History never became complete");
  }
  return sizes;
}

it("starts a 500-message chat with its newest messages and adds the rest in bounded steps", () => {
  show(messages(0, 500));
  expect(result.items).toHaveLength(HISTORY_TAIL_ITEMS);
  expect(result.items.at(-1)?.id).toBe("message-499");
  const sizes = revealAll();
  expect(sizes.at(-1)).toBe(500);
  sizes.slice(1).forEach((size, index) => expect(size - sizes[index]!).toBeLessThanOrEqual(121));
});

it("adds an older page in small steps without hiding what is already shown", () => {
  show(messages(450, 500));
  revealAll();
  nextFrame();
  show(messages(400, 500));
  expect(result).toMatchObject({ pending: true });
  expect(result.items).toHaveLength(50);
  const sizes = revealAll();
  sizes.slice(1).forEach((size, index) => expect(size - sizes[index]!).toBeLessThanOrEqual(HISTORY_STEP_ITEMS));
  expect(result.items[0]?.id).toBe("message-400");
});

it("shows a new message at once while older messages are still being added", () => {
  show(messages(0, 200));
  show(messages(0, 201));
  expect(result.pending).toBe(true);
  expect(result.items.at(-1)?.id).toBe("message-200");
});

it("shows everything at once for a saved reading position, then still adds older pages in steps", () => {
  const options = { ...base, startComplete: true };
  show(messages(450, 500), options);
  expect(result.pending).toBe(false);
  nextFrame();
  show(messages(400, 500), options);
  expect(result.items).toHaveLength(50);
});

it("shows everything when a link points at one message", () => {
  show(messages(0, 200), { ...base, enabled: false });
  expect(result.pending).toBe(false);
  expect(result.items).toHaveLength(200);
});

it("starts again with the newest messages when another chat opens", () => {
  show(messages(0, 100));
  revealAll();
  show(messages(1000, 1100), { ...base, historyKey: "other" });
  expect(result.items).toHaveLength(HISTORY_TAIL_ITEMS);
});

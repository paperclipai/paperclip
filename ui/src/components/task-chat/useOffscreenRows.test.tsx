// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useOffscreenRows } from "./useOffscreenRows";

let container: HTMLDivElement;
let root: Root;
let observations: Element[];
let observationLimit: number;
let disconnect: ReturnType<typeof vi.fn>;
let report: (row: Element, isIntersecting: boolean, height: number) => void;

beforeEach(() => {
  observations = [];
  observationLimit = Infinity;
  disconnect = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: unknown[]) => void) {
      report = (target, isIntersecting, height) => callback([{ target, isIntersecting, boundingClientRect: { height } }]);
    }
    observe(row: Element) {
      observations.push(row);
      if (observations.length > observationLimit) throw new Error(`More than ${observationLimit} row observations`);
    }
    disconnect = disconnect;
  });
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function Rows({ ids }: { ids: string[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useOffscreenRows(ref, ids);
  return <div className="task-chat-scroll-viewport"><div ref={ref}>
    {ids.map((id) => <div key={id} data-thread-anchor={id}><p data-thread-anchor="nested" /></div>)}
  </div></div>;
}

const show = (ids: string[]) => act(() => root.render(<Rows ids={ids} />));
const row = (id: string) => container.querySelector(`[data-thread-anchor="${id}"]`)!;

it("marks measured rows far from the viewport and clears the mark when they come near", () => {
  const marked = () => row("older").hasAttribute("data-offscreen-row");
  show(["a"]);
  show(["older", "a"]);
  expect(observations).toEqual([row("a"), row("older")]);

  report(row("older"), false, 0);
  expect(marked()).toBe(false);
  report(row("older"), false, 80);
  expect(marked()).toBe(true);
  report(row("older"), true, 80);
  expect(marked()).toBe(false);

  show([]);
  expect(disconnect).not.toHaveBeenCalled();
  act(() => root.render(null));
  expect(disconnect).toHaveBeenCalledOnce();
});

it("observes each row of a long history once while pages load", () => {
  const ids = Array.from({ length: 500 }, (_, index) => `row-${index}`);
  observationLimit = ids.length;
  for (let start = 450; start >= 0; start -= 50) show(ids.slice(start));
  show([...ids]);
  expect(observations).toHaveLength(ids.length);
});

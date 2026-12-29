// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useOffscreenRows } from "./useOffscreenRows";

it("marks measured rows far from the viewport and clears the mark when they come near", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const observed = new Set<Element>();
  const disconnect = vi.fn();
  let report!: (row: Element, isIntersecting: boolean, height: number) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: unknown[]) => void) {
      report = (target, isIntersecting, height) => callback([{ target, isIntersecting, boundingClientRect: { height } }]);
    }
    observe(row: Element) { observed.add(row); }
    disconnect = disconnect;
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  function Rows({ ids }: { ids: string[] }) {
    const ref = useRef<HTMLDivElement>(null);
    useOffscreenRows(ref, ids);
    return <div className="task-chat-scroll-viewport"><div ref={ref}>
      {ids.map((id) => <div key={id} data-thread-anchor={id}><p data-thread-anchor="nested" /></div>)}
    </div></div>;
  }
  const row = (id: string) => container.querySelector(`[data-thread-anchor="${id}"]`)!;
  const marked = (id: string) => row(id).hasAttribute("data-offscreen-row");

  act(() => root.render(<Rows ids={["a"]} />));
  act(() => root.render(<Rows ids={["older", "a"]} />));
  expect([...observed]).toEqual([row("a"), row("older")]);

  report(row("older"), false, 0);
  expect(marked("older")).toBe(false);
  report(row("older"), false, 80);
  expect(marked("older")).toBe(true);
  report(row("older"), true, 80);
  expect(marked("older")).toBe(false);

  act(() => root.unmount());
  expect(disconnect).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
});

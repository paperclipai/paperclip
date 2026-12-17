// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RoutineTableRow } from "./RoutineList";
import { routineEditPath, routinePath } from "./routine-page/routine-routes";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: null }),
}));

// Radix DropdownMenu relies on Pointer Capture APIs that jsdom omits.
const OriginalPointerEvent = globalThis.PointerEvent;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (!globalThis.PointerEvent) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.PointerEvent = MouseEvent as any;
  }
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  if (!globalThis.ResizeObserver) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
  }
});
afterAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  globalThis.PointerEvent = OriginalPointerEvent as any;
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const routine = { id: "routine-1", title: "Nightly digest", status: "active", projectId: null, assigneeAgentId: null };

function renderRow(props: { configureHref?: string }) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <MemoryRouter initialEntries={["/routines"]}>
        <RoutineTableRow
          routine={routine}
          columns={[]}
          userById={new Map()}
          projectById={new Map()}
          agentById={new Map()}
          runningRoutineId={null}
          statusMutationRoutineId={null}
          href={routinePath(routine.id)}
          onRunNow={() => {}}
          onToggleEnabled={() => {}}
          {...props}
        />
      </MemoryRouter>,
    );
  });
  return container;
}

function openMenu(container: HTMLElement) {
  const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="More actions for ${routine.title}"]`);
  expect(trigger).toBeTruthy();
  act(() => {
    trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    trigger!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
  });
  const item = [...document.querySelectorAll<HTMLAnchorElement>('a[role="menuitem"]')].find((el) => el.textContent === "Edit");
  expect(item).toBeTruthy();
  return item!;
}

describe("routine row menu", () => {
  it("sends Edit to the routine's edit dialog while the title still opens the page", () => {
    const container = renderRow({ configureHref: routineEditPath(routine.id) });
    expect(container.querySelector("[data-routine-link]")?.getAttribute("href")).toBe("/routines/routine-1");
    expect(openMenu(container).getAttribute("href")).toBe("/routines/routine-1?edit=1");
  });

  it("falls back to the row link when no edit address is given", () => {
    const container = renderRow({});
    expect(openMenu(container).getAttribute("href")).toBe("/routines/routine-1");
  });
});

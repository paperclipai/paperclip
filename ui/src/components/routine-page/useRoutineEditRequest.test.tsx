// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useRoutineEditRequest } from "./useRoutineEditRequest";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

let currentSearch = "";
let currentPending = false;
function Probe(props: { ready: boolean; canEdit: boolean; open: () => void }) {
  currentPending = useRoutineEditRequest(props).pending;
  currentSearch = useLocation().search;
  return null;
}

function render(entry: string, props: { ready: boolean; canEdit: boolean; open: () => void }) {
  root ??= createRoot(document.createElement("div"));
  act(() => {
    root!.render(
      <MemoryRouter initialEntries={[entry]}>
        <Probe {...props} />
      </MemoryRouter>,
    );
  });
}

describe("useRoutineEditRequest", () => {
  it("opens the editor once ready and clears the flag from the address", () => {
    const open = vi.fn();
    render("/routines/r?edit=1", { ready: false, canEdit: true, open });
    expect(open).not.toHaveBeenCalled();
    expect(currentSearch).toBe("?edit=1");

    render("/routines/r?edit=1", { ready: true, canEdit: true, open });
    expect(open).toHaveBeenCalledTimes(1);
    expect(currentSearch).toBe("");
  });

  it("does nothing without the flag", () => {
    const open = vi.fn();
    render("/routines/r", { ready: true, canEdit: true, open });
    expect(open).not.toHaveBeenCalled();
  });

  it("clears the flag without opening when the routine cannot be edited", () => {
    const open = vi.fn();
    render("/routines/r?edit=1", { ready: true, canEdit: false, open });
    expect(open).not.toHaveBeenCalled();
    expect(currentSearch).toBe("");
  });

  it("reports a pending request until it is ready, so the page can show a load failure", () => {
    const open = vi.fn();
    render("/routines/r?edit=1", { ready: false, canEdit: true, open });
    expect(currentPending).toBe(true);

    render("/routines/r?edit=1", { ready: true, canEdit: true, open });
    expect(currentPending).toBe(false);
  });

  it("is not pending without the flag", () => {
    render("/routines/r", { ready: false, canEdit: true, open: vi.fn() });
    expect(currentPending).toBe(false);
  });
});

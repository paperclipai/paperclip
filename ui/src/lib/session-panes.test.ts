import { describe, expect, it } from "vitest";
import {
  closePane,
  focusedSessionPane,
  initialSessionPanes,
  MAX_SESSION_PANES,
  openFreshPane,
  settlePane,
  showInFocusedPane,
} from "./session-panes";

describe("session panes", () => {
  it("opens fresh panes beside the focused one, up to the limit", () => {
    let state = initialSessionPanes("PAP-1");
    state = openFreshPane(state);
    expect(state.panes.map((pane) => pane.ref)).toEqual(["PAP-1", null]);
    expect(focusedSessionPane(state).fresh).toBe(true);
    for (let i = 0; i < 5; i += 1) state = openFreshPane(state);
    expect(state.panes).toHaveLength(MAX_SESSION_PANES);
  });

  it("turns an empty pane into the blank pane instead of adding one", () => {
    const state = openFreshPane(initialSessionPanes());
    expect(state.panes).toHaveLength(1);
    expect(state.panes[0]).toMatchObject({ ref: null, fresh: true });
  });

  it("closes the focused pane and focuses its left neighbour", () => {
    let state = openFreshPane(openFreshPane(initialSessionPanes("PAP-1")));
    const [first, second] = state.panes;
    state = closePane(state);
    expect(state.panes).toHaveLength(2);
    expect(state.focusedId).toBe(second!.id);
    state = closePane(state);
    expect(state.focusedId).toBe(first!.id);
    state = closePane(state);
    expect(state.panes).toEqual([{ ...first!, ref: null, fresh: false }]);
  });

  it("mirrors the route into the focused pane but keeps a fresh pane fresh", () => {
    let state = openFreshPane(initialSessionPanes("PAP-1"));
    expect(showInFocusedPane(state, null)).toBe(state);
    state = showInFocusedPane(state, "PAP-2");
    expect(focusedSessionPane(state)).toMatchObject({ ref: "PAP-2", fresh: false });
    state = settlePane(openFreshPane(state), state.focusedId, "PAP-3");
    expect(state.panes.map((pane) => pane.ref)).toEqual(["PAP-1", "PAP-3", null]);
  });
});

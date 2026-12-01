import { useSyncExternalStore } from "react";

/**
 * Tiled session panes, Craft-style: up to four sessions side by side.
 *
 * A pane holds a session ref (task identifier) or nothing. A pane opened with
 * ⌘T starts `fresh`: it shows the "What should we work on?" composer until
 * its first message makes it a real session. The focused pane always mirrors
 * the route, so the list highlight, links and reloads keep working.
 */
export const MAX_SESSION_PANES = 4;

export interface SessionPane {
  id: string;
  ref: string | null;
  fresh: boolean;
}

export interface SessionPanesState {
  panes: SessionPane[];
  focusedId: string;
}

let counter = 0;
const nextId = () => `pane-${++counter}`;

export function initialSessionPanes(ref: string | null = null): SessionPanesState {
  const pane = { id: nextId(), ref, fresh: false };
  return { panes: [pane], focusedId: pane.id };
}

export function focusedSessionPane(state: SessionPanesState): SessionPane {
  return state.panes.find((pane) => pane.id === state.focusedId) ?? state.panes[0]!;
}

/** Opens a fresh pane right of the focused one; at the limit it reuses the focused pane. */
export function openFreshPane(state: SessionPanesState): SessionPanesState {
  const focused = focusedSessionPane(state);
  // An empty pane becomes the blank one instead of sitting beside it.
  if (focused.ref === null && !focused.fresh) {
    return { ...state, panes: state.panes.map((pane) => pane.id === focused.id ? { ...pane, fresh: true } : pane) };
  }
  if (state.panes.length >= MAX_SESSION_PANES) {
    return { ...state, panes: state.panes.map((pane) => pane.id === state.focusedId ? { ...pane, ref: null, fresh: true } : pane) };
  }
  const pane = { id: nextId(), ref: null, fresh: true };
  const index = state.panes.findIndex((item) => item.id === state.focusedId);
  const panes = [...state.panes];
  panes.splice(index + 1, 0, pane);
  return { panes, focusedId: pane.id };
}

/** Closes a pane and focuses its left neighbour; the last pane empties instead. */
export function closePane(state: SessionPanesState, id = state.focusedId): SessionPanesState {
  const index = state.panes.findIndex((pane) => pane.id === id);
  if (index < 0) return state;
  if (state.panes.length === 1) return { ...state, panes: [{ ...state.panes[0]!, ref: null, fresh: false }] };
  const panes = state.panes.filter((pane) => pane.id !== id);
  const focusedId = state.focusedId === id ? panes[Math.max(0, index - 1)]!.id : state.focusedId;
  return { panes, focusedId };
}

export function focusPane(state: SessionPanesState, id: string): SessionPanesState {
  return state.panes.some((pane) => pane.id === id) ? { ...state, focusedId: id } : state;
}

/** Shows a session in the focused pane (a row click, a link, a reload). */
export function showInFocusedPane(state: SessionPanesState, ref: string | null): SessionPanesState {
  const focused = focusedSessionPane(state);
  if (focused.ref === ref && (ref !== null || focused.fresh)) return state;
  // Leaving a session for /sessions keeps a fresh pane fresh.
  if (ref === null && focused.fresh) return state;
  return { ...state, panes: state.panes.map((pane) => pane.id === focused.id ? { ...pane, ref, fresh: false } : pane) };
}

/** A fresh pane became a real session. */
export function settlePane(state: SessionPanesState, id: string, ref: string): SessionPanesState {
  return { ...state, panes: state.panes.map((pane) => pane.id === id ? { ...pane, ref, fresh: false } : pane) };
}

let current = initialSessionPanes();
const listeners = new Set<() => void>();

export const sessionPanesStore = {
  get: () => current,
  update(next: (state: SessionPanesState) => SessionPanesState) {
    const value = next(current);
    if (value === current) return;
    current = value;
    for (const listener of listeners) listener();
  },
  reset(ref: string | null = null) {
    current = initialSessionPanes(ref);
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export function useSessionPanes(): SessionPanesState {
  return useSyncExternalStore(sessionPanesStore.subscribe, sessionPanesStore.get, sessionPanesStore.get);
}

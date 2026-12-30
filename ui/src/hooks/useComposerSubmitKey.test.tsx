// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { useComposerSubmit, useComposerSubmitKey } from "./useComposerSubmitKey";

const mocks = vi.hoisted(() => ({ getPreference: vi.fn() }));
vi.mock("@/api/workspacePreferences", () => ({ workspacePreferencesApi: { get: mocks.getPreference } }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function createMatchMediaStub(initial: Record<string, boolean>) {
  const state = { ...initial };
  const listeners = new Map<string, Set<(event: MediaQueryListEvent) => void>>();
  const matchMedia = vi.fn((query: string) => {
    const queryListeners = listeners.get(query) ?? new Set();
    listeners.set(query, queryListeners);
    return {
      get media() {
        return query;
      },
      get matches() {
        return Boolean(state[query]);
      },
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        queryListeners.add(listener);
      },
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        queryListeners.delete(listener);
      },
    } as unknown as MediaQueryList;
  });

  function setMatches(query: string, matches: boolean) {
    state[query] = matches;
    const queryListeners = listeners.get(query);
    if (!queryListeners) return;
    for (const listener of queryListeners) {
      listener({ matches, media: query } as MediaQueryListEvent);
    }
  }

  return { matchMedia, setMatches };
}

function SendBox({ onSend }: { onSend: () => void }) {
  const { onKeyDown, shortcutLabel } = useComposerSubmit(onSend);
  return <textarea title={shortcutLabel} onKeyDown={onKeyDown} />;
}

function Probe({ mobile }: { mobile?: boolean }) {
  const submitKey = useComposerSubmitKey({ mobile });
  return <div data-testid="submit-key">{submitKey}</div>;
}

describe("useComposerSubmitKey", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container.remove();
    vi.unstubAllGlobals();
  });

  function renderWithClient(ui: React.ReactElement, legacy = false, personal: boolean | null | "unread" = null) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableLegacyComposerSubmit: legacy });
    client.setQueryData(queryKeys.auth.session, { user: { id: "u1" } });
    if (personal !== "unread") {
      client.setQueryData(queryKeys.workspacePreferences.mine("u1"), {
        userId: "u1", coordinatorWorkspaceEnabled: true, timeZone: null, submitWithModEnter: personal, updatedAt: null,
      });
    }
    root = createRoot(container);
    act(() => {
      root!.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
    });
    return client;
  }

  function currentKey() {
    return container.querySelector('[data-testid="submit-key"]')?.textContent;
  }

  it("uses enter on desktop by default and mod-enter when legacy preference is enabled", () => {
    const { matchMedia } = createMatchMediaStub({});
    vi.stubGlobal("matchMedia", matchMedia);

    renderWithClient(<Probe />, false);
    expect(currentKey()).toBe("enter");

    act(() => root!.unmount());
    root = null;

    renderWithClient(<Probe />, true);
    expect(currentKey()).toBe("mod-enter");
  });

  it("uses mod-enter when mobile option is true even without legacy preference", () => {
    const { matchMedia } = createMatchMediaStub({});
    vi.stubGlobal("matchMedia", matchMedia);

    renderWithClient(<Probe mobile />, false);
    expect(currentKey()).toBe("mod-enter");
  });

  it("uses mod-enter on narrow viewports and updates when resizing to desktop", () => {
    const { matchMedia, setMatches } = createMatchMediaStub({ "(max-width: 767px)": true });
    vi.stubGlobal("matchMedia", matchMedia);

    renderWithClient(<Probe />, false);
    expect(currentKey()).toBe("mod-enter");

    act(() => {
      setMatches("(max-width: 767px)", false);
    });
    expect(currentKey()).toBe("enter");
  });

  it("uses mod-enter on coarse-pointer touch devices even on wider screens", () => {
    const { matchMedia } = createMatchMediaStub({
      "(max-width: 767px)": false,
      "(pointer: coarse)": true,
    });
    vi.stubGlobal("matchMedia", matchMedia);

    renderWithClient(<Probe />, false);
    expect(currentKey()).toBe("mod-enter");
  });

  it.each([
    { personal: true, instance: false, expected: "mod-enter" },
    { personal: false, instance: true, expected: "enter" },
    { personal: null, instance: true, expected: "mod-enter" },
    { personal: null, instance: false, expected: "enter" },
  ])("prefers the personal choice $personal over the instance default $instance", ({ personal, instance, expected }) => {
    vi.stubGlobal("matchMedia", createMatchMediaStub({}).matchMedia);
    renderWithClient(<Probe />, instance, personal);
    expect(currentKey()).toBe(expected);
  });

  it("does not send on plain Enter while the personal choice is unread or failed", async () => {
    vi.stubGlobal("matchMedia", createMatchMediaStub({}).matchMedia);
    mocks.getPreference.mockRejectedValue(new Error("unavailable"));
    renderWithClient(<Probe />, false, "unread");
    expect(currentKey()).toBe("mod-enter");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(mocks.getPreference).toHaveBeenCalled();
    expect(currentKey()).toBe("mod-enter");
  });

  function press(init: KeyboardEventInit) {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
    act(() => { container.querySelector("textarea")!.dispatchEvent(event); });
    return event.defaultPrevented;
  }

  it("gives a plain textarea the send behavior for the active key", () => {
    vi.stubGlobal("matchMedia", createMatchMediaStub({}).matchMedia);
    const onSend = vi.fn();
    renderWithClient(<SendBox onSend={onSend} />, false, false);
    expect(container.querySelector("textarea")!.title).toBe("Enter");
    expect([press({}), press({ shiftKey: true }), press({ isComposing: true }), press({ ctrlKey: true })])
      .toEqual([true, false, false, true]);
    expect(onSend).toHaveBeenCalledTimes(2);

    act(() => root!.unmount());
    onSend.mockClear();
    renderWithClient(<SendBox onSend={onSend} />, false, true);
    expect(container.querySelector("textarea")!.title).toBe("⌘/Ctrl+Enter");
    expect([press({}), press({ metaKey: true }), press({ ctrlKey: true })]).toEqual([false, true, true]);
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it("adds a line on mobile Return even when the person chose Enter", () => {
    vi.stubGlobal("matchMedia", createMatchMediaStub({ "(pointer: coarse)": true }).matchMedia);
    const onSend = vi.fn();
    renderWithClient(<SendBox onSend={onSend} />, false, false);
    expect(press({})).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
  });
});

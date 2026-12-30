// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { useComposerSubmitKey } from "./useComposerSubmitKey";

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

  function renderWithClient(ui: React.ReactElement, legacy = false) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableLegacyComposerSubmit: legacy });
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
});

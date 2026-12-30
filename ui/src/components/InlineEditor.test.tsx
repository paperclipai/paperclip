// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { DETACHED_DRAFT_OWNER } from "@/hooks/useDraftOwner";
import { InlineEditor } from "./InlineEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STORAGE_KEY = `paperclip:inline-draft:v2:${DETACHED_DRAFT_OWNER}:title`;

describe("InlineEditor restoring a draft after a reload", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: ConnectivityStore;
  let serverTitle: string;
  let onSave: ReturnType<typeof vi.fn<(value: string) => Promise<void>>>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    store = createConnectivityStore({ probe: async () => ({ reachable: true, retryAfterMs: null }), browserOnline: true });
    onSave = vi.fn(async (value: string) => { serverTitle = value; });
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, draft: "My title", base: "Old title" }));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
    vi.useRealTimers();
  });

  function PageWithCachedTitle({ cachedTitle, readServerTitle }: { cachedTitle: string; readServerTitle: () => Promise<string> }) {
    const [title, setTitle] = useState(cachedTitle);
    const readAndCacheTitle = async () => {
      const current = await readServerTitle();
      setTitle(current);
      return current;
    };
    return <InlineEditor value={title} onSave={onSave} draftKey="title" readCurrentValue={readAndCacheTitle} />;
  }

  const render = (cachedTitle: string, readServerTitle = async () => serverTitle) => act(async () => {
    root.render(
      <ConnectivityProvider store={store}>
        <PageWithCachedTitle cachedTitle={cachedTitle} readServerTitle={readServerTitle} />
      </ConnectivityProvider>,
    );
  });
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  const textarea = () => container.querySelector("textarea");
  const type = (text: string) => act(async () => {
    const input = textarea()!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("does not save again when the server already accepted the draft", async () => {
    serverTitle = "My title";
    await render("Old title");
    await settle();
    expect(onSave).not.toHaveBeenCalled();
    expect(textarea()).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(container.textContent).toBe("My title");
  });

  it("saves a draft the server never received, then closes", async () => {
    serverTitle = "Old title";
    await render("Old title");
    await settle();
    expect(onSave.mock.calls).toEqual([["My title"]]);
    expect(serverTitle).toBe("My title");
    expect(textarea()).toBeNull();
  });

  it("keeps the draft and does not overwrite a title someone else changed", async () => {
    serverTitle = "Their title";
    await render("Old title");
    await settle();
    expect(onSave).not.toHaveBeenCalled();
    expect(serverTitle).toBe("Their title");
    expect(textarea()?.value).toBe("My title");
    expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();
    await act(async () => {
      textarea()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.textContent).toBe("Their title");
  });

  it("reports the conflict when the page already shows the changed title", async () => {
    serverTitle = "Their title";
    await render("Their title");
    await settle();
    expect(onSave).not.toHaveBeenCalled();
    expect(textarea()?.value).toBe("My title");
    expect(textarea()?.getAttribute("aria-invalid")).toBe("true");
    expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();
    await type("My title after review");
    await act(async () => {
      textarea()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await settle();
    expect(serverTitle).toBe("My title after review");
    expect(textarea()).toBeNull();
  });

  it("reports the conflict from the shown title when there is no fresh read", async () => {
    await act(async () => {
      root.render(
        <ConnectivityProvider store={store}>
          <InlineEditor value="Their title" onSave={onSave} draftKey="title" />
        </ConnectivityProvider>,
      );
    });
    await settle();
    expect(onSave).not.toHaveBeenCalled();
    expect(textarea()?.value).toBe("My title");
    expect(textarea()?.getAttribute("aria-invalid")).toBe("true");
  });

  it("keeps an offline draft open until it can be saved", async () => {
    serverTitle = "Old title";
    let offline = true;
    await render("Old title", async () => {
      if (offline) throw new TypeError("Failed to fetch");
      return serverTitle;
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(textarea()?.value).toBe("My title");
    expect(onSave).not.toHaveBeenCalled();
    offline = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(serverTitle).toBe("My title");
    expect(textarea()).toBeNull();
  });

  it("stays open when the person types before the check finishes", async () => {
    serverTitle = "My title";
    let answer!: (value: string) => void;
    await render("Old title", () => new Promise((resolve) => { answer = resolve; }));
    await type("My title, longer");
    await act(async () => { answer(serverTitle); });
    await settle();
    expect(onSave).not.toHaveBeenCalled();
    expect(textarea()?.value).toBe("My title, longer");
    expect(localStorage.getItem(STORAGE_KEY)).toContain("My title, longer");
  });
});

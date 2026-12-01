// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalInboxSourceStatus } from "@paperclipai/shared";
import { ConnectedSourcesPanel, missingSetup, setupCommand } from "./ConnectedSources";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (over: Partial<ExternalInboxSourceStatus>): ExternalInboxSourceStatus => ({
  source: "gmail",
  account: "seb@example.com",
  enabled: true,
  lastSyncedAt: null,
  lastError: null,
  openCount: 0,
  ...over,
});

function type(input: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("missingSetup", () => {
  it("spots a missing Linear key", () => {
    expect(missingSetup("linear", "No Linear API key for a@b.c. Paste one in Settings.")).toMatch(/No Linear API key/);
    expect(missingSetup("linear", "Linear request failed: 500")).toBeNull();
  });
  it("spots a missing gog sign-in", () => {
    expect(missingSetup("gmail", "gog gmail search failed: no refresh token for account")).toMatch(/signed in/);
    expect(missingSetup("calendar", "gog returned no JSON")).toBeNull();
  });
  it("builds the fix command", () => {
    expect(setupCommand("a@b.c")).toBe("gog auth add a@b.c");
    expect(setupCommand("")).toBe("gog auth add <account>");
  });
});

describe("ConnectedSourcesPanel", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("toggles a connected account off and connects a new one", () => {
    const onSetSource = vi.fn();
    act(() => {
      root.render(
        <ConnectedSourcesPanel
          sources={[row({ lastSyncedAt: new Date().toISOString(), openCount: 3 })]}
          onSetSource={onSetSource}
          onSync={() => {}}
        />,
      );
    });
    expect(container.textContent).toContain("3 open");

    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Gmail seb@example.com"]')!;
    act(() => toggle.click());
    expect(onSetSource).toHaveBeenCalledWith({ source: "gmail", account: "seb@example.com", enabled: false });

    const input = container.querySelector<HTMLInputElement>('[aria-label="Linear account"]')!;
    type(input, "seb@example.com");
    expect(container.textContent).not.toContain("security add-generic-password");
    expect(container.textContent).toContain("Linear → Settings → Security & access");
    act(() => input.form!.requestSubmit());
    expect(onSetSource).toHaveBeenLastCalledWith({ source: "linear", account: "seb@example.com", enabled: true });

    const key = container.querySelector<HTMLInputElement>('[aria-label="Linear API key"]')!;
    expect(key.type).toBe("password");
    type(key, "lin_api_test");
    act(() => input.form!.requestSubmit());
    expect(onSetSource).toHaveBeenLastCalledWith({ source: "linear", account: "seb@example.com", enabled: true, apiKey: "lin_api_test" });
    expect(key.value).toBe("");
  });

  it("asks for a pasted key, not Terminal, when the Linear key is missing", () => {
    const onSetSource = vi.fn();
    act(() => {
      root.render(
        <ConnectedSourcesPanel
          sources={[row({ source: "linear", lastError: "No Linear API key for seb@example.com. Paste one in Settings." })]}
          onSetSource={onSetSource}
          onSync={() => {}}
        />,
      );
    });
    expect(container.textContent).toContain("No Linear API key saved");
    expect(container.textContent).not.toContain("Terminal");
    const key = container.querySelector<HTMLInputElement>('[aria-label="Linear API key for seb@example.com"]')!;
    type(key, "lin_api_test");
    act(() => key.form!.requestSubmit());
    expect(onSetSource).toHaveBeenCalledWith({ source: "linear", account: "seb@example.com", enabled: true, apiKey: "lin_api_test" });
  });
});

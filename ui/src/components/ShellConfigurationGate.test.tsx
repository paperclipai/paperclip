// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import {
  resolveShellSelectionLoaded,
  ShellConfigurationGate,
} from "./ShellConfigurationGate";

describe("resolveShellSelectionLoaded", () => {
  it("settles immediately when coordinator workspace is loaded and enabled, even while experimental settings are pending", () => {
    expect(
      resolveShellSelectionLoaded({
        classicStreamlinedUiLoaded: false,
        coordinatorWorkspaceLoaded: true,
        coordinatorWorkspaceEnabled: true,
      }),
    ).toBe(true);
  });

  it("stays unloaded when coordinator workspace is disabled and experimental settings are still pending", () => {
    expect(
      resolveShellSelectionLoaded({
        classicStreamlinedUiLoaded: false,
        coordinatorWorkspaceLoaded: true,
        coordinatorWorkspaceEnabled: false,
      }),
    ).toBe(false);
  });

  it("settles when both classic streamlined UI and coordinator workspace have loaded", () => {
    expect(
      resolveShellSelectionLoaded({
        classicStreamlinedUiLoaded: true,
        coordinatorWorkspaceLoaded: true,
        coordinatorWorkspaceEnabled: false,
      }),
    ).toBe(true);
  });

  it("stays unloaded while coordinator workspace is still pending", () => {
    expect(
      resolveShellSelectionLoaded({
        classicStreamlinedUiLoaded: true,
        coordinatorWorkspaceLoaded: false,
        coordinatorWorkspaceEnabled: true,
      }),
    ).toBe(false);
  });
});

describe("ShellConfigurationGate", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      flushSync(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  it("reveals the /chats/:agentRef outlet immediately without a loading spinner once coordinator workspace settles", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const loaded = resolveShellSelectionLoaded({
      classicStreamlinedUiLoaded: false,
      coordinatorWorkspaceLoaded: true,
      coordinatorWorkspaceEnabled: true,
    });

    flushSync(() => {
      root!.render(
        <MemoryRouter initialEntries={["/ACME/chats/helper"]}>
          <Routes>
            <Route element={<ShellConfigurationGate loaded={loaded} />}>
              <Route path=":companyPrefix/chats/:agentRef" element={<main id="main-content">Chat ready</main>} />
            </Route>
          </Routes>
        </MemoryRouter>,
      );
    });

    expect(container.querySelector('[data-testid="shell-configuration-loading"]')).toBeNull();
    expect(container.querySelector("#main-content")?.textContent).toBe("Chat ready");
    expect(container.querySelector('[data-testid="shell-prepared-outlet"]')?.hasAttribute("hidden")).toBe(false);
  });
});

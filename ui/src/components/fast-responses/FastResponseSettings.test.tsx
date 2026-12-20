// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastResponseSettings, UpdateFastResponse } from "@paperclipai/shared";
import { FastResponseSettingsView } from "./FastResponseSettings";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("FastResponseSettingsView plugin default controls", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.clearAllMocks();
  });

  afterEach(() => {
    container.remove();
  });

  function renderView(
    settings: FastResponseSettings,
    handlers: {
      onSave?: ReturnType<typeof vi.fn<(value: UpdateFastResponse) => void>>;
      onTest?: ReturnType<typeof vi.fn<() => void>>;
    } = {},
  ) {
    const onSave = handlers.onSave ?? vi.fn<(value: UpdateFastResponse) => void>();
    const onTest = handlers.onTest ?? vi.fn<() => void>();
    const root = createRoot(container);
    act(() => {
      root.render(
        <FastResponseSettingsView
          settings={settings}
          choices={[]}
          onSave={onSave}
          onTest={onTest}
        />,
      );
    });
    return {
      onSave,
      onTest,
      unmount: () => {
        act(() => {
          root.unmount();
        });
      },
    };
  }

  function findButton(label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.trim() === label,
    );
  }

  function findEnableSwitch(): HTMLButtonElement | undefined {
    return (
      container.querySelector<HTMLButtonElement>('button[role="switch"]') ??
      undefined
    );
  }

  it("enables Test response and exposes the enable/disable switch for plugin-backed default settings", () => {
    const { onSave, onTest, unmount } = renderView({
      companyId: "company-1",
      enabled: true,
      connectionId: null,
      grantId: null,
      provider: null,
      model: null,
      allowSponsored: true,
      usingPluginDefault: true,
    });
    try {
      expect(container.textContent).toContain("Using an installed AI provider plugin by default.");
      const testButton = findButton("Test response");
      expect(testButton).toBeDefined();
      expect(testButton!.disabled).toBe(false);
      act(() => {
        testButton!.click();
      });
      expect(onTest).toHaveBeenCalledTimes(1);

      const toggle = findEnableSwitch();
      expect(toggle).toBeDefined();
      expect(toggle!.getAttribute("aria-checked")).toBe("true");
      act(() => {
        toggle!.click();
      });

      const saveButton = findButton("Save fast response");
      expect(saveButton).toBeDefined();
      expect(saveButton!.disabled).toBe(false);
      act(() => {
        saveButton!.click();
      });
      expect(onSave).toHaveBeenCalledWith({
        enabled: false,
        connectionId: null,
        grantId: null,
        model: null,
        allowSponsored: true,
      });
    } finally {
      unmount();
    }
  });

  it("keeps the switch visible when plugin-backed fast responses are explicitly disabled so users can re-enable without a BYOK connection", () => {
    const { onSave, unmount } = renderView({
      companyId: "company-1",
      enabled: false,
      connectionId: null,
      grantId: null,
      provider: null,
      model: null,
      allowSponsored: true,
      usingPluginDefault: true,
    });
    try {
      const testButton = findButton("Test response");
      expect(testButton).toBeDefined();
      expect(testButton!.disabled).toBe(true);

      const toggle = findEnableSwitch();
      expect(toggle).toBeDefined();
      expect(toggle!.getAttribute("aria-checked")).toBe("false");
      act(() => {
        toggle!.click();
      });

      const saveButton = findButton("Save fast response");
      expect(saveButton).toBeDefined();
      expect(saveButton!.disabled).toBe(false);
      act(() => {
        saveButton!.click();
      });
      expect(onSave).toHaveBeenCalledWith({
        enabled: true,
        connectionId: null,
        grantId: null,
        model: null,
        allowSponsored: true,
      });
    } finally {
      unmount();
    }
  });
});

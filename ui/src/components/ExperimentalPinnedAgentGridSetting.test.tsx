// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExperimentalPinnedAgentGridSetting } from "./ExperimentalPinnedAgentGridSetting";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import {
  readExperimentalPinnedAgentGrid,
  saveExperimentalPinnedAgentGrid,
  useExperimentalPinnedAgentGrid,
} from "@/lib/experimental-pinned-agent-grid";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function StateProbe() {
  const enabled = useExperimentalPinnedAgentGrid();
  return <output data-testid="pinned-agent-grid-state">{enabled ? "on" : "off"}</output>;
}

describe("ExperimentalPinnedAgentGridSetting", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalPinnedAgentGrid);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalPinnedAgentGrid);
    vi.restoreAllMocks();
  });

  it("defaults to off, persists toggles, and updates subscribers immediately", () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <>
          <ExperimentalPinnedAgentGridSetting />
          <StateProbe />
        </>,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('#experimental-pinned-agent-grid button[role="switch"]');
    const probe = container.querySelector<HTMLOutputElement>('[data-testid="pinned-agent-grid-state"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(probe?.textContent).toBe("off");
    expect(readExperimentalPinnedAgentGrid()).toBe(false);

    act(() => {
      toggle!.click();
    });

    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(probe?.textContent).toBe("on");
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.experimentalPinnedAgentGrid)).toBe("true");

    act(() => {
      saveExperimentalPinnedAgentGrid(false);
    });

    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(probe?.textContent).toBe("off");
  });

  it("surfaces a clear error when browser storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    root = createRoot(container);
    act(() => {
      root!.render(<ExperimentalPinnedAgentGridSetting />);
    });

    const toggle = container.querySelector<HTMLButtonElement>('#experimental-pinned-agent-grid button[role="switch"]');
    act(() => {
      toggle!.click();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t save Pinned agent grid setting");
  });
});

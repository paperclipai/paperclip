// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExperimentalDecChatLayoutSetting } from "./ExperimentalDecChatLayoutSetting";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import {
  readExperimentalDecChatLayout,
  saveExperimentalDecChatLayout,
  useExperimentalDecChatLayout,
} from "@/lib/experimental-dec-chat-layout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function StateProbe() {
  const enabled = useExperimentalDecChatLayout();
  return <output data-testid="dec-chat-state">{enabled ? "on" : "off"}</output>;
}

describe("ExperimentalDecChatLayoutSetting", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalDecChatLayout);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalDecChatLayout);
    vi.restoreAllMocks();
  });

  it("defaults to off, persists toggles, and updates subscribers immediately", () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <>
          <ExperimentalDecChatLayoutSetting />
          <StateProbe />
        </>,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('#experimental-dec-chat-layout button[role="switch"]');
    const probe = container.querySelector<HTMLOutputElement>('[data-testid="dec-chat-state"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(probe?.textContent).toBe("off");
    expect(readExperimentalDecChatLayout()).toBe(false);

    act(() => {
      toggle!.click();
    });

    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(probe?.textContent).toBe("on");
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.experimentalDecChatLayout)).toBe("true");

    act(() => {
      saveExperimentalDecChatLayout(false);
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
      root!.render(<ExperimentalDecChatLayoutSetting />);
    });

    const toggle = container.querySelector<HTMLButtonElement>('#experimental-dec-chat-layout button[role="switch"]');
    act(() => {
      toggle!.click();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t save Experimental Dec chat layout");
  });
});

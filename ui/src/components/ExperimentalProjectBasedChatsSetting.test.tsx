// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExperimentalProjectBasedChatsSetting } from "./ExperimentalProjectBasedChatsSetting";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import {
  readExperimentalProjectBasedChats,
  saveExperimentalProjectBasedChats,
  useExperimentalProjectBasedChats,
} from "@/lib/experimental-project-based-chats";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function StateProbe() {
  const enabled = useExperimentalProjectBasedChats();
  return <output data-testid="project-based-chats-state">{enabled ? "on" : "off"}</output>;
}

describe("ExperimentalProjectBasedChatsSetting", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalProjectBasedChats);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalProjectBasedChats);
    vi.restoreAllMocks();
  });

  it("defaults to off, persists toggles, and updates subscribers immediately", () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <>
          <ExperimentalProjectBasedChatsSetting />
          <StateProbe />
        </>,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>(
      '#experimental-project-based-chats button[role="switch"]',
    );
    const probe = container.querySelector<HTMLOutputElement>('[data-testid="project-based-chats-state"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(probe?.textContent).toBe("off");
    expect(readExperimentalProjectBasedChats()).toBe(false);

    act(() => {
      toggle!.click();
    });

    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(probe?.textContent).toBe("on");
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.experimentalProjectBasedChats)).toBe("true");

    act(() => {
      saveExperimentalProjectBasedChats(false);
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
      root!.render(<ExperimentalProjectBasedChatsSetting />);
    });

    const toggle = container.querySelector<HTMLButtonElement>(
      '#experimental-project-based-chats button[role="switch"]',
    );
    act(() => {
      toggle!.click();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn’t save Project-based chats setting",
    );
  });
});

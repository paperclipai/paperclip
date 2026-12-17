// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import { UiRefreshSetting } from "./UiRefreshSetting";

it("leaves UI Refresh off and explains a blocked preference write", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Storage blocked", "SecurityError");
  });
  try {
    flushSync(() => root.render(<UiRefreshSetting />));
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    const label = container.querySelector(`#${toggle.getAttribute("aria-labelledby")}`);
    expect(label?.textContent).toBe("UI Refresh");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    flushSync(() => toggle.click());
    expect(write).toHaveBeenCalledWith(DEVICE_STORAGE_KEYS.uiRefresh, "true");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Allow site storage");
  } finally {
    write.mockRestore();
    root.unmount();
  }
});

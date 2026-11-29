// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DISPLAY_LOCALE_STORAGE_KEY } from "@/i18n/display-text";
import { DisplayLanguageSelect } from "./DisplayLanguageSelect";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("DisplayLanguageSelect", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    localStorage.removeItem(DISPLAY_LOCALE_STORAGE_KEY);
  });

  it("lists the display languages by their own names and stores the choice", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onLocaleChange = vi.fn();
    const root = createRoot(container);
    await act(async () => {
      root.render(<DisplayLanguageSelect onLocaleChange={onLocaleChange} />);
    });

    const select = container.querySelector("select");
    expect(container.querySelector("label")?.textContent).toContain("Language");
    expect(select?.value).toBe("en");
    expect(select?.hasAttribute("data-no-translate")).toBe(true);
    expect(Array.from(select?.options ?? [], (option) => [option.value, option.textContent])).toEqual([
      ["en", "English"],
      ["fr", "Français"],
    ]);

    await act(async () => {
      if (!select) return;
      select.value = "fr";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(localStorage.getItem(DISPLAY_LOCALE_STORAGE_KEY)).toBe("fr");
    expect(onLocaleChange).toHaveBeenCalledWith("fr");
    await act(async () => root.unmount());
  });

  it("keeps the current language and page when saving fails, then allows a retry", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onLocaleChange = vi.fn();
    const root = createRoot(container);
    await act(async () => root.render(<DisplayLanguageSelect onLocaleChange={onLocaleChange} />));
    const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    const select = container.querySelector("select")!;
    try {
      await act(async () => {
        select.value = "fr";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(onLocaleChange).not.toHaveBeenCalled();
      expect(select.value).toBe("en");
      const alert = container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("could not save");
      expect(select.getAttribute("aria-describedby")).toBe(alert?.id);

      storage.mockRestore();
      await act(async () => {
        select.value = "fr";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(localStorage.getItem(DISPLAY_LOCALE_STORAGE_KEY)).toBe("fr");
      expect(onLocaleChange).toHaveBeenCalledExactlyOnceWith("fr");
      expect(select.value).toBe("fr");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("asks before the reload and keeps the language and page when the person cancels", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onLocaleChange = vi.fn();
    const root = createRoot(container);
    await act(async () => root.render(<DisplayLanguageSelect onLocaleChange={onLocaleChange} />));
    const select = container.querySelector("select")!;
    try {
      await act(async () => {
        select.value = "fr";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(confirm).toHaveBeenCalledOnce();
      expect(confirm.mock.calls[0]?.[0]).toContain("Unsaved changes on this page will be lost");
      expect(onLocaleChange).not.toHaveBeenCalled();
      expect(localStorage.getItem(DISPLAY_LOCALE_STORAGE_KEY)).toBeNull();
      expect(select.value).toBe("en");
      expect(container.querySelector('[role="alert"]')).toBeNull();

      confirm.mockReturnValue(true);
      await act(async () => {
        select.value = "fr";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(localStorage.getItem(DISPLAY_LOCALE_STORAGE_KEY)).toBe("fr");
      expect(onLocaleChange).toHaveBeenCalledExactlyOnceWith("fr");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("can skip the question where the page holds no edits, such as sign-in", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onLocaleChange = vi.fn();
    const root = createRoot(container);
    await act(async () => root.render(<DisplayLanguageSelect askBeforeReload={false} onLocaleChange={onLocaleChange} />));
    const select = container.querySelector("select")!;
    try {
      await act(async () => {
        select.value = "fr";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(confirm).not.toHaveBeenCalled();
      expect(onLocaleChange).toHaveBeenCalledExactlyOnceWith("fr");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("applies the caller's row classes to the label row", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<DisplayLanguageSelect className="gap-3 px-3 text-foreground" />));
    try {
      const label = container.querySelector("label")!;
      expect(label.className).toContain("gap-3");
      expect(label.className).toContain("text-foreground");
      expect(label.className).not.toContain("gap-2");
      expect(label.className).not.toContain("text-muted-foreground");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

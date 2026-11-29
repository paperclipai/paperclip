// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DISPLAY_LOCALE_STORAGE_KEY, initDisplayLanguage } from "@/i18n/display-text";
import { i18n } from "@/i18n";
import { SearchFilterMenu } from "./SearchFilterMenu";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// In French the menu shows "Me" as "Moi" and "Unassigned" as "Non affecté", so
// searching for the label on screen must find the option.
describe("SearchFilterMenu in a French display session", () => {
  let root: Root | null = null;

  beforeAll(async () => {
    localStorage.setItem(DISPLAY_LOCALE_STORAGE_KEY, "fr");
    await expect(initDisplayLanguage()).resolves.toBe("fr");
  });

  afterAll(async () => {
    localStorage.removeItem(DISPLAY_LOCALE_STORAGE_KEY);
    await i18n.changeLanguage("en");
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
  });

  async function search(query: string): Promise<string[]> {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <SearchFilterMenu
          label="Assignee"
          searchable
          selected={[]}
          onSelect={() => {}}
          options={[
            { value: "me", label: "Me", searchText: "me mine" },
            { value: "none", label: "Unassigned", searchText: "unassigned none nobody" },
            { value: "ada", label: "Ada", searchText: "Ada" },
          ]}
        />,
      ),
    );
    await act(async () => container.querySelector("button")!.click());
    const input = document.body.querySelector<HTMLInputElement>("input")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const list = input.closest("[role='dialog']") ?? document.body;
    return [...list.querySelectorAll<HTMLButtonElement>("button span.truncate")].map((span) => span.textContent ?? "");
  }

  it("finds an option by its translated label", async () => {
    expect(await search("moi")).toEqual(["Moi"]);
  });

  it("finds an option by a translated label with accents", async () => {
    expect(await search("non affecté")).toEqual(["Non affecté"]);
  });

  it("still finds options by their English label and by names", async () => {
    expect(await search("unassigned")).toEqual(["Non affecté"]);
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    expect(await search("ada")).toEqual(["Ada"]);
  });
});

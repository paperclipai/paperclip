// @vitest-environment jsdom

import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { EnvBinding } from "@paperclipai/shared";
import { DISPLAY_LOCALE_STORAGE_KEY, initDisplayLanguage } from "@/i18n/display-text";
import { i18n } from "@/i18n";
import { EnvironmentVariablesEditor } from "./index";

async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  flushSync(() => {});
}

// In French the build step shows outer save buttons as "Enregistrer …". The editor
// must still flush its draft before such a button reads the parent's state.
describe("EnvironmentVariablesEditor in a French display session", () => {
  let root: Root | null = null;
  let container: HTMLDivElement;

  beforeAll(async () => {
    localStorage.setItem(DISPLAY_LOCALE_STORAGE_KEY, "fr");
    await expect(initDisplayLanguage()).resolves.toBe("fr");
  });

  afterAll(async () => {
    localStorage.removeItem(DISPLAY_LOCALE_STORAGE_KEY);
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    root = null;
    container?.remove();
  });

  function renderHarness(buttonLabel: string, savedValues: Array<Record<string, EnvBinding>>) {
    function Harness() {
      const [value, setValue] = useState<Record<string, EnvBinding>>({ FOO: { type: "plain", value: "" } });
      return (
        <div>
          <EnvironmentVariablesEditor
            value={value}
            secrets={[]}
            onChange={(next) => setValue(next ?? {})}
            onCreateSecret={async () => {
              throw new Error("not used");
            }}
          />
          <button type="button" data-testid="outer-button" onClick={() => savedValues.push(value)}>
            {buttonLabel}
          </button>
        </div>
      );
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root!.render(<Harness />));
  }

  async function typeValueAndClick(buttonLabel: string) {
    // Labels are translated in this session, so find the value field by content:
    // the name field holds "FOO" and the value field starts empty.
    const inputs = [...container.querySelectorAll<HTMLInputElement>("input")];
    expect(inputs.some((input) => input.value === "FOO")).toBe(true);
    const target = inputs.find((input) => input.value === "")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(target, "bar");
    target.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    const button = container.querySelector<HTMLButtonElement>('[data-testid="outer-button"]')!;
    expect(button.textContent).toBe(buttonLabel);
    button.click();
    await flush();
  }

  it("flushes the draft before a translated outer save button reads parent state", async () => {
    const savedValues: Array<Record<string, EnvBinding>> = [];
    renderHarness("Enregistrer les modifications", savedValues);
    await typeValueAndClick("Enregistrer les modifications");
    expect(savedValues).toEqual([{ FOO: { type: "plain", value: "bar" } }]);
  });

  it("does not flush for a translated button that is not a save action", async () => {
    const savedValues: Array<Record<string, EnvBinding>> = [];
    renderHarness("Annuler", savedValues);
    await typeValueAndClick("Annuler");
    expect(savedValues).toEqual([{ FOO: { type: "plain", value: "" } }]);
  });
});

// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AGENT_PALETTE_IDS, agentAvatarUrl, appearanceForPalette } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentColorPicker } from "./AgentColorPicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const onChange = vi.fn();
let root: Root;

function trigger() {
  return document.querySelector<HTMLButtonElement>('[data-slot="popover-trigger"]')!;
}

function swatches() {
  return [...document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button')];
}

function swatch(label: string) {
  return swatches().find((button) => button.getAttribute("aria-label") === label)!;
}

function click(button: HTMLButtonElement) {
  act(() => button.click());
}

beforeEach(() => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(
    <AgentColorPicker value="arctic-blue" onChange={onChange}>
      <button type="button">Change color</button>
    </AgentColorPicker>,
  ));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

it("shows the character in every palette and marks and focuses the current one", () => {
  expect(swatches()).toHaveLength(0);

  click(trigger());

  const sources = swatches().map((button) => button.querySelector("img")!.getAttribute("src"));
  const pressed = swatches().filter((button) => button.getAttribute("aria-pressed") === "true");
  expect(sources).toHaveLength(AGENT_PALETTE_IDS.length);
  AGENT_PALETTE_IDS.forEach((paletteId, index) => {
    const palettePath = agentAvatarUrl(appearanceForPalette(paletteId)).split("/rest.png")[0];
    expect(sources[index]).toContain(`${palettePath}/`);
  });
  expect(pressed).toEqual([swatch("Arctic blue")]);
  expect(document.activeElement).toBe(swatch("Arctic blue"));
});

it("reports the chosen palette and closes", () => {
  click(trigger());
  click(swatch("Cherry pop"));

  expect(onChange).toHaveBeenCalledExactlyOnceWith("cherry-pop");
  expect(swatches()).toHaveLength(0);
});

it("closes without a change when the current palette is chosen", () => {
  click(trigger());
  click(swatch("Arctic blue"));

  expect(onChange).not.toHaveBeenCalled();
  expect(swatches()).toHaveLength(0);
});

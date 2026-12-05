// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ModelCatalogRow } from "./ComposerRunSettingsPicker";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

function render(node: ReactNode) {
  flushSync(() => root.render(node));
}

const LONG_LABEL = "DeepSeek: DeepSeek V4.1 Flash 1017 Preview Long Name Edition";

function nameLine() {
  return [...container.querySelectorAll("span")].find((span) => span.textContent === LONG_LABEL);
}

it("shows a long model name in full, with the facts under it", () => {
  render(
    <ModelCatalogRow
      showProvider
      selected={false}
      configured={false}
      model={{
        id: "deepseek/deepseek-v4.1-flash-1017",
        label: LONG_LABEL,
        provider: "openrouter",
        detail: "$0.02/M in · $0.20/M out · 1M ctx",
      }}
      onSelect={() => {}}
    />,
  );

  const name = nameLine();
  expect(name?.className).toContain("break-words");
  expect(name?.className).not.toContain("truncate");

  const titles = [...container.querySelectorAll("span[title]")]
    .map((span) => span.getAttribute("title"));
  expect(titles).toEqual([
    "deepseek/deepseek-v4.1-flash-1017",
    "openrouter · $0.02/M in · $0.20/M out · 1M ctx",
  ]);

  const facts = [...container.querySelectorAll("span[title]")]
    .find((span) => span.getAttribute("title")?.includes("$0.02/M in"));
  expect(facts?.className).toContain("truncate");
});

it("marks the agent default only when a row carries no facts of its own", () => {
  render(
    <ModelCatalogRow
      showProvider={false}
      selected
      configured
      model={{ id: "qwen/qwen4-35b-a3b", label: LONG_LABEL }}
      onSelect={() => {}}
    />,
  );

  expect(container.textContent).toContain("Agent default");
  expect(container.querySelector('[role="option"]')?.getAttribute("aria-selected")).toBe("true");
});

it("renders a catalog of several hundred models with provider facts", () => {
  const models = Array.from({ length: 400 }, (_, index) => ({
    id: `vendor/model-${index}`,
    label: `Vendor: Model ${index}`,
    provider: "openrouter",
    detail: "$0.10/M in · $0.20/M out · 200k ctx",
  }));

  render(
    <div role="listbox" aria-label="Models">
      {models.map((model) => (
        <ModelCatalogRow
          key={model.id}
          model={model}
          showProvider
          selected={false}
          configured={false}
          onSelect={() => {}}
        />
      ))}
    </div>,
  );

  const options = container.querySelectorAll('[role="option"]');
  expect(options).toHaveLength(400);
  expect(container.querySelectorAll('span[title*="openrouter"]')).toHaveLength(400);
  expect(options[0]?.textContent).toContain("Vendor: Model 0");
  expect(options[399]?.textContent).toContain("Vendor: Model 399");
});

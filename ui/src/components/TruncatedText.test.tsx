// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TruncatedText } from "./TruncatedText";

it("lets a switcher outside the sidebar provider reveal only an overflowing label", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = (name: string, open: boolean) => act(async () => {
    root.render(
      <button>
        <TruncatedText marquee marqueeResetKey={open} title={name}>{name}</TruncatedText>
      </button>,
    );
  });

  // jsdom has no layout. Supply only the available space and the text measurement.
  const createRange = document.createRange.bind(document);
  vi.spyOn(document, "createRange").mockImplementation(() => {
    const range = createRange();
    range.getBoundingClientRect = () => new DOMRect(0, 0, range.toString().length * 10, 20);
    return range;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 20));
  try {
    await render("Research Labs", false);
    const button = container.querySelector("button")!;
    const label = button.querySelector<HTMLElement>("[data-cell-marquee]")!;
    expect(label.dataset.truncated).toBe("true");
    expect(button.querySelector("[title], [tabindex]")).toBeNull();
    await act(async () => button.focus());
    expect(label.dataset.revealing).toBe("true");
    await render("Research Labs", true);
    expect(label.dataset.revealing).toBeUndefined();
    await render("Acme", false);
    await act(async () => { button.dispatchEvent(new MouseEvent("mouseenter")); });
    expect(label.textContent).toBe("Acme");
    expect(label.dataset.truncated).toBeUndefined();
    expect(label.dataset.revealing).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

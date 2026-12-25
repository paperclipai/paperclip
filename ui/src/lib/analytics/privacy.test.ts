// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import {
  ANALYTICS_MASK_CLASS,
  ANALYTICS_MASK_TEXT_SELECTOR,
  ANALYTICS_NO_CAPTURE_CLASS,
  chatReplayContent,
} from "./privacy";

function render(html: string) {
  document.body.innerHTML = html;
  return (id: string) => document.getElementById(id) as HTMLElement;
}

describe("chat replay content", () => {
  it("treats whole chat text as work content", () => {
    expect(chatReplayContent({})).toBe("work");
    expect(chatReplayContent({ sourceChannel: null, partial: false })).toBe("work");
  });

  it("treats external-channel messages and text that is not whole as customer content", () => {
    expect(chatReplayContent({ sourceChannel: "imessage-photon" })).toBe("customer");
    expect(chatReplayContent({ partial: true })).toBe("customer");
  });
});

describe("session replay text mask selector", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("matches only text inside customer content, secrets and editable content", () => {
    const el = render(
      `<nav><a id="n">Tasks</a></nav><main><p id="p">Quarterly revenue plan</p>`
      + `<div class="${ANALYTICS_MASK_CLASS}"><p id="c">Customer secret</p></div>`
      + `<div contenteditable="true"><p id="e">Draft</p></div>`
      + `<div contenteditable="false"><p id="r">Read only</p></div>`
      + `<div class="${ANALYTICS_NO_CAPTURE_CLASS}"><span id="k">sk-123</span></div></main>`,
    );
    const masked = (id: string) => el(id).closest(ANALYTICS_MASK_TEXT_SELECTOR) !== null;
    expect(masked("n")).toBe(false);
    expect(masked("p")).toBe(false);
    expect(masked("r")).toBe(false);
    expect(masked("c")).toBe(true);
    expect(masked("e")).toBe(true);
    expect(masked("k")).toBe(true);
  });
});

// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalInboxSourceStatus } from "@paperclipai/shared";
import { ConnectedTextsPanel, textsStatusLine } from "./ConnectedTextsSource";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (over: Partial<ExternalInboxSourceStatus> = {}): ExternalInboxSourceStatus => ({
  source: "sms", account: "Pixel", enabled: true, lastSyncedAt: null, lastError: null, openCount: 0, webhookSet: true, ...over,
});

describe("ConnectedTextsPanel", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("offers to turn Texts on with the phone setup steps", () => {
    const onSet = vi.fn();
    act(() => root.render(<ConnectedTextsPanel rows={[]} webhookUrl={null} onSet={onSet} />));
    expect(container.textContent).toContain("MacroDroid");
    expect(container.textContent).toContain('"event":"[trigger_that_fired]"');
    expect(container.textContent).toContain('"type":"call_missed"');
    expect(container.textContent).toContain("Message487");
    expect(container.textContent).toContain("arrive twice only if both apps are set to catch it");
    expect(container.textContent).toContain("nothing here can send or reply");
    act(() => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(onSet).toHaveBeenCalledWith({ account: "Pixel", enabled: true });
  });

  it("shows the webhook URL only when it was just made", () => {
    const url = "https://paperclip.example/api/external-inbox/webhooks/sms/tok";
    act(() => root.render(<ConnectedTextsPanel rows={[row()]} webhookUrl={url} onSet={vi.fn()} />));
    expect(container.textContent).toContain(url);
    expect(container.textContent).toContain("Copy");
    act(() => root.render(<ConnectedTextsPanel rows={[row()]} webhookUrl={null} onSet={vi.fn()} />));
    expect(container.textContent).not.toContain(url);
    expect(container.textContent).toContain("Webhook URL is set.");
  });

  it("regenerates on request", () => {
    const onSet = vi.fn();
    act(() => root.render(<ConnectedTextsPanel rows={[row()]} webhookUrl={null} onSet={onSet} />));
    const button = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Regenerate"))!;
    act(() => button.click());
    expect(onSet).toHaveBeenCalledWith({ account: "Pixel", enabled: true, regenerate: true });
  });

  it("says when Texts is off or waiting", () => {
    expect(textsStatusLine(row({ enabled: false }))).toBe("Off");
    expect(textsStatusLine(row())).toBe("On · waiting for the first text");
  });
});

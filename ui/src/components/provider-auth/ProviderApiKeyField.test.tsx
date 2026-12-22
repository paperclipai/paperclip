// @vitest-environment jsdom

import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderApiKeyField } from "./ProviderApiKeyField";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const ALL_SOURCES = new Set(["claude_local", "codex_local", "grok_local"]);

describe("ProviderApiKeyField", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) flushSync(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  function render(props: Parameters<typeof ProviderApiKeyField>[0]) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root!.render(<ProviderApiKeyField {...props} />));
  }

  it("offers a 1-click provider switch when an Anthropic key is pasted into OpenAI", () => {
    const onSwitchProvider = vi.fn();
    render({
      adapterType: "codex_local",
      value: "sk-ant-api03-abcdef1234",
      rejected: false,
      onChange: () => {},
      onSubmit: () => {},
      onSwitchProvider,
      availableAdapterTypes: ALL_SOURCES,
    });

    expect(container!.textContent).toContain("That looks like an Anthropic API key.");
    const switchButton = container!.querySelector("button");
    expect(switchButton?.textContent).toBe("Switch to Anthropic");
    flushSync(() => switchButton!.click());
    expect(onSwitchProvider).toHaveBeenCalledWith("claude_local");
  });

  it("names but does not offer a provider this step does not offer", () => {
    render({
      adapterType: "claude_local",
      value: "xai-abcdef1234567890",
      rejected: false,
      onChange: () => {},
      onSubmit: () => {},
      onSwitchProvider: () => {},
      availableAdapterTypes: new Set(["claude_local", "codex_local"]),
    });

    expect(container!.textContent).toContain(
      "That looks like an xAI API key. xAI is not available on this instance.",
    );
    expect(container!.querySelector("button")).toBeNull();
  });

  it("offers a switch to Grok when an xAI key is pasted and Grok is offered", () => {
    const onSwitchProvider = vi.fn();
    render({
      adapterType: "claude_local",
      value: "xai-abcdef1234567890",
      rejected: false,
      onChange: () => {},
      onSubmit: () => {},
      onSwitchProvider,
      availableAdapterTypes: new Set(["claude_local", "codex_local", "grok_local"]),
    });

    flushSync(() => container!.querySelector("button")!.click());
    expect(onSwitchProvider).toHaveBeenCalledWith("grok_local");
  });

  it("names but does not offer Anthropic when an Anthropic key is pasted into Grok and Claude is not offered", () => {
    const onSwitchProvider = vi.fn();
    render({
      adapterType: "grok_local",
      value: "sk-ant-api03-abcdef1234",
      rejected: false,
      onChange: () => {},
      onSubmit: () => {},
      onSwitchProvider,
      availableAdapterTypes: new Set(["codex_local", "grok_local"]),
    });

    expect(container!.textContent).toContain(
      "That looks like an Anthropic API key. Anthropic is not available on this instance.",
    );
    expect(container!.querySelector("button")).toBeNull();
    expect(onSwitchProvider).not.toHaveBeenCalled();
  });

  it("offers a switch to OpenAI when an OpenAI key is pasted into Grok", () => {
    const onSwitchProvider = vi.fn();
    render({
      adapterType: "grok_local",
      value: "sk-proj-abcdef123456",
      rejected: false,
      onChange: () => {},
      onSubmit: () => {},
      onSwitchProvider,
      availableAdapterTypes: ALL_SOURCES,
    });

    flushSync(() => container!.querySelector("button")!.click());
    expect(onSwitchProvider).toHaveBeenCalledWith("codex_local");
  });

  it("shows provider API key recovery guidance and link when rejected", () => {
    render({
      adapterType: "codex_local",
      value: "sk-proj-invalid123456",
      rejected: true,
      onChange: () => {},
      onSubmit: () => {},
      onSwitchProvider: () => {},
      availableAdapterTypes: ALL_SOURCES,
    });

    const link = container!.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://platform.openai.com/api-keys");
    expect(link?.textContent).toBe("Open OpenAI API keys");
  });
});

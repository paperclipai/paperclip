// @vitest-environment jsdom
import { act } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AgentObservabilitySettingsView } from "./AgentObservabilitySettings";
import { companyId, configured } from "../../../storybook/support/observability/fixtures";

it("explains the destination requirement and blocks configuration-free saves", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const save = vi.fn();
  try {
    await act(async () => root.render(<TooltipProvider><AgentObservabilitySettingsView companyId={companyId} settings={null}
      onSave={save} onTest={vi.fn()} onRemove={vi.fn()} /></TooltipProvider>));
    const prompts = container.querySelector<HTMLButtonElement>('[aria-label="User prompts"]')!;
    const submit = [...container.querySelectorAll("button")].find(button => button.textContent === "Save changes")!;
    expect(container.textContent).toContain("Enter a Braintrust project ID and API key");
    expect(prompts.matches(":disabled")).toBe(true);
    expect(submit.disabled).toBe(true);
    const provider = container.querySelector("select")!;
    await act(async () => {
      provider.value = "otlp";
      provider.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("Enter an OTLP base URL");
    expect(prompts.matches(":disabled")).toBe(true);
    expect(submit.disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
    const endpoint = container.querySelector<HTMLInputElement>("#agent-observability-endpoint")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(endpoint, "https://collector.example.com");
      endpoint.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(prompts.matches(":disabled")).toBe(false);
    await act(async () => prompts.click());
    await act(async () => submit.click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      enabled: false, credentials: { mode: "replace", headers: [] },
      capture: { ...configured.capture, userPrompts: false },
    }));
  } finally {
    act(() => root.unmount());
  }
});

it("saves capture preferences on a disabled destination with its stored credentials", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const save = vi.fn();
  try {
    await act(async () => root.render(<TooltipProvider><AgentObservabilitySettingsView companyId={companyId} settings={{ ...configured, enabled: false }}
      onSave={save} onTest={vi.fn()} onRemove={vi.fn()} /></TooltipProvider>));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="User prompts"]')!.click());
    await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Save changes")!.click());
    expect(save).toHaveBeenCalledWith({
      enabled: false, expectedRevision: configured.revision, destination: configured.destination,
      credentials: { mode: "keep" }, capture: { ...configured.capture, userPrompts: false },
    });
  } finally {
    act(() => root.unmount());
  }
});

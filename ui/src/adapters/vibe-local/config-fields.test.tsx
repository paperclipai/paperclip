// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultCreateValues } from "@/components/agent-config-defaults";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { AdapterConfigFieldsProps } from "../types";
import { VibeLocalConfigFields } from "./config-fields";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

function renderFields(overrides: Partial<AdapterConfigFieldsProps>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const props: AdapterConfigFieldsProps = {
    mode: "edit",
    isCreate: false,
    adapterType: "vibe_local",
    values: null,
    set: null,
    config: {},
    eff: (_group, _field, original) => original,
    mark: vi.fn(),
    models: [],
    ...overrides,
  };
  act(() => root.render(<TooltipProvider><VibeLocalConfigFields {...props} /></TooltipProvider>));
  return { container, props };
}

function changeInput(container: HTMLElement, placeholder: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  expect(input).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Vibe local config fields", () => {
  it("commits instructions, Vibe home and approval policy in create mode", () => {
    const set = vi.fn();
    const { container } = renderFields({
      mode: "create",
      isCreate: true,
      values: { ...defaultCreateValues, adapterType: "vibe_local", adapterSchemaValues: { approvalPolicy: "accept-edits" } },
      set,
    });
    changeInput(container, "/absolute/path/to/AGENTS.md", "/tmp/AGENTS.md");
    expect(set).toHaveBeenCalledWith({ instructionsFilePath: "/tmp/AGENTS.md" });
    changeInput(container, "/absolute/path/to/vibe-home", "/tmp/vibe-home");
    expect(set).toHaveBeenCalledWith({ adapterSchemaValues: { approvalPolicy: "accept-edits", vibeHome: "/tmp/vibe-home" } });
    const select = container.querySelector<HTMLSelectElement>("select")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "ask");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(set).toHaveBeenCalledWith({ adapterSchemaValues: { approvalPolicy: "ask" } });
  });

  it("commits the same fields in edit mode and hides host paths for managed sandboxes", () => {
    const mark = vi.fn();
    const { container } = renderFields({
      config: { instructionsFilePath: "/old/AGENTS.md", vibeHome: "/old/home", approvalPolicy: "accept-edits" },
      mark,
    });
    changeInput(container, "/absolute/path/to/AGENTS.md", "/new/AGENTS.md");
    expect(mark).toHaveBeenCalledWith("adapterConfig", "instructionsFilePath", "/new/AGENTS.md");
    changeInput(container, "/absolute/path/to/vibe-home", "/new/home");
    expect(mark).toHaveBeenCalledWith("adapterConfig", "vibeHome", "/new/home");

    const hidden = renderFields({ managedSandboxOnly: true });
    expect(hidden.container.textContent).not.toContain("Agent instructions file");
    expect(hidden.container.textContent).not.toContain("Vibe home");
    expect(hidden.container.textContent).toContain("Approval policy");
  });
});

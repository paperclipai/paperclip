// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CopilotLocalConfigFields } from "./config-fields";
import type { AdapterConfigFieldsProps } from "../types";

beforeAll(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });

const roots: Root[] = [];

function renderFields(overrides: Partial<AdapterConfigFieldsProps> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const props: AdapterConfigFieldsProps = {
    mode: "edit",
    isCreate: false,
    adapterType: "copilot_local",
    values: null,
    set: null,
    config: { instructionsFilePath: "/srv/agents/cody/AGENTS.md" },
    eff: (_group, _field, original) => original,
    mark: vi.fn(),
    models: [],
    ...overrides,
  };
  act(() => {
    root.render(
      <TooltipProvider>
        <CopilotLocalConfigFields {...props} />
      </TooltipProvider>,
    );
  });
  return { container, props };
}

function typeInto(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("CopilotLocalConfigFields", () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = "";
  });

  it("shows the saved instructions file and writes edits back to the adapter config", () => {
    const mark = vi.fn();
    const { container } = renderFields({ mark });
    expect(container.textContent).toContain("Agent instructions file");

    const input = container.querySelector("input")!;
    expect(input.value).toBe("/srv/agents/cody/AGENTS.md");
    expect(input.placeholder).toBe("/absolute/path/to/AGENTS.md");
    typeInto(input, "/srv/agents/cody/OTHER.md");
    expect(mark).toHaveBeenLastCalledWith("adapterConfig", "instructionsFilePath", "/srv/agents/cody/OTHER.md");
    typeInto(input, "");
    expect(mark).toHaveBeenLastCalledWith("adapterConfig", "instructionsFilePath", undefined);
  });

  it("collects the instructions file in the create form", () => {
    const set = vi.fn();
    const { container } = renderFields({
      mode: "create",
      isCreate: true,
      values: { instructionsFilePath: "/work/AGENTS.md", dangerouslySkipPermissions: true } as AdapterConfigFieldsProps["values"],
      set,
      config: {},
    });
    const input = container.querySelector("input")!;
    expect(input.value).toBe("/work/AGENTS.md");
    typeInto(input, "/work/NEXT.md");
    expect(set).toHaveBeenLastCalledWith({ instructionsFilePath: "/work/NEXT.md" });
  });

  it("skips permissions by default and writes the opt-out back to the adapter config", () => {
    const mark = vi.fn();
    const { container } = renderFields({ mark });
    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"]')!;

    expect(container.textContent).toContain("Skip permissions");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    act(() => toggle.click());
    expect(mark).toHaveBeenLastCalledWith("adapterConfig", "dangerouslySkipPermissions", false);
  });

  it("shows a saved opt-out as switched off", () => {
    const { container } = renderFields({ config: { dangerouslySkipPermissions: false } });

    expect(container.querySelector('button[role="switch"]')!.getAttribute("aria-checked")).toBe("false");
  });

  it("collects the permission choice in the create form", () => {
    const set = vi.fn();
    const { container } = renderFields({
      mode: "create",
      isCreate: true,
      values: { instructionsFilePath: "", dangerouslySkipPermissions: true } as AdapterConfigFieldsProps["values"],
      set,
      config: {},
    });

    act(() => container.querySelector<HTMLButtonElement>('button[role="switch"]')!.click());
    expect(set).toHaveBeenLastCalledWith({ dangerouslySkipPermissions: false });
  });

  it("hides only the instructions file, not the permission toggle, when the form hides host paths", () => {
    const { container } = renderFields({ hideInstructionsFile: true });

    expect(container.textContent).not.toContain("Agent instructions file");
    expect(container.querySelector("input")).toBeNull();
    expect(container.textContent).toContain("Skip permissions");
  });

  it("renders nothing for other config sections", () => {
    expect(renderFields({ section: "advanced" }).container.textContent).toBe("");
    expect(renderFields({ section: "configuration" }).container.textContent).toContain("Agent instructions file");
  });
});

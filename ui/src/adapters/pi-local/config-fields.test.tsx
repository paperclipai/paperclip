// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PiLocalConfigFields } from "./config-fields";

it("clears both existing Pi fallback fields in edit mode", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const config = { fallbackModel: "backup/model", fallbackThinking: "low" };
  const mark = vi.fn();

  function Editor() {
    const [overlay, setOverlay] = useState<Record<string, unknown>>({});
    return (
      <TooltipProvider>
        <PiLocalConfigFields
          mode="edit"
          isCreate={false}
          adapterType="pi_local"
          values={null}
          set={null}
          config={config}
          eff={(_group, field, original) => Object.hasOwn(overlay, field) ? overlay[field] as typeof original : original}
          mark={(group, field, value) => {
            mark(group, field, value);
            setOverlay((previous) => ({ ...previous, [field]: value }));
          }}
          models={[]}
          hideInstructionsFile
        />
      </TooltipProvider>
    );
  }

  try {
    act(() => root.render(<Editor />));
    const model = container.querySelector<HTMLInputElement>('input[placeholder="provider/model"]')!;
    const thinking = container.querySelector<HTMLSelectElement>('select[aria-label="Fallback thinking"]')!;
    expect(model.value).toBe("backup/model");
    expect(thinking.value).toBe("low");

    act(() => {
      thinking.value = "";
      thinking.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(thinking.value).toBe("");
    expect(thinking.selectedOptions[0]?.text).toBe("No override");

    act(() => {
      // Set through the native setter so React detects the input event as a user edit.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(model, "");
      model.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(mark.mock.calls).toEqual([
      ["adapterConfig", "fallbackThinking", undefined],
      ["adapterConfig", "fallbackModel", undefined],
    ]);
    expect(model.value).toBe("");
    expect(thinking.value).toBe("");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

// @vitest-environment jsdom

import { forwardRef, useImperativeHandle, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutineTrigger } from "@paperclipai/shared";
import { EMPTY_ROUTINE_FORM_DRAFT, RoutineEditDialog, type RoutineFormDraft } from "./RoutineEditDialog";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const focusEditor = vi.hoisted(() => vi.fn());
vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef(function MarkdownEditor(_props, ref) {
    useImperativeHandle(ref, () => ({ focus: focusEditor }));
    return <div data-testid="markdown-editor" />;
  }),
}));
vi.mock("@/components/RoutineVariablesEditor", () => ({ RoutineVariablesEditor: () => null }));

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

async function flush() {
  for (let index = 0; index < 3; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
}

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function button(name: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((element) => element.textContent?.trim() === name);
}

const initial: RoutineFormDraft = { ...EMPTY_ROUTINE_FORM_DRAFT, title: "Send the weekly digest", responsibleUserId: "user-1" };
const people = [
  { id: "user-1", name: "Riley Board" },
  { id: "user-2", name: "Sam Ops" },
];

describe("RoutineEditDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onSave = vi.fn();

  const onOpenChange = vi.fn();

  async function render(
    draft: RoutineFormDraft = initial,
    initialFocus?: "instructions",
    webhooks: RoutineTrigger[] = [],
    extra: Partial<ComponentProps<typeof RoutineEditDialog>> = {},
  ) {
    await act(async () => {
      root.render(
        <RoutineEditDialog
          open
          initialFocus={initialFocus}
          webhooks={webhooks}
          onOpenWebhook={() => {}}
          onOpenChange={onOpenChange}
          initial={draft}
          agents={[]}
          projects={[]}
          people={people}
          secrets={[]}
          onSave={onSave}
          onCreateSecret={vi.fn()}
          {...extra}
        />,
      );
      await flush();
    });
  }

  beforeEach(() => {
    onSave.mockReset();
    onOpenChange.mockReset();
    focusEditor.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
  });

  it("puts the cursor in Instructions when opened to add instructions", async () => {
    await render(initial, "instructions");
    expect(focusEditor).toHaveBeenCalled();
    expect(document.activeElement).not.toBe(document.querySelector("input"));
  });

  it("offers Done after adding a webhook, which saves right away", async () => {
    await render();
    expect(button("Save changes")?.disabled).toBe(true);
    const hook = { id: "webhook-1", kind: "webhook", signingMode: "app_webhook", enabled: true } as RoutineTrigger;
    await render(initial, undefined, [hook]);
    expect(button("Save changes")).toBeUndefined();
    expect(document.body.textContent).toContain("Webhooks save right away.");
    await act(async () => { button("Done")!.click(); await flush(); });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("offers Done after pausing an existing webhook", async () => {
    const hook = { id: "webhook-1", kind: "webhook", signingMode: "app_webhook", enabled: true } as RoutineTrigger;
    await render(initial, undefined, [hook]);
    expect(button("Save changes")?.disabled).toBe(true);
    await render(initial, undefined, [{ ...hook, enabled: false }]);
    expect(button("Save changes")).toBeUndefined();
    expect(button("Done")).toBeDefined();
  });

  it("keeps Save changes when a webhook only receives a delivery", async () => {
    const hook = { id: "webhook-1", kind: "webhook", signingMode: "app_webhook", enabled: true, lastFiredAt: null } as RoutineTrigger;
    await render(initial, undefined, [hook]);
    await render(initial, undefined, [{ ...hook, lastFiredAt: new Date("2026-12-28T12:00:00Z"), lastResult: "ok" }]);
    expect(button("Save changes")?.disabled).toBe(true);
    expect(button("Done")).toBeUndefined();
  });

  it("shows a webhook error next to Done", async () => {
    await render();
    const hook = { id: "webhook-1", kind: "webhook", signingMode: "app_webhook", enabled: true } as RoutineTrigger;
    await render(initial, undefined, [], { removedWebhooks: [hook], error: "Couldn't restore the webhook." });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Couldn't restore the webhook.");
    expect(button("Done")).toBeDefined();
  });

  it("keeps the same Add secret button after the first secret", async () => {
    await render();
    expect(button("Add secret")?.dataset.variant).toBe("outline");
    await act(async () => { button("Add secret")!.click(); await flush(); });
    expect(button("Add secret")?.dataset.variant).toBe("outline");
  });

});

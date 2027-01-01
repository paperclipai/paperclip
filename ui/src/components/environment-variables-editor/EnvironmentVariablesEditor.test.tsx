// @vitest-environment jsdom

import { createRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanySecret, EnvBinding } from "@paperclipai/shared";
import { EnvironmentVariablesEditor, type EnvironmentVariablesEditorHandle } from "./index";
import { SecretPicker } from "./SecretPicker";
import { SecretPopoverForm } from "./CreateSecretPopover";
import { Popover, PopoverContent } from "@/components/ui/popover";

// Radix (DropdownMenu/Popover) relies on Pointer Capture APIs that jsdom omits.
const OriginalPointerEvent = globalThis.PointerEvent;
beforeAll(() => {
  if (!globalThis.PointerEvent) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.PointerEvent = MouseEvent as any;
  }
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  if (!globalThis.ResizeObserver) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
  }
});
afterAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  globalThis.PointerEvent = OriginalPointerEvent as any;
});

function makeSecret(id: string, overrides: Partial<CompanySecret> = {}): CompanySecret {
  return {
    id,
    companyId: "co",
    scope: "company",
    ownerUserId: null,
    userSecretDefinitionId: null,
    key: id,
    name: id.toUpperCase(),
    provider: "local_encrypted",
    status: "active",
    managedMode: "paperclip_managed",
    externalRef: null,
    providerConfigId: null,
    providerMetadata: null,
    latestVersion: 3,
    description: null,
    lastResolvedAt: null,
    lastRotatedAt: null,
    deletedAt: null,
    createdByAgentId: null,
    createdByUserId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
  flushSync(() => {});
}

// Radix DropdownMenu opens/selects on the pointerdown→pointerup sequence, not a
// bare click; drive both so jsdom exercises the real dismissal-layer path.
function pointerClick(el: Element) {
  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
  el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
  (el as HTMLElement).click();
}

// Deterministic settle for the nested DropdownMenu/combobox → Popover deferred-
// open regression tests. Those flows open the anchored popover from inside a
// closing menu via `window.setTimeout(…, 0)` (PAP-12476/12477/12478). Under real
// timers, jsdom orders the menu's focus-return (a `focusin` that Radix reads as
// `focusOutside` → dismiss) against that deferred open non-deterministically, so
// the popover *sometimes* opens-then-instantly-closes — flaky. `vi.useFakeTimers`
// makes that ordering deterministic (matching the real-browser path where the
// focus-return settles before the macrotask), while still running the deferred
// `setTimeout` — so a *synchronous* (unfixed) open would still be dismissed here.
function settleFakeTimers() {
  flushSync(() => {});
  vi.runAllTimers();
  flushSync(() => {});
}

describe("EnvironmentVariablesEditor", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  function render(node: React.ReactNode) {
    root = createRoot(container);
    flushSync(() => root!.render(node));
  }

  function rerender(node: React.ReactNode) {
    flushSync(() => root!.render(node));
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    // Restore real timers first (the PAP-12478 test swaps in fake timers and may
    // exit without restoring if it throws) so unmount cleanup runs on real timers
    // and gets drained below.
    vi.useRealTimers();
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    flushSync(() => root?.unmount());
    root = null;
    container.remove();
    // Drain any pending macrotasks (deferred popover-open timers, Radix's
    // focus-restoration timers) so a timer scheduled by this test can't fire
    // mid-way through the next one and dismiss its freshly-opened popover — that
    // cross-test leak is what made the real-timer sibling regression tests flaky.
    await flush();
    for (const child of [...document.body.children]) {
      child.remove();
    }
    document.body.style.pointerEvents = "";
    vi.restoreAllMocks();
  });

  const secrets = [makeSecret("s1", { name: "GITHUB_TOKEN", latestVersion: 3 })];

  function nameInputs() {
    return [...container.querySelectorAll<HTMLInputElement>('input[aria-label="Variable name"]')];
  }

  function saveButton() {
    return [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Save")!;
  }

  it("renders header + a row per binding, no trailing ghost row", () => {
    render(
      <EnvironmentVariablesEditor
        value={{
          NODE_ENV: { type: "plain", value: "production" },
          GH: { type: "secret_ref", secretId: "s1", version: 2 },
        }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    expect(nameInputs()).toHaveLength(2);
    expect(container.textContent).toContain("Name");
    expect(container.textContent).toContain("Value");
    // Version tag reflects the actual bound version (not a static "latest").
    const versionTag = container.querySelector('button[aria-label="Version"]');
    expect(versionTag?.textContent).toBe("v2");
  });

  it("keeps long secret names clear of the latest version control", () => {
    const longSecret = makeSecret("long", {
      name: "/paperclip-cloud/prod/provider/resend/api-key-with-a-very-long-name",
      latestVersion: 4,
    });

    render(
      <EnvironmentVariablesEditor
        value={{
          RESEND_API_KEY: { type: "secret_ref", secretId: "long", version: "latest" },
        }}
        secrets={[longSecret]}
        onChange={() => {}}
        onCreateSecret={async () => longSecret}
      />,
    );

    const combobox = container.querySelector<HTMLElement>('[role="combobox"]')!;
    const selectedLabel = combobox.querySelector<HTMLElement>("[title] span.truncate");
    const versionTag = container.querySelector<HTMLButtonElement>('button[aria-label="Version"]')!;

    expect(versionTag.textContent).toBe("latest");
    expect(combobox.className).toContain("has-[>svg]:!pr-24");
    expect(selectedLabel?.textContent).toBe(longSecret.name);
    expect(selectedLabel?.className).toContain("flex-1");
  });

  it("shows the empty state with no bindings", () => {
    render(<EnvironmentVariablesEditor value={{}} secrets={secrets} onChange={() => {}} onCreateSecret={async () => secrets[0]} />);
    expect(container.textContent).toContain("No environment variables");
    expect(nameInputs()).toHaveLength(0);
  });

  it("appends a row when + Add variable is clicked", async () => {
    render(<EnvironmentVariablesEditor value={{}} secrets={secrets} onChange={() => {}} onCreateSecret={async () => secrets[0]} />);
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();
    expect(nameInputs()).toHaveLength(1);
  });

  it("does not emit when + Add variable only creates an empty draft row", async () => {
    const onChange = vi.fn();
    render(<EnvironmentVariablesEditor value={{}} secrets={secrets} onChange={onChange} onCreateSecret={async () => secrets[0]} />);
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();
    expect(nameInputs()).toHaveLength(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("saves plain bindings only when Save is clicked", async () => {
    const onChange = vi.fn();
    render(<EnvironmentVariablesEditor value={{ FOO: { type: "plain", value: "" } }} secrets={secrets} onChange={onChange} onCreateSecret={async () => secrets[0]} />);
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(valueInput, "bar");
    valueInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Unsaved changes");
    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({ FOO: { type: "plain", value: "bar" } });
  });

  it("flushes unsaved editor changes before an enclosing form submits", async () => {
    const submittedValues: Array<Record<string, EnvBinding> | undefined> = [];

    function FormHarness() {
      const [value, setValue] = useState<Record<string, EnvBinding>>({
        FOO: { type: "plain", value: "" },
      });
      return (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submittedValues.push(value);
          }}
        >
          <EnvironmentVariablesEditor
            value={value}
            secrets={secrets}
            onChange={(next) => setValue(next ?? {})}
            onCreateSecret={async () => secrets[0]}
          />
          <button type="submit">Outer save</button>
        </form>
      );
    }

    render(<FormHarness />);
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(valueInput, "bar");
    valueInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const outerSave = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Outer save"),
    )!;
    outerSave.click();
    await flush();

    expect(submittedValues).toEqual([{ FOO: { type: "plain", value: "bar" } }]);
  });

  it("flushes unsaved editor changes before an external save button reads parent state", async () => {
    const savedValues: Array<Record<string, EnvBinding>> = [];

    function SaveButtonHarness() {
      const [value, setValue] = useState<Record<string, EnvBinding>>({
        FOO: { type: "plain", value: "" },
      });
      return (
        <div>
          <EnvironmentVariablesEditor
            value={value}
            secrets={secrets}
            onChange={(next) => setValue(next ?? {})}
            onCreateSecret={async () => secrets[0]}
          />
          <button type="button" onClick={() => savedValues.push(value)}>
            Save settings
          </button>
        </div>
      );
    }

    render(<SaveButtonHarness />);
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(valueInput, "bar");
    valueInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const outerSave = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Save settings"),
    )!;
    outerSave.click();
    await flush();

    expect(savedValues).toEqual([{ FOO: { type: "plain", value: "bar" } }]);
  });

  it("makes unsaved fields and save controls prominent while editing", async () => {
    render(<EnvironmentVariablesEditor value={{ FOO: { type: "plain", value: "" } }} secrets={secrets} onChange={() => {}} onCreateSecret={async () => secrets[0]} />);
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(valueInput, "bar");
    valueInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const unsavedBar = [...container.querySelectorAll<HTMLElement>('[role="status"]')].find((node) =>
      node.textContent?.includes("Unsaved changes"),
    );
    const valueCell = valueInput.closest<HTMLDivElement>(".relative.flex");
    const save = saveButton();
    const revert = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Revert")!;

    expect(unsavedBar?.className).toContain("bg-warning-surface");
    expect(valueCell?.className).toContain("border-warning/70");
    expect(save.className).toContain("h-9");
    expect(save.className).toContain("px-4");
    expect(revert.className).toContain("h-9");
  });

  it("lists which variables changed in the unsaved-changes banner", async () => {
    render(
      <EnvironmentVariablesEditor
        value={{ FOO: { type: "plain", value: "old" }, BAR: { type: "plain", value: "keep" } }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    // Edit FOO's value.
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    setter.call(valueInput, "new");
    valueInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(container.textContent).toContain("Edited: FOO");

    // Remove BAR.
    const removeButtons = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove"]')];
    removeButtons.at(-1)!.click();
    await flush();
    expect(container.textContent).toContain("Removed: BAR");

    // Add a brand-new variable.
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();
    const newNameInput = nameInputs().at(-1)!;
    setter.call(newNameInput, "API_TOKEN");
    newNameInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(container.textContent).toContain("New: API_TOKEN");
    expect(container.textContent).toContain("Edited: FOO");
    expect(container.textContent).toContain("Removed: BAR");
  });

  it("does not show a phantom unsaved-changes banner for a saved value that round-trips lossily", () => {
    // Incomplete refs and unpadded names are dropped by the editor's emit
    // semantics — the committed baseline must drop them too, or the banner
    // shows the moment the form opens with no user edits.
    render(
      <EnvironmentVariablesEditor
        value={{
          "  PADDED_NAME  ": { type: "plain", value: "x" },
          DANGLING_SECRET: { type: "secret_ref", secretId: "", version: "latest" },
          DANGLING_USER_SECRET: { type: "user_secret_ref", key: "", version: "latest", required: true },
        }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    expect(container.textContent).not.toContain("Unsaved changes");
  });

  it("warns via beforeunload only while the draft is dirty", async () => {
    render(
      <EnvironmentVariablesEditor
        value={{ FOO: { type: "plain", value: "" } }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );

    function dispatchBeforeUnload(): boolean {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }

    expect(dispatchBeforeUnload()).toBe(false);

    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(valueInput, "bar");
    valueInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(dispatchBeforeUnload()).toBe(true);

    const revert = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Revert",
    )!;
    revert.click();
    await flush();
    expect(dispatchBeforeUnload()).toBe(false);
  });

  it("marks a newly typed variable name as unsaved before saving", async () => {
    render(<EnvironmentVariablesEditor value={{}} secrets={secrets} onChange={() => {}} onCreateSecret={async () => secrets[0]} />);
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();

    const nameInput = nameInputs()[0]!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(nameInput, "API_TOKEN");
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    expect(nameInput.className).toContain("border-warning/70");
    expect(container.textContent).toContain("Unsaved changes");
  });

  it("does not emit or remount while typing a new variable before manual save", async () => {
    const onChange = vi.fn();
    const savedValue: Record<string, EnvBinding> = {
      ZED: { type: "plain", value: "z" },
      ALPHA: { type: "plain", value: "a" },
    };
    render(
      <EnvironmentVariablesEditor
        value={savedValue}
        secrets={secrets}
        onChange={onChange}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();

    const newNameInput = nameInputs().at(-1)!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(newNameInput, "ca");
    newNameInput.dispatchEvent(new Event("input", { bubbles: true }));
    newNameInput.focus();
    await flush();

    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(newNameInput);

    rerender(
      <EnvironmentVariablesEditor
        value={savedValue}
        secrets={secrets}
        onChange={onChange}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    await flush();

    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(newNameInput);
    expect(nameInputs().at(-1)).toBe(newNameInput);

    setter.call(newNameInput, "carol");
    newNameInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(onChange).not.toHaveBeenCalled();

    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({
      ZED: { type: "plain", value: "z" },
      ALPHA: { type: "plain", value: "a" },
      carol: { type: "plain", value: "" },
    });
  });

  it("keeps the active row mounted when a manual save echo returns an equivalent value", async () => {
    const onChange = vi.fn();
    const emptyValue: Record<string, EnvBinding> = {};
    const savedValue: Record<string, EnvBinding> = { API_TOKEN: { type: "plain", value: "secret-value" } };
    render(
      <EnvironmentVariablesEditor
        value={emptyValue}
        secrets={secrets}
        onChange={onChange}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();

    const [nameInput] = nameInputs();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(nameInput, "API_TOKEN");
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    setter.call(valueInput, "secret-value");
    valueInput.dispatchEvent(new Event("input", { bubbles: true }));
    valueInput.focus();
    await flush();
    expect(document.activeElement).toBe(valueInput);
    expect(onChange).not.toHaveBeenCalled();
    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith(savedValue);

    rerender(
      <EnvironmentVariablesEditor
        value={{ API_TOKEN: { type: "plain", value: "secret-value" } }}
        secrets={secrets}
        onChange={onChange}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    await flush();

    expect(document.activeElement).toBe(valueInput);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')).toBe(valueInput);
  });

  it("emits undefined when the last binding is removed", async () => {
    const onChange = vi.fn();
    render(<EnvironmentVariablesEditor value={{ FOO: { type: "plain", value: "x" } }} secrets={secrets} onChange={onChange} onCreateSecret={async () => secrets[0]} />);
    const removeButton = container.querySelector<HTMLButtonElement>('button[aria-label^="Remove"]')!;
    removeButton.click();
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it("disables inputs in read-only mode", () => {
    render(
      <EnvironmentVariablesEditor
        value={{ FOO: { type: "plain", value: "x" } }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
        disabled
      />,
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Variable name"]')!.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!.disabled).toBe(true);
  });

  it("renders name warnings as a row spanning the name and value columns", () => {
    render(
      <EnvironmentVariablesEditor
        value={{ PAPERCLIP_PAGE_BASE_URL: { type: "plain", value: "https://pages.paperclip.ing" } }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );

    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable name"]')!;
    const warning = [...container.querySelectorAll<HTMLParagraphElement>("p")].find((node) =>
      node.textContent?.includes("Reserved prefix"),
    );

    expect(warning, "reserved-prefix warning should render").toBeTruthy();
    expect(nameInput.getAttribute("aria-describedby")).toBe(warning!.id);
    expect(warning!.parentElement?.contains(nameInput), "warning should stay in the row grid").toBe(true);
    expect(warning!.parentElement).not.toBe(nameInput.parentElement);
    expect(warning!.className).toContain("col-span-2");
    expect(warning!.className).toContain("@[40rem]/env:row-start-2");
  });

  it("bulk-imports a dotenv paste into an empty name field", async () => {
    const onChange = vi.fn();
    render(<EnvironmentVariablesEditor value={{}} secrets={secrets} onChange={onChange} onCreateSecret={async () => secrets[0]} />);
    // Add an empty row to paste into.
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();
    const nameInput = nameInputs()[0]!;
    const clipboardData = { getData: () => "A=1\nB=2\nC=3" } as unknown as DataTransfer;
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", { value: clipboardData });
    nameInput.dispatchEvent(pasteEvent);
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({
      A: { type: "plain", value: "1" },
      B: { type: "plain", value: "2" },
      C: { type: "plain", value: "3" },
    });
  });

  it("bulk-imports dotenv updates without mutating the committed row baseline", async () => {
    render(
      <EnvironmentVariablesEditor
        value={{ A: { type: "plain", value: "old" } }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    const addButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Add variable"),
    )!;
    addButton.click();
    await flush();

    const targetNameInput = nameInputs().at(-1)!;
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { getData: () => "A=new" } as unknown as DataTransfer,
    });
    targetNameInput.dispatchEvent(pasteEvent);
    await flush();

    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    const valueCell = valueInput.closest<HTMLDivElement>(".relative.flex");
    expect(valueInput.value).toBe("new");
    expect(valueCell?.className).toContain("border-warning/70");
  });

  it("auto-detects a sensitive value and offers a value-preserving Store-as-secret popover", async () => {
    // A sensitive KEY (matches the shared regex) surfaces the ShieldAlert
    // affordance and auto-masks the value input (§6.6).
    render(
      <EnvironmentVariablesEditor
        value={{ STRIPE_API_KEY: { type: "plain", value: "supersecretvalue" } }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    expect(valueInput.type).toBe("password"); // auto-masked
    const storeButton = container.querySelector<HTMLButtonElement>('button[title^="This value looks sensitive"]');
    expect(storeButton, "sensitive Store-as-secret affordance should render").toBeTruthy();
    storeButton!.click();
    await flush();
    // The store popover carries the typed value forward (not discarded).
    expect(document.body.textContent).toContain("Store value as secret");
    const secretValueField = document.querySelector<HTMLInputElement>('input[aria-label="Secret value"]');
    expect(secretValueField?.value).toBe("supersecretvalue");
  });

  it("keeps the create-secret popover open when focus returns to a control inside the value cell (§6.4, PAP-12492)", async () => {
    // Regression for the *fragile* part of the picker → create transition.
    // The picker's combobox and the anchored create popover share the value
    // cell as their anchor. When the picker tears down, Radix returns focus to
    // the combobox trigger *inside* that anchor — and because the anchor sits
    // outside the create popover's content, Radix reads that focus-return as a
    // `focusOutside` and dismisses the just-opened create popover. The picker's
    // close animation can delay that focus-return past the `setTimeout(0)` open
    // defer, so a timing-based fix is not enough; the popover must survive an
    // in-anchor focus-return whenever it lands. jsdom does not reproduce the
    // animation-delayed focus-return on its own, so we drive it explicitly:
    // open the create popover, then fire a late `focusin` on an in-anchor
    // control and assert the popover is still open.
    render(
      <EnvironmentVariablesEditor
        value={{ GH: { type: "secret_ref", secretId: "s1", version: 2 } }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    const combobox = container.querySelector<HTMLElement>('[role="combobox"]')!;
    combobox.focus();
    await flush();
    const createItem = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) =>
      el.textContent?.includes("Create"),
    );
    expect(createItem, "create item should be present in the open picker").toBeTruthy();
    createItem!.click();
    await flush();
    expect(document.body.textContent, "create-secret popover should open").toContain("Create secret");

    expect(
      document.querySelector('input[aria-label="Secret name"]'),
      "create-secret name field should render",
    ).toBeTruthy();

    // Simulate the picker's animation-delayed focus-return landing on a control
    // that lives inside the value cell (the source-switch trigger is a stable
    // in-anchor target that doesn't reopen the picker). Moving focus fires a
    // blur off the create popover's content (flipping Radix's "focus inside"
    // flag) and then a focusin on the in-anchor control — exactly the sequence
    // Radix reads as a `focusOutside`. Without the guard this dismisses the
    // create popover; with it, the popover survives.
    const sourceButton = container.querySelector<HTMLElement>('button[aria-label="Value source"]')!;
    expect(sourceButton, "in-anchor Value source control should exist").toBeTruthy();
    sourceButton.focus();
    await flush();

    expect(
      document.body.textContent,
      "create-secret popover must survive the in-anchor focus-return",
    ).toContain("Create secret");
    expect(
      document.querySelector('input[aria-label="Secret name"]'),
      "create-secret name field should still render",
    ).toBeTruthy();
  });

  it("opens the store-as-secret popover from the ⋯ overflow menu (PAP-12477)", async () => {
    // Regression: the ⋯ overflow → "Store as secret…" item is the same nested
    // shape as the picker's + Create item — a DropdownMenu whose onSelect opens
    // the row's anchored Popover. The menu closing returns focus to its trigger
    // (which lives outside the Popover), which must not land as a focusOutside
    // that dismisses the just-opened popover. A non-sensitive text row surfaces
    // the ⋯ menu (the sensitive-value inline button is a separate path).
    render(
      <EnvironmentVariablesEditor
        value={{ API_BASE_URL: { type: "plain", value: "https://example.com" } }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    // The value is non-sensitive, so no inline Store-as-secret button — only ⋯.
    expect(container.querySelector('button[title^="This value looks sensitive"]')).toBeNull();
    const overflow = container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    expect(overflow, "⋯ overflow menu should render for a non-sensitive text row").toBeTruthy();
    pointerClick(overflow!);
    await flush();
    const storeItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Store as secret"),
    );
    expect(storeItem, "Store as secret… menu item should be present").toBeTruthy();
    pointerClick(storeItem!);
    await flush();
    // The store popover is open (heading rendered) and stays open — it must not
    // be dismissed by the menu's focus-return.
    expect(document.body.textContent, "store-as-secret popover should open").toContain(
      "Store value as secret",
    );
    expect(
      document.querySelector('input[aria-label="Secret value"]'),
      "store-as-secret value field should render",
    ).toBeTruthy();
  });

  it("opens the store popover from the source dropdown Text→Company secret (with a value) and keeps it open (PAP-12478)", () => {
    // Regression: switching a *non-empty* Text row to "Company secret" via the
    // in-field Value source dropdown must open the anchored store-as-secret
    // popover (§6.3) — value preserved, not discarded. This is the same nested
    // DropdownMenu→Popover open-while-closing race as the ⋯ and picker paths
    // (PAP-12476/12477): opening the popover synchronously inside the menu-item's
    // onSelect lets the menu's focus-return dismiss it in the same tick. With a
    // *synchronous* open this assertion fails; with the deferred open it passes.
    vi.useFakeTimers();
    render(
      <EnvironmentVariablesEditor
        value={{ NODE_ENV: { type: "plain", value: "production" } }}
        secrets={secrets}
        onChange={() => {}}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    const sourceButton = container.querySelector<HTMLButtonElement>('button[aria-label="Value source"]');
    expect(sourceButton, "Value source dropdown should render").toBeTruthy();
    pointerClick(sourceButton!);
    settleFakeTimers();
    const secretItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Organization secret"),
    );
    expect(secretItem, "Organization secret menu item should be present").toBeTruthy();
    pointerClick(secretItem!);
    settleFakeTimers();
    // The store popover is open (heading rendered) and stays open — it must not
    // be dismissed by the menu's focus-return.
    expect(document.body.textContent, "store-as-secret popover should open").toContain(
      "Store value as secret",
    );
    // The current value is carried forward (masked), not discarded.
    const secretValueField = document.querySelector<HTMLInputElement>('input[aria-label="Secret value"]');
    expect(secretValueField, "store-as-secret value field should render").toBeTruthy();
    expect(secretValueField!.value).toBe("production");
  });

  it("lets the user dismiss the sensitive-value hint, unmasking the value and keeping it plain (§6.6)", async () => {
    const onChange = vi.fn();
    render(
      <EnvironmentVariablesEditor
        value={{ STRIPE_API_KEY: { type: "plain", value: "supersecretvalue" } }}
        secrets={secrets}
        onChange={onChange}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!;
    expect(valueInput.type).toBe("password"); // auto-masked while the hint shows

    const dismissButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss sensitive-value suggestion"]',
    );
    expect(dismissButton, "dismiss affordance should render alongside the hint").toBeTruthy();
    dismissButton!.click();
    await flush();

    // Hint + its dismiss control are gone, and the value is no longer masked.
    expect(
      container.querySelector('button[title^="This value looks sensitive"]'),
      "store-as-secret hint should be dismissed",
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Dismiss sensitive-value suggestion"]'),
    ).toBeNull();
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Variable value"]')!.type,
    ).toBe("text");

    // Dismissal is a local UI concern — the emitted plain value is unchanged.
    const lastEmit = onChange.mock.calls.at(-1)?.[0];
    if (lastEmit) {
      expect(lastEmit).toEqual({ STRIPE_API_KEY: { type: "plain", value: "supersecretvalue" } });
    }
  });

  it("lets slash-delimited secrets be browsed by folder and exposes full paths on hover", async () => {
    const cloudProviderKey = "/paperclip-cloud/prod/provider/aws-access-key-id";
    const cloudMigrationKey = "/paperclip-cloud/prod/migration/postgres-url";
    const onSelect = vi.fn();
    render(
      <SecretPicker
        secretId=""
        secrets={[
          makeSecret("provider-key", { name: cloudProviderKey, key: cloudProviderKey }),
          makeSecret("migration-key", { name: cloudMigrationKey, key: cloudMigrationKey }),
          makeSecret("plain-key", { name: "paperclip-page-aws-access-key-id", key: "paperclip-page-aws-access-key-id" }),
        ]}
        onSelect={onSelect}
        onCreateNew={() => {}}
        disablePortal
      />,
    );

    const combobox = container.querySelector<HTMLElement>('[role="combobox"]')!;
    combobox.focus();
    await flush();

    const itemByText = (text: string) =>
      [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) =>
        el.textContent?.includes(text),
      );
    const rowTitle = (item: HTMLElement | undefined) => item?.querySelector<HTMLElement>("[title]")?.getAttribute("title");

    expect(rowTitle(itemByText("paperclip-cloud"))).toBe("/paperclip-cloud");
    expect(rowTitle(itemByText("paperclip-page-aws-access-key-id"))).toBe(
      "paperclip-page-aws-access-key-id",
    );

    itemByText("paperclip-cloud")!.click();
    await flush();
    expect(rowTitle(itemByText("prod"))).toBe("/paperclip-cloud/prod");

    itemByText("prod")!.click();
    await flush();
    expect(rowTitle(itemByText("provider"))).toBe("/paperclip-cloud/prod/provider");
    expect(rowTitle(itemByText("migration"))).toBe("/paperclip-cloud/prod/migration");

    itemByText("provider")!.click();
    await flush();
    const leaf = itemByText("aws-access-key-id");
    expect(rowTitle(leaf)).toBe(cloudProviderKey);

    leaf!.click();
    await flush();
    expect(onSelect).toHaveBeenCalledWith("provider-key");
  });

  it("keeps secret search global while browsing starts at slash folders", async () => {
    const cloudMigrationKey = "/paperclip-cloud/prod/migration/postgres-url";
    render(
      <SecretPicker
        secretId=""
        secrets={[
          makeSecret("provider-key", {
            name: "/paperclip-cloud/prod/provider/aws-access-key-id",
            key: "/paperclip-cloud/prod/provider/aws-access-key-id",
          }),
          makeSecret("migration-key", { name: cloudMigrationKey, key: cloudMigrationKey }),
        ]}
        onSelect={() => {}}
        onCreateNew={() => {}}
        disablePortal
      />,
    );

    const combobox = container.querySelector<HTMLElement>('[role="combobox"]')!;
    combobox.focus();
    await flush();
    expect(document.body.textContent).toContain("paperclip-cloud");
    expect(document.body.textContent).not.toContain("postgres-url");

    const search = document.querySelector<HTMLInputElement>('input[placeholder="Search secrets…"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(search, "postgres");
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const match = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) =>
      el.textContent?.includes(cloudMigrationKey),
    );
    expect(match?.querySelector<HTMLElement>("[title]")?.getAttribute("title")).toBe(cloudMigrationKey);
  });

  it("lets plain-to-secret conversion reuse an existing secret on name collision", async () => {
    const existing = makeSecret("s-gh", { name: "gh_token", key: "gh_token", latestVersion: 2 });
    const onChange = vi.fn();
    const onRotateSecret = vi.fn(async (secretId: string, _value: string) => ({
      ...existing,
      id: secretId,
      latestVersion: 3,
    }));

    render(
      <EnvironmentVariablesEditor
        value={{ GH_TOKEN: { type: "plain", value: ["ghp", "0123456789abcdef0123456789abcdef"].join("_") } }}
        secrets={[existing]}
        onChange={onChange}
        onCreateSecret={async () => existing}
        onRotateSecret={onRotateSecret}
      />,
    );
    const storeButton = container.querySelector<HTMLButtonElement>('button[title^="This value looks sensitive"]')!;
    storeButton.click();
    await flush();

    const useExistingBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Use existing secret"),
    );
    const saveNewVersionBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Save as new version"),
    );
    expect(useExistingBtn, "Use existing secret action should render on collision").toBeTruthy();
    expect(saveNewVersionBtn, "Save as new version action should render on collision").toBeTruthy();

    useExistingBtn!.click();
    await flush();
    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({
      GH_TOKEN: { type: "secret_ref", secretId: "s-gh", version: "latest" },
    });
    expect(onRotateSecret).not.toHaveBeenCalled();
  });

  it("lets plain-to-secret conversion rotate an existing secret as a new version on name collision", async () => {
    const existing = makeSecret("s-gh", { name: "gh_token", key: "gh_token", latestVersion: 2 });
    const onChange = vi.fn();
    const onRotateSecret = vi.fn(async (secretId: string, _value: string) => ({
      ...existing,
      id: secretId,
      latestVersion: 3,
    }));

    const nextValue = ["ghp", "fedcba9876543210fedcba9876543210"].join("_");
    render(
      <EnvironmentVariablesEditor
        value={{ GH_TOKEN: { type: "plain", value: nextValue } }}
        secrets={[existing]}
        onChange={onChange}
        onCreateSecret={async () => existing}
        onRotateSecret={onRotateSecret}
      />,
    );
    const storeButton = container.querySelector<HTMLButtonElement>('button[title^="This value looks sensitive"]')!;
    storeButton.click();
    await flush();

    const rotateBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Save as new version"),
    )!;
    rotateBtn.click();
    await flush();
    expect(onRotateSecret).toHaveBeenCalledWith("s-gh", nextValue);
    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({
      GH_TOKEN: { type: "secret_ref", secretId: "s-gh", version: "latest" },
    });
  });

  it("disables reusing inactive (disabled or archived) secrets on name collision and explains why", async () => {
    for (const status of ["disabled", "archived"] as const) {
      const inactive = makeSecret(`s-gh-${status}`, { name: "gh_token", key: "gh_token", status, latestVersion: 2 });
      const onChange = vi.fn();
      const onRotateSecret = vi.fn(async () => inactive);

      render(
        <EnvironmentVariablesEditor
          value={{ GH_TOKEN: { type: "plain", value: ["ghp", "0123456789abcdef0123456789abcdef"].join("_") } }}
          secrets={[inactive]}
          onChange={onChange}
          onCreateSecret={async () => inactive}
          onRotateSecret={onRotateSecret}
        />,
      );
      const storeButton = container.querySelector<HTMLButtonElement>('button[title^="This value looks sensitive"]')!;
      storeButton.click();
      await flush();

      const useExistingBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.includes("Use existing secret"),
      );
      const saveNewVersionBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.includes("Save as new version"),
      );
      expect(useExistingBtn?.disabled, `Use existing secret must be disabled for ${status}`).toBe(true);
      expect(saveNewVersionBtn, `Save as new version must not render for ${status}`).toBeUndefined();
      expect(document.body.textContent).toContain(`it is ${status}`);
      expect(document.body.textContent?.toLowerCase()).toContain("re-enable");

      // Unmount before next iteration.
      root?.unmount();
      root = null;
    }
  });

  it("warns immediately, masks input, and blocks save when a secret token is pasted into Variable name", async () => {
    const onChange = vi.fn();
    const token = ["ghp", "0123456789abcdef0123456789abcdef"].join("_");
    render(
      <EnvironmentVariablesEditor
        value={{}}
        secrets={secrets}
        onChange={onChange}
        onCreateSecret={async () => secrets[0]}
      />,
    );
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();

    const nameInput = nameInputs()[0]!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(nameInput, token);
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    // Immediately surfaced without blur, masked, and raw token absent from unsaved banner.
    expect(container.textContent?.toLowerCase()).toMatch(/looks like a secret/);
    expect(nameInput.type).toBe("password");
    expect(container.textContent).not.toContain(token);
    expect(container.querySelector('button[aria-label="Remove variable"]')).toBeTruthy();
    expect(container.querySelector(`[aria-label*="${token}"], [title*="${token}"]`)).toBeNull();
    expect(saveButton().disabled).toBe(true);
  });

  it("returns a distinct blocked flush result and stops outer form submission when a secret-shaped token is pasted into Variable name", async () => {
    const onChange = vi.fn();
    const onFormSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    const editorRef = createRef<EnvironmentVariablesEditorHandle>();
    const token = ["ghp", "0123456789abcdef0123456789abcdef"].join("_");
    render(
      <form onSubmit={onFormSubmit}>
        <EnvironmentVariablesEditor
          ref={editorRef}
          value={{ EXISTING_OK: { type: "plain", value: "keep" } }}
          secrets={secrets}
          onChange={onChange}
          onCreateSecret={async () => secrets[0]}
        />
      </form>,
    );

    // Clean editor returns { status: "clean" } rather than "blocked".
    expect(editorRef.current?.flushPendingDraft()).toEqual({ status: "clean" });

    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();

    const nameInput = nameInputs().at(-1)!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(nameInput, token);
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const result = editorRef.current?.flushPendingDraft();
    expect(result?.status).toBe("blocked");
    expect(onChange).not.toHaveBeenCalled();

    // Native form submission must also be blocked so outer saves do not discard pending edits.
    const form = container.querySelector("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    expect(onFormSubmit).not.toHaveBeenCalled();
  });

  it("prefers an exact-case secret match over an earlier case-insensitive secret on collision", async () => {
    const upper = makeSecret("s-upper", { name: "GH_TOKEN", key: "gh_token_upper", latestVersion: 4 });
    const exact = makeSecret("s-exact", { name: "gh_token", key: "gh_token_exact", latestVersion: 1 });
    const onChange = vi.fn();
    const onRotateSecret = vi.fn(async (secretId: string, _value: string) => ({
      ...exact,
      id: secretId,
      latestVersion: 2,
    }));
    const tokenValue = ["ghp", "0123456789abcdef0123456789abcdef"].join("_");

    render(
      <EnvironmentVariablesEditor
        value={{ GH_TOKEN: { type: "plain", value: tokenValue } }}
        secrets={[upper, exact]}
        onChange={onChange}
        onCreateSecret={async () => exact}
        onRotateSecret={onRotateSecret}
      />,
    );
    const storeButton = container.querySelector<HTMLButtonElement>('button[title^="This value looks sensitive"]')!;
    storeButton.click();
    await flush();

    const rotateBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Save as new version"),
    )!;
    rotateBtn.click();
    await flush();
    expect(onRotateSecret).toHaveBeenCalledWith("s-exact", tokenValue);
    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({
      GH_TOKEN: { type: "secret_ref", secretId: "s-exact", version: "latest" },
    });
  });

  it("asks the user to choose when multiple case-insensitive secrets match with no exact match", async () => {
    const upper = makeSecret("s-upper", { name: "GH_TOKEN", key: "gh_token_upper", latestVersion: 4 });
    const mixed = makeSecret("s-mixed", { name: "Gh_Token", key: "gh_token_mixed", latestVersion: 2 });
    const onChange = vi.fn();
    const onRotateSecret = vi.fn(async (secretId: string, _value: string) => ({
      ...mixed,
      id: secretId,
      latestVersion: 3,
    }));
    const tokenValue = ["ghp", "0123456789abcdef0123456789abcdef"].join("_");

    render(
      <EnvironmentVariablesEditor
        value={{ GH_TOKEN: { type: "plain", value: tokenValue } }}
        secrets={[upper, mixed]}
        onChange={onChange}
        onCreateSecret={async () => mixed}
        onRotateSecret={onRotateSecret}
      />,
    );
    const storeButton = container.querySelector<HTMLButtonElement>('button[title^="This value looks sensitive"]')!;
    storeButton.click();
    await flush();

    // Before selecting one, neither action should target a secret blindly and Create/Store must be disabled.
    expect(document.body.textContent).toContain("Multiple secrets match");
    expect(
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.textContent?.includes("Use existing secret"),
      ),
    ).toBeUndefined();
    const storeSubmitBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Store & bind"),
    )!;
    expect(storeSubmitBtn.disabled).toBe(true);

    const mixedChoice = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Gh_Token"),
    )!;
    mixedChoice.click();
    await flush();

    const useExistingBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Use existing secret"),
    )!;
    useExistingBtn.click();
    await flush();
    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({
      GH_TOKEN: { type: "secret_ref", secretId: "s-mixed", version: "latest" },
    });
  });

  it("keeps SecretPopoverForm collision indexing linear across 300 secrets during typing and ambiguous choice selection", async () => {
    const SECRET_COUNT = 300;
    const MAX_NAME_READS = SECRET_COUNT * 2;
    let nameReads = 0;

    function makeCountedSecret(id: string, secretName: string, latestVersion = 1): CompanySecret {
      const base = makeSecret(id, { name: secretName, key: id, latestVersion });
      Object.defineProperty(base, "name", {
        enumerable: true,
        get() {
          nameReads += 1;
          if (nameReads > MAX_NAME_READS) {
            throw new Error(`Runaway SecretPopoverForm secret scan: ${nameReads} > ${MAX_NAME_READS}`);
          }
          return secretName;
        },
      });
      return base;
    }

    const largeSecrets: CompanySecret[] = [];
    for (let i = 0; i < SECRET_COUNT - 4; i += 1) {
      largeSecrets.push(makeCountedSecret(`s-bulk-${i}`, `service_secret_${i}`));
    }
    largeSecrets.push(
      makeCountedSecret("s-exact-upper", "EXACT_KEY", 3),
      makeCountedSecret("s-exact-lower", "exact_key", 1),
      makeCountedSecret("s-ambig-1", "AMBIG_KEY", 2),
      makeCountedSecret("s-ambig-2", "Ambig_Key", 4),
    );

    const onSelectExisting = vi.fn();
    const onRotateExisting = vi.fn(async () => {});
    const tokenValue = ["ghp", "0123456789abcdef0123456789abcdef"].join("_");

    render(
      <Popover open>
        <PopoverContent>
          <SecretPopoverForm
            mode="store"
            initialName="exact_key"
            initialValue={tokenValue}
            existingSecrets={largeSecrets}
            onCancel={() => {}}
            onSubmit={async () => {}}
            onSelectExisting={onSelectExisting}
            onRotateExisting={onRotateExisting}
          />
        </PopoverContent>
      </Popover>,
    );
    await flush();

    // Exact match selected linearly without scanning multiple times.
    expect(document.body.textContent).toContain("exact_key already exists (v1)");
    const readsAfterInitialIndex = nameReads;
    expect(readsAfterInitialIndex).toBeLessThanOrEqual(SECRET_COUNT + 10);

    // Typing keystrokes into the Name field must hit the memoized Maps in O(1) without re-indexing all 300 secrets.
    const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Secret name"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const nextName of ["a", "am", "amb", "ambig_key"]) {
      setter.call(nameInput, nextName);
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    }

    expect(document.body.textContent).toContain("Multiple secrets match");
    const ambigChoice = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Ambig_Key"),
    )!;
    ambigChoice.click();
    await flush();

    const useExistingBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Use existing secret"),
    )!;
    useExistingBtn.click();
    await flush();

    expect(onSelectExisting).toHaveBeenCalledTimes(1);
    expect(onSelectExisting.mock.calls[0]?.[0]?.id).toBe("s-ambig-2");
    // Extra reads across 4 keystrokes + choice selection must be O(1), not O(SECRET_COUNT).
    expect(nameReads - readsAfterInitialIndex).toBeLessThan(20);
  });

  it("auto-fills KEY with the selected secret name when KEY is empty or whitespace-only", async () => {
    const onChange = vi.fn();
    const youtubeSecret = makeSecret("s-yt", { name: "YOUTUBE_PROXY_URL", key: "youtube_proxy_url" });
    const githubSecret = makeSecret("s-gh", { name: "github-token", key: "github-token" });
    render(
      <EnvironmentVariablesEditor
        value={{}}
        secrets={[youtubeSecret, githubSecret]}
        onChange={onChange}
        onCreateSecret={async () => youtubeSecret}
        startWithEmptyRow
      />,
    );

    // Switch row 1 from Text to Organization secret while KEY is empty.
    const sourceButton = container.querySelector<HTMLButtonElement>('button[aria-label="Value source"]')!;
    pointerClick(sourceButton);
    await flush();
    const secretSourceItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Organization secret"),
    )!;
    pointerClick(secretSourceItem);
    await flush();

    // Pick YOUTUBE_PROXY_URL from the secret combobox.
    const combobox = container.querySelector<HTMLElement>('[role="combobox"]')!;
    combobox.focus();
    await flush();
    const ytOption = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) =>
      el.textContent?.includes("YOUTUBE_PROXY_URL"),
    )!;
    ytOption.click();
    await flush();

    expect(nameInputs()[0]!.value).toBe("YOUTUBE_PROXY_URL");

    // Add a second row, type whitespace-only into KEY, switch to Organization secret, and select github-token.
    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();
    const secondNameInput = nameInputs()[1]!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(secondNameInput, "   ");
    secondNameInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const secondSourceButton = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Value source"]')[1]!;
    pointerClick(secondSourceButton);
    await flush();
    const secretSourceItem2 = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Organization secret"),
    )!;
    pointerClick(secretSourceItem2);
    await flush();

    const secondCombobox = container.querySelectorAll<HTMLElement>('[role="combobox"]')[1]!;
    secondCombobox.focus();
    await flush();
    const ghOption = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) =>
      el.textContent?.includes("github-token"),
    )!;
    ghOption.click();
    await flush();

    expect(nameInputs()[1]!.value).toBe("GITHUB_TOKEN");

    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({
      YOUTUBE_PROXY_URL: { type: "secret_ref", secretId: "s-yt", version: "latest" },
      GITHUB_TOKEN: { type: "secret_ref", secretId: "s-gh", version: "latest" },
    });
  });

  it("preserves a non-empty KEY when selecting or changing a secret", async () => {
    const onChange = vi.fn();
    const youtubeSecret = makeSecret("s-yt", { name: "YOUTUBE_PROXY_URL", key: "youtube_proxy_url" });
    const githubSecret = makeSecret("s-gh", { name: "GITHUB_TOKEN", key: "github_token" });
    render(
      <EnvironmentVariablesEditor
        value={{ CUSTOM_PROXY: { type: "secret_ref", secretId: "s-yt", version: "latest" } }}
        secrets={[youtubeSecret, githubSecret]}
        onChange={onChange}
        onCreateSecret={async () => youtubeSecret}
      />,
    );

    const combobox = container.querySelector<HTMLElement>('[role="combobox"]')!;
    combobox.focus();
    await flush();
    const ghOption = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) =>
      el.textContent?.includes("GITHUB_TOKEN"),
    )!;
    ghOption.click();
    await flush();

    expect(nameInputs()[0]!.value).toBe("CUSTOM_PROXY");
    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({
      CUSTOM_PROXY: { type: "secret_ref", secretId: "s-gh", version: "latest" },
    });
  });

  it("auto-fills empty KEY when creating a secret inline, and preserves non-empty KEY", async () => {
    const onChange = vi.fn();
    const createdSecret = makeSecret("s-new", { name: "youtube_proxy_url", key: "youtube_proxy_url" });
    const createdSecret2 = makeSecret("s-new-2", { name: "other_secret", key: "other_secret" });
    const onCreateSecret = vi
      .fn<(name: string, value: string) => Promise<CompanySecret>>()
      .mockResolvedValueOnce(createdSecret)
      .mockResolvedValueOnce(createdSecret2);

    render(
      <EnvironmentVariablesEditor
        value={{}}
        secrets={[]}
        onChange={onChange}
        onCreateSecret={onCreateSecret}
        startWithEmptyRow
      />,
    );

    const sourceButton = container.querySelector<HTMLButtonElement>('button[aria-label="Value source"]')!;
    pointerClick(sourceButton);
    await flush();
    const secretSourceItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Organization secret"),
    )!;
    pointerClick(secretSourceItem);
    await flush();

    const combobox = container.querySelector<HTMLElement>('[role="combobox"]')!;
    combobox.focus();
    await flush();
    const createItem = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) =>
      el.textContent?.includes("Create"),
    )!;
    createItem.click();
    await flush();

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const secretNameInput = document.querySelector<HTMLInputElement>('input[aria-label="Secret name"]')!;
    const secretValueInput = document.querySelector<HTMLInputElement>('input[aria-label="Secret value"]')!;
    setter.call(secretNameInput, "youtube_proxy_url");
    secretNameInput.dispatchEvent(new Event("input", { bubbles: true }));
    setter.call(secretValueInput, "http://proxy.internal:8080");
    secretValueInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const createSubmit = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Create & bind"),
    )!;
    createSubmit.click();
    await flush();

    expect(onCreateSecret).toHaveBeenCalledWith("youtube_proxy_url", "http://proxy.internal:8080");
    expect(nameInputs()[0]!.value).toBe("YOUTUBE_PROXY_URL");

    // Creating another secret inline on a row that already has a non-empty KEY keeps that KEY.
    combobox.blur();
    combobox.focus();
    await flush();
    const createItem2 = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) =>
      el.textContent?.includes("Create"),
    )!;
    createItem2.click();
    await flush();

    const secretNameInput2 = document.querySelector<HTMLInputElement>('input[aria-label="Secret name"]')!;
    const secretValueInput2 = document.querySelector<HTMLInputElement>('input[aria-label="Secret value"]')!;
    setter.call(secretNameInput2, "other_secret");
    secretNameInput2.dispatchEvent(new Event("input", { bubbles: true }));
    setter.call(secretValueInput2, "other-value");
    secretValueInput2.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    const createSubmit2 = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Create & bind"),
    )!;
    createSubmit2.click();
    await flush();

    expect(nameInputs()[0]!.value).toBe("YOUTUBE_PROXY_URL");

    saveButton().click();
    await flush();
    expect(onChange).toHaveBeenLastCalledWith({
      YOUTUBE_PROXY_URL: { type: "secret_ref", secretId: "s-new-2", version: "latest" },
    });
  });

  it("skips auto-fill when the suggested KEY already exists on another row, preserving the existing binding", async () => {
    const onChange = vi.fn();
    const existingSecret = makeSecret("s-existing", { name: "GITHUB_TOKEN", key: "github_token" });
    const collidingSecret = makeSecret("s-colliding", { name: "github-token", key: "github-token" });
    render(
      <EnvironmentVariablesEditor
        value={{ GITHUB_TOKEN: { type: "secret_ref", secretId: "s-existing", version: "latest" } }}
        secrets={[existingSecret, collidingSecret]}
        onChange={onChange}
        onCreateSecret={async () => collidingSecret}
      />,
    );

    const addButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add variable"))!;
    addButton.click();
    await flush();

    const secondSourceButton = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Value source"]')[1]!;
    pointerClick(secondSourceButton);
    await flush();
    const secretSourceItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Organization secret"),
    )!;
    pointerClick(secretSourceItem);
    await flush();

    const secondCombobox = container.querySelectorAll<HTMLElement>('[role="combobox"]')[1]!;
    secondCombobox.focus();
    await flush();
    const collidingOption = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find(
      (el) => el.textContent?.trim() === "github-token",
    )!;
    collidingOption.click();
    await flush();

    // Row 2 KEY stays blank instead of creating a duplicate GITHUB_TOKEN that would overwrite row 1.
    expect(nameInputs()[0]!.value).toBe("GITHUB_TOKEN");
    expect(nameInputs()[1]!.value).toBe("");
    // Existing binding is untouched; no unsaved overwrite was introduced.
    expect(onChange).not.toHaveBeenCalled();
  });

  it("skips auto-fill when the selected secret normalizes to an invalid env var name (leading digit)", async () => {
    const onChange = vi.fn();
    const numericSecret = makeSecret("s-num", { name: "123-token", key: "123-token" });
    render(
      <EnvironmentVariablesEditor
        value={{}}
        secrets={[numericSecret]}
        onChange={onChange}
        onCreateSecret={async () => numericSecret}
        startWithEmptyRow
      />,
    );

    const sourceButton = container.querySelector<HTMLButtonElement>('button[aria-label="Value source"]')!;
    pointerClick(sourceButton);
    await flush();
    const secretSourceItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes("Organization secret"),
    )!;
    pointerClick(secretSourceItem);
    await flush();

    const combobox = container.querySelector<HTMLElement>('[role="combobox"]')!;
    combobox.focus();
    await flush();
    const numericOption = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((el) =>
      el.textContent?.includes("123-token"),
    )!;
    numericOption.click();
    await flush();

    expect(nameInputs()[0]!.value).toBe("");
  });
});

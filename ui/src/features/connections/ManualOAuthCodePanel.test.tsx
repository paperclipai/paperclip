// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualOAuthCodePanel } from "./ManualOAuthCodePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ManualOAuthCodePanel", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;
  });

  function renderPanel(props: Partial<Parameters<typeof ManualOAuthCodePanel>[0]> = {}) {
    const onSubmit = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <ManualOAuthCodePanel
          state="active-state-1"
          submitting={false}
          error={null}
          onSubmit={onSubmit}
          {...props}
        />,
      );
    });
    return { container, onSubmit };
  }

  it("expands, validates mismatched state locally, and submits valid code or callback URL", () => {
    const { container: el, onSubmit } = renderPanel();
    const trigger = el.querySelector("button")!;
    expect(trigger.textContent).toContain("Have an authorization code or callback URL?");
    act(() => {
      trigger.click();
    });

    const input = el.querySelector<HTMLInputElement>("#manual-oauth-code-input")!;
    const form = el.querySelector("form")!;

    // Mismatched state is caught before hitting the server.
    act(() => {
      setInputValue(input, "http://localhost:3100/api/tools/oauth/callback?code=c1&state=wrong");
    });
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("different sign-in attempt");

    // Raw code submits cleanly.
    act(() => {
      setInputValue(input, "raw-auth-code-999");
    });
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).toHaveBeenCalledWith("raw-auth-code-999");
  });
});

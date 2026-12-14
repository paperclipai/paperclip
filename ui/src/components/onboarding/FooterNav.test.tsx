// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FooterNav } from "./FooterNav";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

async function mount(element: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(element));
  return host;
}

function skipButton(host: HTMLElement) {
  return [...host.querySelectorAll("button")].find(button => button.textContent === "Skip for now");
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("FooterNav skip", () => {
  it("has no skip without a handler", async () => {
    const host = await mount(<FooterNav primaryLabel="Next" onPrimary={() => {}} />);
    expect(skipButton(host)).toBeUndefined();
  });

  it("calls the handler when skip is chosen", async () => {
    const onSkip = vi.fn();
    const host = await mount(<FooterNav primaryLabel="Next" onPrimary={() => {}} onSkip={onSkip} />);
    const skip = skipButton(host);
    expect(skip).toBeTruthy();
    await act(async () => skip!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onSkip).toHaveBeenCalledOnce();
  });

  it("disables skip while the step is loading", async () => {
    const host = await mount(<FooterNav primaryLabel="Next" onPrimary={() => {}} onSkip={() => {}} loading />);
    expect(skipButton(host)?.disabled).toBe(true);
  });
});

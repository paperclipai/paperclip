// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TaskInterruptionPresentation } from "@paperclipai/shared";
import { ExecutionBlockerNotice } from "./ExecutionBlockerNotice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const failed: TaskInterruptionPresentation = { intentId: null, responsibility: "system", state: "failed",
  canRetry: true, nextRetryAt: null, userAction: null, observedRunId: "run", sourceRunIds: ["run"] };

describe("saved message copy on a failed attempt", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const render = (presentation: TaskInterruptionPresentation) =>
    act(async () => root.render(<ExecutionBlockerNotice presentation={presentation} canRetry onRetry={() => {}} />));

  it("does not say a message is saved when the attempt carried none", async () => {
    await render(failed);
    expect(container.textContent).toContain("Couldn’t finish this attempt.");
    expect(container.textContent).not.toContain("Your message is saved.");
    expect(container.querySelector('[data-testid="task-execution-retry"]')).not.toBeNull();
  });

  it("says so when the attempt carried a saved message", async () => {
    await render({ ...failed, hasSavedInput: true });
    expect(container.textContent).toContain("Couldn’t finish this attempt. Your message is saved.");
  });

  it("applies the same rule while a budget stop holds the attempt", async () => {
    const budget = { ...failed, responsibility: "user", state: "waiting_for_user", userAction: "budget", canRetry: false } as const;
    await render(budget);
    expect(container.textContent).toContain("Couldn’t finish this attempt. It is waiting for the budget to allow new work.");
    expect(container.textContent).not.toContain("Your message is saved.");
    await render({ ...budget, hasSavedInput: true });
    expect(container.textContent).toContain("Couldn’t finish this attempt. Your message is saved. It is waiting for the budget");
  });
});

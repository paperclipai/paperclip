// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceGeneralSettings } from "./InstanceGeneralSettings";

const getGeneralMock = vi.hoisted(() => vi.fn());
const updateGeneralMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getGeneral: () => getGeneralMock(),
    updateGeneral: (patch: unknown) => updateGeneralMock(patch),
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: { get: () => Promise.resolve({ status: "ok", hiddenSettings: [] }) },
}));

vi.mock("@/hooks/useSignOut", () => ({
  useSignOut: () => ({ isPending: false, reset: vi.fn(), mutate: vi.fn(), error: null }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

const baseSettings = {
  censorUsernameInLogs: false,
  feedbackDataSharingPreference: "prompt",
  backupRetention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
};

describe("InstanceGeneralSettings wake hold", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    updateGeneralMock.mockResolvedValue({});
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function render(settings: Record<string, unknown>) {
    getGeneralMock.mockResolvedValue({ ...baseSettings, ...settings });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceGeneralSettings embedded />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();
  }

  const toggle = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  const minutes = () => container.querySelector<HTMLInputElement>('[aria-label="Wake hold minutes"]')!;

  async function blurWith(value: string) {
    const input = minutes();
    input.value = value;
    await act(async () => {
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await flushReact();
  }

  it("shows both holds on and the default hold time when the settings leave them out", async () => {
    await render({});
    expect(container.textContent).toContain("Wake hold");
    expect(toggle("Toggle background wake hold").getAttribute("aria-checked")).toBe("true");
    expect(toggle("Toggle comment wake hold").getAttribute("aria-checked")).toBe("true");
    expect(minutes().value).toBe("5");
    expect(minutes().min).toBe("1");
    expect(minutes().max).toBe("60");
  });

  it("shows the saved settings", async () => {
    await render({ holdBackgroundWakes: false, holdCommentWakes: false, wakeHoldMinutes: 12 });
    expect(toggle("Toggle background wake hold").getAttribute("aria-checked")).toBe("false");
    expect(toggle("Toggle comment wake hold").getAttribute("aria-checked")).toBe("false");
    expect(minutes().value).toBe("12");
  });

  it.each([
    ["Toggle background wake hold", { holdBackgroundWakes: true }, { holdBackgroundWakes: false }],
    ["Toggle background wake hold", { holdBackgroundWakes: false }, { holdBackgroundWakes: true }],
    ["Toggle comment wake hold", { holdCommentWakes: true }, { holdCommentWakes: false }],
    ["Toggle comment wake hold", { holdCommentWakes: false }, { holdCommentWakes: true }],
  ])("%s sends the opposite of %o", async (label, saved, patch) => {
    await render(saved);
    await act(async () => toggle(label).click());
    await flushReact();
    expect(updateGeneralMock).toHaveBeenCalledWith(patch);
  });

  it("saves a new hold time on blur", async () => {
    await render({ wakeHoldMinutes: 5 });
    await blurWith("15");
    expect(updateGeneralMock).toHaveBeenCalledWith({ wakeHoldMinutes: 15 });
  });

  it("puts the saved hold time back when the save fails", async () => {
    await render({ wakeHoldMinutes: 5 });
    updateGeneralMock.mockRejectedValueOnce(new Error("Save failed"));
    await blurWith("15");
    expect(updateGeneralMock).toHaveBeenCalledWith({ wakeHoldMinutes: 15 });
    expect(container.textContent).toContain("Save failed");
    expect(minutes().value).toBe("5");
  });

  it.each([["0"], ["61"], ["2.5"], ["abc"], ["5"]])("does not save %s and puts the saved value back", async (value) => {
    await render({ wakeHoldMinutes: 5 });
    await blurWith(value);
    expect(updateGeneralMock).not.toHaveBeenCalled();
    expect(minutes().value).toBe("5");
  });

  it.each([["1"], ["60"]])("saves the bound %s", async (value) => {
    await render({ wakeHoldMinutes: 5 });
    await blurWith(value);
    expect(updateGeneralMock).toHaveBeenCalledWith({ wakeHoldMinutes: Number(value) });
  });
});

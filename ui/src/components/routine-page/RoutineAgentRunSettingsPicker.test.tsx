// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, IssueAssigneeAdapterOverrides } from "@paperclipai/shared";
import { RoutineAgentRunSettingsPicker } from "./RoutineAgentRunSettingsPicker";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const codexAgent = {
  id: "agent-codex",
  companyId: "company-1",
  name: "CodexCoder",
  role: "engineer",
  adapterType: "codex_local",
  adapterConfig: { model: "gpt-5.3-codex" },
  runtimeConfig: {},
} as unknown as Agent;

const modelOptions = [
  { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
  { id: "gpt-5.4", label: "GPT-5.4" },
];

describe("RoutineAgentRunSettingsPicker", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let client: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("preserves a newly chosen model when effort changes before parent props refresh", async () => {
    const onChange = vi.fn();
    const initialOverrides: IssueAssigneeAdapterOverrides = {
      adapterConfig: { model: "gpt-5.3-codex" },
    };

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <RoutineAgentRunSettingsPicker
            companyId="company-1"
            agents={[codexAgent]}
            assigneeAgentId={codexAgent.id}
            overrides={initialOverrides}
            onChange={onChange}
            modelOptionsOverride={modelOptions}
            initialOpen
            initialView="models"
          />
        </QueryClientProvider>,
      );
    });

    const gpt54Option = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="option"]'))
      .find((btn) => btn.textContent?.includes("gpt-5.4"));
    expect(gpt54Option).toBeTruthy();

    await act(async () => {
      gpt54Option!.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({
      assigneeAgentId: codexAgent.id,
      assigneeAdapterOverrides: {
        adapterConfig: { model: "gpt-5.4" },
      },
    });

    // Parent props still hold the old overrides; change effort immediately.
    const range = document.body.querySelector<HTMLInputElement>('input[type="range"]#composer-run-effort');
    expect(range).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(range!, "3");
      range!.dispatchEvent(new Event("input", { bubbles: true }));
      range!.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledTimes(2);
    const secondCall = onChange.mock.calls[1]![0];
    expect(secondCall.assigneeAgentId).toBe(codexAgent.id);
    expect(secondCall.assigneeAdapterOverrides?.adapterConfig?.model).toBe("gpt-5.4");
    expect(secondCall.assigneeAdapterOverrides?.adapterConfig?.modelReasoningEffort).toBeTruthy();
  });

  it("disables open popover controls while saving so overlapping edits cannot fire", async () => {
    const onChange = vi.fn();
    const initialOverrides: IssueAssigneeAdapterOverrides = {
      adapterConfig: { model: "gpt-5.4", modelReasoningEffort: "high" },
    };

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <RoutineAgentRunSettingsPicker
            companyId="company-1"
            agents={[codexAgent]}
            assigneeAgentId={codexAgent.id}
            overrides={initialOverrides}
            onChange={onChange}
            disabled
            modelOptionsOverride={modelOptions}
            initialOpen
            initialView="settings"
          />
        </QueryClientProvider>,
      );
    });

    const chooseModelBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Choose exact model"]');
    const resetBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Reset to agent default"]');
    const range = document.body.querySelector<HTMLInputElement>('input[type="range"]#composer-run-effort');
    expect(chooseModelBtn?.disabled).toBe(true);
    expect(resetBtn?.disabled).toBe(true);
    expect(range?.disabled).toBe(true);

    await act(async () => {
      resetBtn!.click();
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});

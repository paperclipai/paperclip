// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeferredCommandPalette } from "./DeferredCommandPalette";
import { BoardDialogs } from "./BoardDialogs";
import { CloudTrialGate } from "./CloudTrialGate";
import type { CloudTrialInferenceStatusCompat } from "@/lib/cloud-trial-gate";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  commandPaletteMount: vi.fn(),
  callPaletteOnMounted: true,
  newIssueDialogMount: vi.fn(),
  cloudTrialModalMount: vi.fn(),
  setSidebarOpen: vi.fn(),
  isMobile: false,
  dialogState: {
    newIssueOpen: false,
    newProjectOpen: false,
    newGoalOpen: false,
    newAgentOpen: false,
  },
  cloudTrialStatus: {
    status: null as CloudTrialInferenceStatusCompat | null,
    gateReason: null as "exhausted" | "work_requires_model" | null,
    heldIssueIds: [] as string[],
    llmBlocked: false,
  },
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: mocks.isMobile,
    setSidebarOpen: mocks.setSidebarOpen,
  }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogState: () => mocks.dialogState,
  useDialogActions: () => ({
    closeNewIssue: vi.fn(),
    closeNewProject: vi.fn(),
    closeNewGoal: vi.fn(),
    closeNewAgent: vi.fn(),
  }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("@/hooks/useCloudTrialStatus", () => ({
  useCloudTrialStatus: () => mocks.cloudTrialStatus,
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({
    slots: [
      {
        id: "trial-gate-overlay",
        type: "trialGateOverlay",
        displayName: "Managed Trial Gate Overlay",
        exportName: "TrialGateOverlay",
        pluginId: "plugin-managed-trial",
        pluginKey: "example.managed-trial-provider",
        pluginDisplayName: "Managed Trial Provider",
        pluginVersion: "0.2.0",
      },
    ],
    isLoading: false,
    hasDiscoveryFailure: false,
    errorMessage: null,
  }),
  PluginSlotMount: ({
    componentProps,
  }: {
    componentProps?: { trialGateOverlay?: { open?: boolean } };
  }) => {
    const open = Boolean(componentProps?.trialGateOverlay?.open);
    mocks.cloudTrialModalMount(open);
    return <div data-testid="lazy-cloud-trial-overlay" data-open={String(open)} />;
  },
}));

vi.mock("./CommandPalette", () => ({
  CommandPalette: ({ initialOpen, onMounted }: { initialOpen?: boolean; onMounted?: () => void }) => {
    mocks.commandPaletteMount(initialOpen);
    useEffect(() => {
      if (mocks.callPaletteOnMounted) onMounted?.();
    }, [onMounted]);
    return <div data-testid="lazy-command-palette" data-initial-open={String(Boolean(initialOpen))} />;
  },
}));

vi.mock("./NewIssueDialog", () => ({
  NewIssueDialog: () => {
    mocks.newIssueDialogMount();
    return <div data-testid="lazy-new-issue-dialog" />;
  },
}));

vi.mock("./GitHubStarPrompt", () => ({
  GitHubStarPrompt: () => null,
}));

describe("Deferred shell overlays", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.commandPaletteMount.mockClear();
    mocks.newIssueDialogMount.mockClear();
    mocks.cloudTrialModalMount.mockClear();
    mocks.setSidebarOpen.mockClear();
    mocks.callPaletteOnMounted = true;
    mocks.isMobile = false;
    mocks.dialogState = {
      newIssueOpen: false,
      newProjectOpen: false,
      newGoalOpen: false,
      newAgentOpen: false,
    };
    mocks.cloudTrialStatus = {
      status: null,
      gateReason: null,
      heldIssueIds: [],
      llmBlocked: false,
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("defers mounting CommandPalette until Cmd+K / Ctrl+K and opens it on trigger", async () => {
    await act(async () => {
      root.render(<DeferredCommandPalette />);
    });

    expect(mocks.commandPaletteMount).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="lazy-command-palette"]')).toBeNull();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() => {
      const palette = container.querySelector('[data-testid="lazy-command-palette"]');
      expect(palette).not.toBeNull();
      expect(palette?.getAttribute("data-initial-open")).toBe("true");
    });
    expect(mocks.commandPaletteMount).toHaveBeenCalledWith(true);
  });

  it("keeps preventing Ctrl+K until CommandPalette finishes mounting", async () => {
    mocks.callPaletteOnMounted = false;
    await act(async () => {
      root.render(<DeferredCommandPalette />);
    });

    const firstEvent = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(firstEvent);
    });
    expect(firstEvent.defaultPrevented).toBe(true);

    const secondEvent = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(secondEvent);
    });
    expect(secondEvent.defaultPrevented).toBe(true);
  });

  it("closes the mobile sidebar when Cmd+K activates DeferredCommandPalette on mobile", async () => {
    mocks.isMobile = true;
    await act(async () => {
      root.render(<DeferredCommandPalette />);
    });

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    });

    expect(mocks.setSidebarOpen).toHaveBeenCalledWith(false);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="lazy-command-palette"]')).not.toBeNull();
    });
  });

  it("defers mounting NewIssueDialog in BoardDialogs until newIssueOpen is true", async () => {
    await act(async () => {
      root.render(<BoardDialogs />);
    });

    expect(mocks.newIssueDialogMount).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="lazy-new-issue-dialog"]')).toBeNull();

    mocks.dialogState = { ...mocks.dialogState, newIssueOpen: true };
    await act(async () => {
      root.render(<BoardDialogs />);
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="lazy-new-issue-dialog"]')).not.toBeNull();
    });
    expect(mocks.newIssueDialogMount).toHaveBeenCalledTimes(1);
  });

  it("defers mounting trialGateOverlay plugin slot in CloudTrialGate until gated", async () => {
    await act(async () => {
      root.render(<CloudTrialGate />);
    });

    expect(mocks.cloudTrialModalMount).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="lazy-cloud-trial-overlay"]')).toBeNull();

    mocks.cloudTrialStatus = {
      status: {
        enabled: true,
        onboardingVariant: "free_inference_1",
        provider: "openrouter",
        status: "exhausted",
        gateReason: "exhausted",
        llmBlocked: true,
        heldIssueIds: [],
        heldIssues: [],
        limitUsdCents: 100,
        spentUsdCents: 100,
        remainingUsdCents: 0,
        defaultModel: "openrouter/openai/gpt-6-luna",
        canMigrate: true,
        trialAgentIds: ["agent-1"],
        trialAgents: [],
        blockedRun: null,
      },
      gateReason: "exhausted",
      heldIssueIds: [],
      llmBlocked: true,
    };

    await act(async () => {
      root.render(<CloudTrialGate />);
    });

    await vi.waitFor(() => {
      const overlay = container.querySelector('[data-testid="lazy-cloud-trial-overlay"]');
      expect(overlay).not.toBeNull();
      expect(overlay?.getAttribute("data-open")).toBe("true");
    });
    expect(mocks.cloudTrialModalMount).toHaveBeenCalledWith(true);
  });
});

// @vitest-environment jsdom

import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CloudTrialBlockedBanner } from "./CloudTrialBlockedBanner";
import { CloudTrialExhaustedModal } from "./CloudTrialExhaustedModal";
import {
  getCloudTrialGateReason,
  isCloudTrialLlmBlocked,
  isFreeInferenceOnboardingVariant,
  requestCloudTrialConnectModal,
  shouldSkipEarlyOnboardingSetupDraft,
  subscribeCloudTrialConnectModal,
  type CloudTrialInferenceStatusCompat,
} from "@/lib/cloud-trial-gate";

vi.mock("@/components/ai-connections/AiProviderSetup", () => ({
  AiProviderSetup: ({ onCancel }: { onCancel?: () => void }) => (
    <div data-testid="ai-provider-setup-mock">
      <button type="button" onClick={onCancel}>
        Cancel setup
      </button>
    </div>
  ),
}));

vi.mock("@/api/cloud-inference", () => ({
  cloudInferenceApi: {
    trackTelemetry: vi.fn().mockResolvedValue(undefined),
    migrate: vi.fn(),
  },
}));

const baseStatus: CloudTrialInferenceStatusCompat = {
  enabled: true,
  onboardingVariant: "free_inference_1",
  provider: "openrouter",
  status: "active",
  gateReason: "work_requires_model",
  llmBlocked: true,
  heldIssueIds: ["issue-1"],
  heldIssues: [
    {
      id: "issue-1",
      identifier: "ACME-2",
      title: "Draft Q3 launch memo",
      assigneeAgentId: "agent-1",
      heldAt: "2026-12-01T12:00:00Z",
    },
  ],
  limitUsdCents: 100,
  spentUsdCents: 12,
  remainingUsdCents: 88,
  defaultModel: "openrouter/openai/gpt-6-luna",
  canMigrate: true,
  trialAgentIds: ["agent-1"],
  trialAgents: [
    {
      id: "agent-1",
      name: "Nova",
      role: "ceo",
      title: "Chief of Staff",
    },
  ],
  blockedRun: null,
};

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (activeRoot) {
    flushSync(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  activeContainer?.remove();
  activeContainer = null;
  document.body.innerHTML = "";
});

function mount(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  activeContainer = document.createElement("div");
  document.body.appendChild(activeContainer);
  activeRoot = createRoot(activeContainer);
  flushSync(() => {
    activeRoot!.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  });
  return activeContainer;
}

describe("cloud-trial-gate helpers", () => {
  it("recognizes free_inference_1 and defaults unknown/missing to baseline", () => {
    expect(isFreeInferenceOnboardingVariant(baseStatus)).toBe(true);
    expect(isFreeInferenceOnboardingVariant({ ...baseStatus, onboardingVariant: "baseline" })).toBe(false);
    expect(isFreeInferenceOnboardingVariant(null)).toBe(false);
  });

  it("skips Step 3 early setup draft when free_inference_1 is active or variant is still pending", () => {
    expect(
      shouldSkipEarlyOnboardingSetupDraft({
        isFreeInferenceOnboarding: true,
        onboardingVariantPending: false,
      }),
    ).toBe(true);
    expect(
      shouldSkipEarlyOnboardingSetupDraft({
        isFreeInferenceOnboarding: false,
        onboardingVariantPending: true,
      }),
    ).toBe(true);
    expect(
      shouldSkipEarlyOnboardingSetupDraft({
        isFreeInferenceOnboarding: false,
        onboardingVariantPending: false,
      }),
    ).toBe(false);
  });

  it("derives gateReason and llmBlocked for both work_requires_model and exhausted", () => {
    expect(getCloudTrialGateReason(baseStatus)).toBe("work_requires_model");
    expect(isCloudTrialLlmBlocked(baseStatus)).toBe(true);

    const legacyExhausted = {
      ...baseStatus,
      status: "exhausted",
      gateReason: null,
      llmBlocked: false,
    } as CloudTrialInferenceStatusCompat;
    expect(getCloudTrialGateReason(legacyExhausted)).toBe("exhausted");
    expect(isCloudTrialLlmBlocked(legacyExhausted)).toBe(true);

    const activeUngated: CloudTrialInferenceStatusCompat = {
      ...baseStatus,
      gateReason: null,
      llmBlocked: false,
      heldIssueIds: [],
      heldIssues: [],
    };
    expect(getCloudTrialGateReason(activeUngated)).toBeNull();
    expect(isCloudTrialLlmBlocked(activeUngated)).toBe(false);
  });

  it("notifies connect-modal subscribers on requestCloudTrialConnectModal", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeCloudTrialConnectModal(listener);
    requestCloudTrialConnectModal();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    requestCloudTrialConnectModal();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("CloudTrialBlockedBanner", () => {
  it("renders work_requires_model copy with held subtask and calls onConnect", () => {
    const onConnect = vi.fn();
    const container = mount(
      <CloudTrialBlockedBanner
        gateReason="work_requires_model"
        heldIssues={baseStatus.heldIssues}
        onConnect={onConnect}
      />,
    );
    expect(container.textContent).toContain("Connect a model to run tasks and keep chatting");
    expect(container.textContent).toContain("ACME-2 (Draft Q3 launch memo)");
    const button = container.querySelector("button");
    expect(button?.textContent).toContain("Connect a model");
    button?.click();
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("renders exhausted copy and hides button for viewers", () => {
    const container = mount(
      <CloudTrialBlockedBanner
        gateReason="exhausted"
        canMigrate={false}
        onConnect={vi.fn()}
      />,
    );
    expect(container.textContent).toContain("Connect a model to keep chatting");
    expect(container.textContent).toContain("Ask a company administrator");
    expect(container.querySelector("button")).toBeNull();
  });
});

describe("CloudTrialExhaustedModal", () => {
  it("shows work_requires_model copy, held subtask pill, and allows dismissal", () => {
    const onOpenChange = vi.fn();
    mount(
      <CloudTrialExhaustedModal
        open
        companyId="company-1"
        status={baseStatus}
        required={false}
        onOpenChange={onOpenChange}
      />,
    );
    expect(document.body.textContent).toContain("Connect a model to run tasks");
    expect(document.body.textContent).toContain("ACME-2");
    expect(document.body.textContent).toContain("Draft Q3 launch memo");
    const cancelBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Cancel setup",
    );
    expect(cancelBtn).toBeTruthy();
    cancelBtn?.click();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows exhausted copy for quota exhaustion", () => {
    mount(
      <CloudTrialExhaustedModal
        open
        companyId="company-1"
        status={{
          ...baseStatus,
          status: "exhausted",
          gateReason: "exhausted",
          heldIssueIds: [],
          heldIssues: [],
        }}
        required={false}
      />,
    );
    expect(document.body.textContent).toContain("Connect a model to keep going");
  });

  it("does not claim held tasks started when migration resumed zero runs and zero issues", () => {
    mount(
      <CloudTrialExhaustedModal
        open
        companyId="company-1"
        status={baseStatus}
        required={false}
        initialPhase="done"
        initialResult={{
          migratedCount: 1,
          agents: [
            {
              agentId: "agent-1",
              name: "Nova",
              adapterType: "paperclip_runner",
              runnerProvider: "claude",
              model: "claude-sonnet-4-6",
            },
          ],
          resumedRunIds: [],
          resumedIssueId: null,
          resumedIssueIds: [],
        }}
      />,
    );
    expect(document.body.textContent).not.toContain("automatically started");
    expect(document.body.textContent).toContain("could not be started automatically");
  });
});

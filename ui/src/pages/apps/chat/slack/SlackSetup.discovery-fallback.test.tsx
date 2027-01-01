// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { SlackSetup } from "./SlackSetup";

const mockGetUiContributions = vi.hoisted(() => vi.fn());

vi.mock("@/api/plugins", () => ({
  pluginsApi: {
    listUiContributions: (...args: unknown[]) => mockGetUiContributions(...args),
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: {
    slackSetupOptions: vi.fn().mockResolvedValue({
      defaultMethod: "managed",
      managedAvailable: true,
      workspaces: [],
    }),
    update: vi.fn(),
  },
}));

vi.mock("./ManagedSlackSetup", () => ({
  ManagedSlackSetup: () => <div data-testid="legacy-managed-slack-setup">Legacy Managed Slack</div>,
}));

vi.mock("./OwnSlackAppSetup", () => ({
  OwnSlackAppSetup: () => <div data-testid="own-slack-app-setup">Own Slack App</div>,
}));

function makeManagedEndpoint(): ChatEndpoint {
  return {
    id: "7e8e41da-6db0-4d7d-9101-71d3a59f0668",
    companyId: "8b395da5-5593-58fb-8d9d-e2726a827b53",
    provider: "slack",
    assignedAgentId: "1cd0145a-6159-42b1-943c-33be025d2aec",
    assignedAgentName: "Codie",
    status: "verifying",
    setup: {
      step: "credentials",
      slackSetupMethod: "managed",
    },
  } as unknown as ChatEndpoint;
}

describe("SlackSetup real usePluginSlots discovery fallback", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("falls back to legacy ManagedSlackSetup after a 429 discovery failure exhausts retries", async () => {
    mockGetUiContributions.mockRejectedValue(new ApiError("Too Many Requests", 429, null));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SlackSetup
            endpoint={makeManagedEndpoint()}
            stage="credentials"
            disabled={false}
            autoStart
            reconnect={false}
            saveDetails={vi.fn(async () => {})}
            onSaved={vi.fn()}
            onBusy={vi.fn()}
            onManual={vi.fn(async () => {})}
            onContinue={vi.fn()}
            onSaveExit={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });

    // Wait for TanStack Query to settle the 429 failure with retry: false.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(mockGetUiContributions).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="legacy-managed-slack-setup"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Loading Slack");
  });
});

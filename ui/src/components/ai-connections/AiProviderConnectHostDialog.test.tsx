// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiConnectionBinding } from "@paperclipai/shared";
import {
  AI_PROVIDER_CONNECT_EVENT,
  AiProviderConnectHostDialog,
  type ConnectAiProviderEventDetail,
} from "./AiProviderConnectHostDialog";

let capturedSetupProps: {
  companyId?: string;
  initialAgentIds?: string[];
  submitLabel?: string;
  onComplete?: (binding: Exclude<AiConnectionBinding, { mode: "responsible_user" }>) => void;
  onCancel?: () => void;
} = {};

let setupMountCount = 0;

vi.mock("./AiProviderSetup", () => ({
  AiProviderSetup: (props: typeof capturedSetupProps) => {
    capturedSetupProps = props;
    const [mountNumber] = useState(() => ++setupMountCount);
    return (
      <div data-testid="mock-ai-provider-setup" data-mount-number={String(mountNumber)}>
        <button
          type="button"
          onClick={() =>
            props.onComplete?.({
              provider: "anthropic",
              method: "subscription",
              mode: "shared",
              connectionId: "conn-new-1",
              grantId: "grant-new-1",
            })
          }
        >
          Complete Setup
        </button>
      </div>
    );
  },
}));

describe("AiProviderConnectHostDialog", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    capturedSetupProps = {};
    setupMountCount = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  function renderDialog() {
    return act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AiProviderConnectHostDialog />
        </QueryClientProvider>,
      );
    });
  }

  it("opens on paperclip:connect-ai-provider, runs onConnected, and shows completion summary", async () => {
    await renderDialog();
    expect(document.body.querySelector("[data-testid='mock-ai-provider-setup']")).toBeNull();

    const onConnected = vi.fn(async () => ({
      title: "Agents updated",
      description: "2 agents switched to Anthropic.",
    }));
    const onClose = vi.fn();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            title: "Connect a model to keep going",
            description: "Your starter credit has been used up.",
            submitLabel: "Connect & update",
            agentIds: ["agent-1", "agent-2"],
            onConnected,
            onClose,
          },
        }),
      );
    });

    expect(document.body.textContent).toContain("Connect a model to keep going");
    expect(capturedSetupProps.companyId).toBe("company-1");
    expect(capturedSetupProps.initialAgentIds).toEqual(["agent-1", "agent-2"]);
    expect(capturedSetupProps.submitLabel).toBe("Connect & update");

    const completeBtn = document.body.querySelector("button") as HTMLButtonElement | null;
    const setupComplete = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Complete Setup"),
    );
    expect(completeBtn).not.toBeNull();
    expect(setupComplete).toBeDefined();

    await act(async () => {
      setupComplete!.click();
    });

    expect(onConnected).toHaveBeenCalledWith({
      provider: "anthropic",
      method: "subscription",
      mode: "shared",
      connectionId: "conn-new-1",
      grantId: "grant-new-1",
    });
    expect(document.body.textContent).toContain("Agents updated");
    expect(document.body.textContent).toContain("2 agents switched to Anthropic.");

    const doneBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Done",
    );
    expect(doneBtn).toBeDefined();
    await act(async () => {
      doneBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector("[data-testid='mock-ai-provider-setup']")).toBeNull();
  });

  it("shows retry state when onConnected throws and succeeds on retry", async () => {
    await renderDialog();

    let attempts = 0;
    const onConnected = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Temporary network error");
      }
      return { title: "Recovered" };
    });

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            onConnected,
          },
        }),
      );
    });

    const setupComplete = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Complete Setup"),
    );
    await act(async () => {
      setupComplete!.click();
    });

    expect(document.body.textContent).toContain("Could not finish updating agents");
    expect(document.body.textContent).toContain("Temporary network error");

    const retryBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Try again"),
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });

    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("Recovered");
  });

  it("remounts AiProviderSetup when a new paperclip:connect-ai-provider event arrives", async () => {
    await renderDialog();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            agentIds: ["agent-1"],
          },
        }),
      );
    });
    expect(
      document.body
        .querySelector("[data-testid='mock-ai-provider-setup']")
        ?.getAttribute("data-mount-number"),
    ).toBe("1");
    expect(capturedSetupProps.companyId).toBe("company-1");
    expect(capturedSetupProps.initialAgentIds).toEqual(["agent-1"]);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-2",
            agentIds: ["agent-2"],
          },
        }),
      );
    });
    expect(
      document.body
        .querySelector("[data-testid='mock-ai-provider-setup']")
        ?.getAttribute("data-mount-number"),
    ).toBe("2");
    expect(capturedSetupProps.companyId).toBe("company-2");
    expect(capturedSetupProps.initialAgentIds).toEqual(["agent-2"]);
  });

  it("ignores stale onComplete callbacks from an unmounted or replaced request", async () => {
    await renderDialog();

    const firstOnConnected = vi.fn(async () => ({ title: "Stale completion" }));
    const secondOnConnected = vi.fn(async () => ({ title: "Fresh completion" }));

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-1",
            title: "First request",
            onConnected: firstOnConnected,
          },
        }),
      );
    });
    const staleOnComplete = capturedSetupProps.onComplete;

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent<ConnectAiProviderEventDetail>(AI_PROVIDER_CONNECT_EVENT, {
          detail: {
            companyId: "company-2",
            title: "Second request",
            onConnected: secondOnConnected,
          },
        }),
      );
    });

    // Late save from the unmounted first form must be ignored and must not alter the second dialog.
    await act(async () => {
      staleOnComplete?.({
        provider: "openai",
        method: "api_key",
        mode: "shared",
        connectionId: "conn-stale",
        grantId: "grant-stale",
      });
    });

    expect(firstOnConnected).not.toHaveBeenCalled();
    expect(secondOnConnected).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Second request");
  });
});

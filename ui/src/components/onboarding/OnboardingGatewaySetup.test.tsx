// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingCloudProviderSetup } from "./OnboardingGatewaySetup";

let capturedProviderSetupProps: Record<string, unknown> = {};

vi.mock("@/hooks/useAzureFoundryEnabled", () => ({
  useAzureFoundryEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useAwsAgentcoreEnabled", () => ({
  useAwsAgentcoreEnabled: () => ({ enabled: false }),
}));

vi.mock("../ai-connections/AiProviderSetup", () => ({
  AiProviderSetup: (props: Record<string, unknown>) => {
    capturedProviderSetupProps = props;
    return <div data-testid="mock-ai-provider-setup" />;
  },
}));

describe("OnboardingCloudProviderSetup", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    capturedProviderSetupProps = {};
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it("renders only the 'Connect a model provider' heading and passes hideProviderHeading to AiProviderSetup", async () => {
    await act(async () => {
      root.render(
        <OnboardingCloudProviderSetup
          companyId="company-1"
          agentId="agent-1"
          environmentId="env-1"
          onComplete={vi.fn()}
        />,
      );
    });

    const trigger = container.querySelector("button") as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });

    const dialog = document.body.querySelector("[role='dialog']");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Connect a model provider");
    expect(dialog?.textContent).not.toContain("Connect a cloud or gateway model provider");
    expect(dialog?.textContent).not.toContain("Connect Amazon Bedrock");
    expect(capturedProviderSetupProps.advancedOnly).toBe(true);
    expect(capturedProviderSetupProps.hideProviderHeading).toBe(true);
  });
});

// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AwsConnectionSetup } from "@paperclipai/shared";

const setup = vi.hoisted(() => ({ current: null as AwsConnectionSetup | null }));
vi.mock("@/api/tools", () => ({ toolsApi: { getAwsSetup: async () => setup.current } }));
vi.mock("@/api/agentSetupProgress", () => ({ agentSetupProgressApi: {} }));
vi.mock("@/api/companies-query", () => ({
  useAccountIdentity: () => ({ userId: "user-1", settled: true, current: true, failed: false }),
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));

import { useAwsRoleSetupStep } from "./useAwsRoleSetupStep";

/** The AWS step as the connect flow shows it after Connect saved the role draft. */
function Harness({ selectMethod }: { selectMethod?: (methodKey: string) => void }) {
  const step = useAwsRoleSetupStep({
    appSlug: "aws", methodKey: "aws-role", reconnectConnectionId: null,
    resumeConnection: { id: "conn-1", status: "draft", config: { sourceTemplateKey: "aws", connectionMethodKey: "aws-role" } },
  });
  const rendered: ReactNode = step.renderStep({ testing: false, connect: () => undefined, selectMethod });
  return <>{rendered ?? <p data-testid="credential-form">Credential form</p>}</>;
}

describe("AWS role setup when this instance cannot use a role", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    setup.current = { available: false, reason: "has_port" };
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    queryClient.clear();
  });

  async function render(selectMethod?: (methodKey: string) => void) {
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><Harness selectMethod={selectMethod} /></QueryClientProvider>);
    });
    // Let the setup read resolve and re-render.
    await act(async () => { await Promise.resolve(); });
  }
  const accessKeyButton = () => [...container.querySelectorAll("button")]
    .find((button) => button.textContent === "Use an access key");

  it("switches straight to the Access key method instead of leaving a dead end", async () => {
    const selectMethod = vi.fn();
    await render(selectMethod);
    expect(container.textContent).toContain("address includes a port");
    const button = accessKeyButton();
    expect(button).toBeDefined();
    await act(async () => { button!.click(); });
    expect(selectMethod).toHaveBeenCalledWith("aws-access-key");
    // The role step closes, so the form for the chosen method shows.
    expect(container.querySelector('[data-testid="credential-form"]')).not.toBeNull();
  });

  it("keeps the written direction when the flow cannot switch methods", async () => {
    await render();
    expect(accessKeyButton()).toBeUndefined();
    expect(container.textContent).toContain("Go back and choose Access key.");
  });
});

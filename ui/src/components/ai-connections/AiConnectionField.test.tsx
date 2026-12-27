// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiConnectionList, AiRuntimeConnectionBinding } from "@paperclipai/shared";
import { AiConnectionField } from "./AiConnectionField";
import { queryKeys } from "@/lib/queryKeys";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("@/pages/apps/AppLogo", () => ({ AppLogo: () => null }));

const companyId = "company-1";
const agentId = "agent-1";
const connectionId = "10000000-0000-4000-8000-000000000001";
const grantId = "20000000-0000-4000-8000-000000000001";
const poolId = "30000000-0000-4000-8000-000000000001";

const accountsFixture: AiConnectionList = {
  currentUserId: "user-1",
  canManageConnections: true,
  connections: [
    {
      id: connectionId,
      grantId,
      companyId,
      provider: "anthropic",
      method: "api_key",
      name: "Shared Claude key",
      ownership: "shared",
      ownerName: "Account owner",
      status: "connected",
      isDefault: false,
    },
  ],
  pools: [
    {
      id: poolId,
      companyId,
      pluginKey: "paperclip-cloud.plugin-connection-pool",
      revision: 1,
      name: "Research accounts",
      enabled: true,
      mode: "round_robin",
      thresholdPercent: 90,
      members: [
        {
          id: "40000000-0000-4000-8000-000000000001",
          binding: {
            mode: "shared",
            provider: "anthropic",
            method: "api_key",
            connectionId,
            grantId,
          },
          profile: {
            provider: "acpx",
            acpxAgent: "claude",
            model: "claude-sonnet-5",
          },
        },
      ],
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(queryKeys.aiConnections.forAgent(companyId, agentId), accountsFixture);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  queryClient.clear();
  container.remove();
});

function LegacyFieldHarness({
  onSelect,
  includePools = false,
}: {
  onSelect: (binding: AiRuntimeConnectionBinding) => void;
  includePools?: boolean;
}) {
  const [value, setValue] = useState<AiRuntimeConnectionBinding | undefined>();
  return (
    <QueryClientProvider client={queryClient}>
      <AiConnectionField
        companyId={companyId}
        agentId={agentId}
        agentName="Leela"
        adapterType="claude_local"
        routerAdapterType={includePools ? "paperclip_runner" : undefined}
        value={value}
        legacy
        onChange={(next) => {
          setValue(next);
          onSelect(next);
        }}
      />
    </QueryClientProvider>
  );
}

describe("AiConnectionField", () => {
  it("selects a managed connection on a legacy agent without an adoption confirmation dialog", async () => {
    const onSelect = vi.fn();
    await act(async () => {
      root.render(<LegacyFieldHarness onSelect={onSelect} />);
    });

    const chooseButton = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Choose a managed connection"),
    );
    expect(chooseButton).toBeTruthy();

    await act(async () => {
      chooseButton!.click();
    });

    const trigger = container.querySelector<HTMLElement>('[role="combobox"][aria-label="Connection"]');
    expect(trigger).toBeTruthy();

    await act(async () => {
      trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("Shared Claude key"),
    );
    expect(option).toBeTruthy();

    await act(async () => {
      option!.click();
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onSelect).toHaveBeenCalledWith({
      mode: "shared",
      provider: "anthropic",
      method: "api_key",
      connectionId,
      grantId,
    });
  });

  it("selects a connection pool on a legacy agent without an adoption confirmation dialog", async () => {
    const onSelect = vi.fn();
    await act(async () => {
      root.render(<LegacyFieldHarness onSelect={onSelect} includePools />);
    });

    const chooseButton = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Choose a managed connection"),
    );
    expect(chooseButton).toBeTruthy();

    await act(async () => {
      chooseButton!.click();
    });

    const poolSelect = container.querySelector<HTMLSelectElement>("select");
    expect(poolSelect).toBeTruthy();

    await act(async () => {
      poolSelect!.value = poolId;
      poolSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onSelect).toHaveBeenCalledWith({
      mode: "router",
      connectionId: poolId,
    });
    expect(container.textContent).toContain("New tasks rotate. Existing tasks keep their account.");
  });

  it("reports an incompatible connection once", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AiConnectionField
            companyId={companyId}
            agentId={agentId}
            agentName="Leela"
            adapterType="antigravity_runtime"
            value={{ mode: "shared", provider: "anthropic", method: "api_key", connectionId, grantId }}
            onChange={() => {}}
          />
        </QueryClientProvider>,
      );
    });
    const alerts = [...container.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent?.replace(/\s+/g, " ").trim());
    expect(alerts).toEqual(["This connection does not support the current harness and model. Choose a compatible connection."]);
  });
});

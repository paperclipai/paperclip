// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AiProviderSetup } from "./AiProviderSetup";

const appLogoMock = vi.fn((_props: Record<string, unknown>) => null);
const listAiConnectionsMock = vi.fn();
const listAgentsMock = vi.fn();

vi.mock("@/pages/apps/AppLogo", () => ({
  AppLogo: (props: Record<string, unknown>) => appLogoMock(props),
}));
vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: (...args: unknown[]) => listAiConnectionsMock(...args),
    create: vi.fn(),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => listAgentsMock(...args),
  },
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  appLogoMock.mockClear();
  listAiConnectionsMock.mockReset();
  listAgentsMock.mockReset();
  listAgentsMock.mockResolvedValue([]);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

it("renders plugin provider logoUrl and darkLogoUrl via AppLogo when provided and falls back when omitted", async () => {
  listAiConnectionsMock.mockResolvedValue({
    currentUserId: "user-1",
    canManageConnections: true,
    connections: [],
    pools: [],
    pluginProviders: [
      {
        pluginKey: "fixture.branded-ai",
        slug: "ai-provider-branded",
        name: "Branded AI",
        description: "Branded provider",
        protocol: "chat",
        logoUrl: "/brands/apps/paperclip.svg",
        darkLogoUrl: "/brands/apps/paperclip-dark.svg",
        available: true,
        models: [{ id: "default", label: "Default" }],
      },
      {
        pluginKey: "fixture.plain-ai",
        slug: "ai-provider-plain",
        name: "Plain AI",
        description: "Plain provider",
        protocol: "chat",
        available: true,
        models: [{ id: "default", label: "Default" }],
      },
    ],
  });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <AiProviderSetup
          companyId="company-1"
          providerGrid
          onCancel={vi.fn()}
          onComplete={vi.fn()}
        />
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain("Branded AI");
    expect(container.textContent).toContain("Plain AI");
  });

  expect(appLogoMock).toHaveBeenCalledWith(expect.objectContaining({
    name: "Branded AI",
    brandKey: "ai-provider-branded",
    logoUrl: "/brands/apps/paperclip.svg",
    darkLogoUrl: "/brands/apps/paperclip-dark.svg",
  }));
  expect(appLogoMock).not.toHaveBeenCalledWith(expect.objectContaining({
    name: "Plain AI",
  }));

  // Selecting the plugin provider keeps its logo on the connect step tile.
  appLogoMock.mockClear();
  const brandedButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    button.textContent?.includes("Branded AI"),
  );
  expect(brandedButton).toBeDefined();
  flushSync(() => {
    brandedButton!.click();
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain("Available models");
  });
  expect(appLogoMock).toHaveBeenCalledWith(expect.objectContaining({
    name: "Branded AI",
    brandKey: "ai-provider-branded",
    logoUrl: "/brands/apps/paperclip.svg",
    darkLogoUrl: "/brands/apps/paperclip-dark.svg",
  }));
});

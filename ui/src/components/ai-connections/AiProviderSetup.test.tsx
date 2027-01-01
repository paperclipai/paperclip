// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { AiProviderSetup } from "./AiProviderSetup";

const appLogoMock = vi.fn((_props: Record<string, unknown>) => null);
const listAiConnectionsMock = vi.fn();
const createAiConnectionMock = vi.fn();
const listAgentsMock = vi.fn();
const foundryPreflightMock = vi.fn();
const getExperimentalMock = vi.fn();

vi.mock("@/pages/apps/AppLogo", () => ({
  AppLogo: (props: Record<string, unknown>) => appLogoMock(props),
}));
vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: (...args: unknown[]) => listAiConnectionsMock(...args),
    create: (...args: unknown[]) => createAiConnectionMock(...args),
  },
}));
vi.mock("@/api/microsoft-foundry", () => ({
  microsoftFoundryApi: {
    preflight: (...args: unknown[]) => foundryPreflightMock(...args),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => listAgentsMock(...args),
  },
}));
vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: (...args: unknown[]) => getExperimentalMock(...args),
  },
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  appLogoMock.mockClear();
  listAiConnectionsMock.mockReset();
  createAiConnectionMock.mockReset();
  listAgentsMock.mockReset();
  foundryPreflightMock.mockReset();
  getExperimentalMock.mockReset();
  listAgentsMock.mockResolvedValue([]);
  getExperimentalMock.mockResolvedValue({ enableAzureFoundry: false });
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

it("hides managed-harness plugins with hideFromPlugins from manual provider setup", async () => {
  listAiConnectionsMock.mockResolvedValue({
    currentUserId: "user-1",
    canManageConnections: true,
    connections: [],
    pluginProviders: [
      {
        pluginKey: "fixture.hidden-managed-ai",
        slug: "ai-provider-hidden",
        name: "Hidden Managed AI",
        description: "Auto-enabled harness",
        protocol: "chat",
        logoUrl: "/brands/apps/paperclip.svg",
        darkLogoUrl: "/brands/apps/paperclip-dark.svg",
        harnesses: ["opencode_local"],
        managedHarness: {
          baseHarness: "opencode_local",
          label: "Hidden Managed AI",
          hideFromPlugins: true,
          hideModelSelector: true,
          autoEnable: true,
        },
        available: true,
        models: [{ id: "default", label: "Default" }],
      },
      {
        pluginKey: "fixture.visible-ai",
        slug: "ai-provider-visible",
        name: "Visible AI",
        description: "Visible plugin provider",
        protocol: "chat",
        available: true,
        models: [{ id: "default", label: "Default" }],
      },
    ],
  });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <AiProviderSetup
          companyId="company-1"
          onCancel={vi.fn()}
          onComplete={vi.fn()}
        />
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain("Visible AI");
  });
  expect(container.textContent).not.toContain("Hidden Managed AI");
});

it.each([
  { kind: "boundless", label: "Boundless", region: "us" },
  { kind: "youcom-inference", label: "You.com Inference Router", region: undefined },
] as const)("connects $label with fixed bearer API key routing", async ({ kind, label, region }) => {
  listAiConnectionsMock.mockResolvedValue({
    currentUserId: "user-1",
    canManageConnections: true,
    connections: [],
    pluginProviders: [],
  });
  createAiConnectionMock.mockResolvedValue({
    connectionId: "11111111-1111-4111-8111-111111111111",
    grantId: "22222222-2222-4222-8222-222222222222",
  });
  getExperimentalMock.mockResolvedValue({ enableAzureFoundry: true });

  const onComplete = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <AiProviderSetup
          companyId="company-1"
          initialProvider={kind}
          onCancel={vi.fn()}
          onComplete={onComplete}
        />
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain(`Connect ${label}`);
  });
  expect(Boolean(container.querySelector('[aria-label="Region"]'))).toBe(Boolean(region));
  if (kind === "youcom-inference") {
    expect(container.querySelector('[aria-label="Model IDs"]')).toBeNull();
    expect(container.textContent).toContain("you.com/platform");
  }
  expect(container.querySelector('[aria-label="Authentication"]')).toBeNull();

  const apiKeyInput = container.querySelector<HTMLInputElement>('input[aria-label="API key"]');
  expect(apiKeyInput).not.toBeNull();
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    valueSetter.call(apiKeyInput, "fixture-provider-key");
    apiKeyInput!.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const form = container.querySelector("form")!;
  flushSync(() => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  await vi.waitFor(() => {
    expect(createAiConnectionMock).toHaveBeenCalledTimes(1);
  });
  expect(createAiConnectionMock).toHaveBeenCalledWith("company-1", expect.objectContaining({
    provider: "openai",
    method: "api_key",
    name: `Company ${label}`,
    ownership: "shared",
    apiKey: "fixture-provider-key",
    routing: {
      kind,
      protocol: "chat",
      auth: "bearer",
      ...(region ? { region } : {}),
      models: [],
    },
  }));
  expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
    provider: "openai",
    method: "api_key",
    mode: "shared",
    connectionId: "11111111-1111-4111-8111-111111111111",
    grantId: "22222222-2222-4222-8222-222222222222",
  }));
});

it("tests and saves a Microsoft Foundry connection with Entra Service Principal and optional compute/storage settings", async () => {
  listAiConnectionsMock.mockResolvedValue({
    currentUserId: "user-1",
    canManageConnections: true,
    connections: [],
    pluginProviders: [],
  });
  foundryPreflightMock.mockResolvedValue({
    ok: true,
    projectEndpoint:
      "https://contoso-ai.services.ai.azure.com/api/projects/demo-project",
    accountName: "contoso-ai",
    projectName: "demo-project",
    openAiBaseUrl: "https://contoso-ai.services.ai.azure.com/openai/v1",
    portalUrl: "https://ai.azure.com/foundryProject/demo-project",
    authMode: "entra_service_principal",
    models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
    agents: [
      {
        name: "ops-agent",
        displayName: "Ops Agent",
        description: "Handles ops",
        kind: "hosted",
        activeVersion: "v1",
        protocols: ["responses"],
        portalUrl: "https://ai.azure.com/foundryProject/demo-project/agents/ops-agent",
        skills: [],
      },
    ],
    warnings: [],
  });
  createAiConnectionMock.mockResolvedValue({
    connectionId: "11111111-1111-4111-8111-111111111111",
    grantId: "22222222-2222-4222-8222-222222222222",
  });
  getExperimentalMock.mockResolvedValue({ enableAzureFoundry: true });

  const onComplete = vi.fn();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <AiProviderSetup
          companyId="company-1"
          initialProvider="microsoft-foundry"
          onCancel={vi.fn()}
          onComplete={onComplete}
        />
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain("Connect Microsoft Foundry");
  });

  const setInput = (label: string, value: string) => {
    const input = container.querySelector<HTMLInputElement>(
      `input[aria-label="${label}"]`,
    );
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    flushSync(() => {
      setter.call(input, value);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  setInput(
    "Project Endpoint",
    "https://contoso-ai.services.ai.azure.com/api/projects/demo-project",
  );
  setInput("Tenant ID", "11111111-1111-4111-8111-111111111111");
  setInput("Client ID", "22222222-2222-4222-8222-222222222222");
  setInput("Client Secret", "entra-secret-xyz");
  setInput("ACR Login Server", "contoso.azurecr.io");

  const testBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.includes("Test connection"),
  );
  expect(testBtn).toBeDefined();
  flushSync(() => {
    testBtn!.click();
  });

  await vi.waitFor(() => {
    expect(foundryPreflightMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(
      "Connected to demo-project (1 model, 1 agent discovered)",
    );
  });

  const form = container.querySelector("form")!;
  flushSync(() => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  await vi.waitFor(() => {
    expect(createAiConnectionMock).toHaveBeenCalledTimes(1);
  });

  expect(createAiConnectionMock).toHaveBeenCalledWith(
    "company-1",
    expect.objectContaining({
      provider: "openai",
      method: "api_key",
      name: "Company Microsoft Foundry",
      ownership: "shared",
      apiKey: "entra-secret-xyz",
      routing: expect.objectContaining({
        kind: "microsoft-foundry",
        protocol: "responses",
        auth: "bearer",
        foundry: expect.objectContaining({
          projectEndpoint:
            "https://contoso-ai.services.ai.azure.com/api/projects/demo-project",
          authMode: "entra_service_principal",
          tenantId: "11111111-1111-4111-8111-111111111111",
          clientId: "22222222-2222-4222-8222-222222222222",
          acrLoginServer: "contoso.azurecr.io",
        }),
        models: [{ id: "gpt-5.4" }],
      }),
    }),
  );
  expect(onComplete).toHaveBeenCalled();
});

it("hides Microsoft Foundry from provider choices and blocks initialProvider=microsoft-foundry when enableAzureFoundry is false", async () => {
  listAiConnectionsMock.mockResolvedValue({
    currentUserId: "user-1",
    canManageConnections: true,
    connections: [],
    pluginProviders: [],
  });
  getExperimentalMock.mockResolvedValue({ enableAzureFoundry: false });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <AiProviderSetup
          companyId="company-1"
          advancedOnly
          onCancel={vi.fn()}
          onComplete={vi.fn()}
        />
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain("Amazon Bedrock");
  });
  expect(container.textContent).not.toContain("Microsoft Foundry");

  flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <AiProviderSetup
          key="direct-foundry"
          companyId="company-1"
          initialProvider="microsoft-foundry"
          onCancel={vi.fn()}
          onComplete={vi.fn()}
        />
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain(
      "Microsoft Foundry is not available on this instance.",
    );
  });
  expect(container.querySelector('input[aria-label="Project Endpoint"]')).toBeNull();
});

it("shows non-destructive Boundless budget guidance with Team vs Member key instructions", async () => {
  listAiConnectionsMock.mockResolvedValue({
    currentUserId: "user-1",
    canManageConnections: true,
    connections: [],
    pluginProviders: [],
  });
  createAiConnectionMock.mockRejectedValueOnce(
    new ApiError("This Boundless API key has no available budget. Team keys only spend Team credits and won't use a personal seat plan. Add Team credits in Boundless Billing, or create a Member key in Boundless API keys to use your seat plan.", 422, {
      error: "This Boundless API key has no available budget. Team keys only spend Team credits and won't use a personal seat plan. Add Team credits in Boundless Billing, or create a Member key in Boundless API keys to use your seat plan.",
      code: "ai_connection_billing_required",
      details: { code: "ai_connection_billing_required", reason: "boundless_team_credits_empty" },
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <AiProviderSetup
          companyId="company-1"
          initialProvider="boundless"
          onCancel={vi.fn()}
          onComplete={vi.fn()}
        />
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(container.querySelector('input[aria-label="API key"]')).not.toBeNull();
  });

  const apiKeyInput = container.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    valueSetter.call(apiKeyInput, "sk-boundless-team-key");
    apiKeyInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  flushSync(() => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain("This Boundless key has no available budget");
  });
  const alert = container.querySelector('[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert!.className).not.toContain("text-destructive");
  expect(alert!.textContent).toContain("Team keys only spend Team credits");
  expect(alert!.textContent).toContain("Member key");
  const links = [...alert!.querySelectorAll("a")].map((a) => a.getAttribute("href"));
  expect(links).toContain("https://inference.boundless.network/settings/api-keys");
  expect(links).toContain("https://inference.boundless.network/billing");
});

it("keeps a rejected Boundless key as a destructive error with separate Team key guidance", async () => {
  listAiConnectionsMock.mockResolvedValue({
    currentUserId: "user-1",
    canManageConnections: true,
    connections: [],
    pluginProviders: [],
  });
  createAiConnectionMock.mockRejectedValueOnce(
    new ApiError("The provider rejected this API key.", 422, {
      error: "The provider rejected this API key.",
      code: "ai_connection_api_key_rejected",
      details: { code: "ai_connection_api_key_rejected" },
    }),
  );

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <AiProviderSetup
          companyId="company-1"
          initialProvider="boundless"
          onCancel={vi.fn()}
          onComplete={vi.fn()}
        />
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(container.querySelector('input[aria-label="API key"]')).not.toBeNull();
  });

  const apiKeyInput = container.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    valueSetter.call(apiKeyInput, "sk-boundless-bad-key");
    apiKeyInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  flushSync(() => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  await vi.waitFor(() => {
    expect(container.textContent).toContain("The provider rejected this API key.");
  });
  const alert = container.querySelector('[role="alert"]');
  expect(alert?.className).toContain("text-destructive");
  expect(container.textContent).toContain("Using a Boundless Team key?");
  expect(container.querySelector('a[href="https://inference.boundless.network/settings/api-keys"]')).not.toBeNull();
});

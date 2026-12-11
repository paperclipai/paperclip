// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { DEFAULT_CODEX_LOCAL_FREE_OR_GO_MODEL, DEFAULT_CODEX_LOCAL_MODEL } from "@paperclipai/adapter-codex-local";
import { queryKeys } from "@/lib/queryKeys";
import { NewAgentSetup } from "./NewAgentSetup";

vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({}) }));
vi.mock("@/hooks/useCloudInstance", () => ({ useCloudInstance: () => null }));
vi.mock("../AgentCharacter", () => ({ AgentCharacter: () => null }));
vi.mock("../AgentConfigForm", () => ({ AdapterLoginPanel: () => null, ModelDropdown: () => null }));
vi.mock("@/api/health", () => ({ healthApi: { get: vi.fn() } }));

const mocks = vi.hoisted(() => ({
  probeUsage: vi.fn(),
  listConnections: vi.fn(),
  updateAgent: vi.fn(),
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    startLocalLogin: vi.fn(),
    checkLocalLogin: vi.fn(),
    submitLocalLoginCode: vi.fn(),
    cancelLocalLogin: vi.fn(),
    connectLocal: vi.fn(),
    list: mocks.listConnections,
    probeUsage: mocks.probeUsage,
    create: vi.fn(),
    loginResult: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    getAdapterAuthSignal: vi.fn().mockResolvedValue({ status: "unknown" }),
    update: mocks.updateAgent,
  },
}));

vi.mock("../onboarding/SavedProviderKeySelect", () => ({
  SavedProviderKeySelect: () => null,
  useSavedProviderKeys: () => ({
    options: [],
    subscriptions: [],
    loading: false,
    error: false,
    storedLogin: { data: undefined, isPending: false, isError: false, isFetching: false },
  }),
}));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listConnections.mockResolvedValue({ connections: [], currentUserId: "user-1" });
  mocks.updateAgent.mockImplementation(async (id: string, body: Record<string, unknown>) => ({
    id,
    companyId: "company-1",
    name: "Draft",
    status: "paused",
    pauseReason: "setup",
    adapterType: "paperclip_runner",
    adapterConfig: body.adapterConfig ?? {},
    runtimeConfig: body.runtimeConfig ?? {},
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

function renderCodexDraft(adapterConfig: Record<string, unknown> = {}) {
  const company = "company-1";
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const adapters = ["codex_local", "paperclip_runner"].map((type) => ({ type, loaded: true }));
  queryClient.setQueryData(queryKeys.adapters.all, adapters);
  queryClient.setQueryData(queryKeys.adapters.availability(company, "task"), adapters);
  const draft = {
    id: "draft",
    companyId: company,
    name: "Draft",
    status: "paused",
    pauseReason: "setup",
    adapterType: "paperclip_runner",
    adapterConfig,
    runtimeConfig: {
      aiConnection: {
        mode: "connection",
        provider: "openai",
        connectionId: "conn-codex-1",
      },
    },
  };
  queryClient.setQueryData(queryKeys.agents.detail("draft"), draft);
  queryClient.setQueryData(queryKeys.agents.list(company), []);
  queryClient.setQueryData(queryKeys.instance.settings, { defaultEnvironmentId: "task" });
  queryClient.setQueryData(queryKeys.instance.generalSettings, {});
  queryClient.setQueryData(queryKeys.instance.experimentalSettings, {});
  queryClient.setQueryData(queryKeys.environments.list(company), [
    { id: "task", name: "task", driver: "plugin", status: "active", config: { pluginKey: "computer", driverKey: "task" } },
  ]);
  queryClient.setQueryData(queryKeys.environments.capabilities(company), {});

  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/agents/new?name=Draft&adapterType=paperclip_runner&runnerProvider=codex&setupAgentId=draft"]}>
          <NewAgentSetup />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

async function clickSaveAndExit() {
  let saveButton: HTMLButtonElement | undefined;
  await vi.waitFor(() => {
    saveButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Save & exit",
    ) as HTMLButtonElement | undefined;
    expect(saveButton).toBeDefined();
    expect(saveButton!.disabled).toBe(false);
  });
  flushSync(() => {
    saveButton!.click();
  });
  await vi.waitFor(() => {
    expect(mocks.updateAgent).toHaveBeenCalled();
  });
  return mocks.updateAgent.mock.calls.at(-1)?.[1] as { adapterConfig?: { model?: string } };
}

describe("NewAgentSetup Codex plan-based default model", () => {
  it("saves gpt-6-luna when the bound Codex connection reports planType free", async () => {
    mocks.probeUsage.mockResolvedValue({ planType: "free" });
    renderCodexDraft();

    const payload = await clickSaveAndExit();
    expect(payload.adapterConfig?.model).toBe(DEFAULT_CODEX_LOCAL_FREE_OR_GO_MODEL);
  });

  it("preserves an explicit model even when the connection reports planType free", async () => {
    mocks.probeUsage.mockResolvedValue({ planType: "free" });
    renderCodexDraft({ model: "gpt-5.6-sol" });

    const payload = await clickSaveAndExit();
    expect(payload.adapterConfig?.model).toBe("gpt-5.6-sol");
  });

  it("falls back to DEFAULT_CODEX_LOCAL_MODEL when probing usage fails", async () => {
    mocks.probeUsage.mockRejectedValue(new Error("usage probe failed"));
    renderCodexDraft();

    const payload = await clickSaveAndExit();
    expect(payload.adapterConfig?.model).toBe(DEFAULT_CODEX_LOCAL_MODEL);
  });
});

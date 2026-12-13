// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { aiConnectionsApi } from "@/api/ai-connections";
import { queryKeys } from "@/lib/queryKeys";
import { NewAgentSetup } from "./NewAgentSetup";
import { AgentProviderConnection } from "./AgentProviderConnection";

vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({}) }));
vi.mock("@/hooks/useCloudInstance", () => ({ useCloudInstance: () => null }));
vi.mock("../AgentCharacter", () => ({ AgentCharacter: () => null }));

const mocks = vi.hoisted(() => ({
  loginPanel: vi.fn((_props: Record<string, unknown>) => null),
}));

vi.mock("../AgentConfigForm", () => ({
  AdapterLoginPanel: (props: Record<string, unknown>) => { mocks.loginPanel(props); return <button>Login prompt</button>; },
}));
vi.mock("@/api/health", () => ({ healthApi: { get: vi.fn() } }));
vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    startLocalLogin: vi.fn(),
    checkLocalLogin: vi.fn(),
    submitLocalLoginCode: vi.fn(),
    cancelLocalLogin: vi.fn(),
    connectLocal: vi.fn(),
    list: vi.fn(),
    create: vi.fn(),
    loginResult: vi.fn(),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: { getAdapterAuthSignal: vi.fn().mockResolvedValue({ status: "unknown" }) },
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
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

beforeEach(() => {
  mocks.loginPanel.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

function render(queryClient: QueryClient, loginHostPending: boolean) {
  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <AgentProviderConnection
          companyId="company-1"
          adapterType="claude_local"
          environmentId="computer-env-1"
          canLogin
          requiresAgent
          agentId="agent-1"
          loginHostPending={loginHostPending}
          onBack={() => {}}
          onConnected={() => {}}
          testConnection={async () => true}
          advancedConnection={{ content: null }}
        />
      </QueryClientProvider>,
    );
  });
}

describe("AgentProviderConnection sign-in on an agent's computer", () => {
  it("holds the sign-in back while the computer is prepared, then starts it on that computer", async () => {
    const queryClient = client();
    render(queryClient, true);

    await vi.waitFor(() => expect(host.textContent).toContain("Sign-in starts when your agent's computer is ready."));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(mocks.loginPanel).not.toHaveBeenCalled();

    render(queryClient, false);

    await vi.waitFor(() => expect(mocks.loginPanel).toHaveBeenCalled());
    expect(mocks.loginPanel.mock.calls.at(-1)?.[0]).toMatchObject({
      requiresAgent: true,
      agentId: "agent-1",
      environmentId: "computer-env-1",
      autoStart: true,
    });
    expect(host.textContent).not.toContain("Sign-in starts when your agent's computer is ready.");
  });
});

function renderPreparingDraft(loginHost: "sandbox" | "task") {
  const company = "company-1";
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const adapters = ["codex_local", "paperclip_runner"].map(type => ({ type, loaded: true }));
  queryClient.setQueryData(queryKeys.adapters.all, adapters);
  queryClient.setQueryData(queryKeys.adapters.availability(company, "task"), adapters);
  const draft = {
    id: "draft", companyId: company, name: "Draft", status: "paused", pauseReason: "setup",
    lifecycleState: "preparing", adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {},
  };
  queryClient.setQueryData(queryKeys.agents.detail("draft"), draft);
  queryClient.setQueryData(queryKeys.agents.list(company), []);
  queryClient.setQueryData(queryKeys.instance.settings, { defaultEnvironmentId: "task" });
  queryClient.setQueryData(queryKeys.instance.generalSettings, {});
  queryClient.setQueryData(queryKeys.instance.experimentalSettings, {});
  queryClient.setQueryData(queryKeys.environments.list(company), ["task", "sandbox"].map(id => ({
    id, name: id, driver: "plugin", status: "active", config: { pluginKey: "computer", driverKey: id },
  })));
  queryClient.setQueryData(queryKeys.environments.capabilities(company), {
    pluginLoginTargets: { computer: [{ environmentId: loginHost, driverKey: loginHost, loginAdapters: ["codex_local"],
      ...(loginHost === "task" ? { automaticComputerAvailable: true } : {}) }] },
    loginPtyDrivers: { [`computer:${loginHost}`]: { supportsLoginPty: true, supportsAgentlessLogin: loginHost === "sandbox", loginAdapters: ["codex_local"] } },
  });
  flushSync(() => root.render(<QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={["/agents/new?name=Draft&adapterType=paperclip_runner&runnerProvider=codex&setupAgentId=draft"]}>
      <NewAgentSetup />
    </MemoryRouter>
  </QueryClientProvider>));
  return { draft, queryClient };
}

it("enables sandbox sign-in while task verification waits for the draft computer", async () => {
  const { draft, queryClient } = renderPreparingDraft("sandbox");
  await vi.waitFor(() => {
    expect(mocks.loginPanel.mock.calls.at(-1)?.[0]).toMatchObject({ environmentId: "sandbox", requiresAgent: false });
    expect([...host.querySelectorAll("button")].find(b => b.textContent === "Login prompt")?.matches(":enabled")).toBe(true);
  });
  const buttons = () => Array.from(host.querySelectorAll("button"));
  const apiMethod = buttons().find(b => b.getAttribute("role") === "radio" && b.textContent?.includes("API key"))!;
  flushSync(() => apiMethod.click());
  const input = host.querySelector<HTMLInputElement>('input[placeholder="Enter API key here"]')!;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "test-value");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const connect = () => buttons().find(b => b.textContent === "Connect")!;
  expect(connect().matches(":disabled")).toBe(true);
  flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(aiConnectionsApi.create).not.toHaveBeenCalled();

  queryClient.setQueryData(queryKeys.agents.detail("draft"), { ...draft, lifecycleState: "verifying" });
  await vi.waitFor(() => expect(connect().matches(":enabled")).toBe(true));
});

it("can request a ready computer in the draft's environment while the draft is preparing", async () => {
  renderPreparingDraft("task");
  const button = () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Sign in to OpenAI");
  await vi.waitFor(() => expect(button()?.matches(":enabled")).toBe(true));
  flushSync(() => button()!.click());
  await vi.waitFor(() => expect(mocks.loginPanel.mock.calls.at(-1)?.[0]).toMatchObject({
    environmentId: "task", requiresAgent: true, agentId: undefined,
  }));
});

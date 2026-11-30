// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentProviderConnection } from "./AgentProviderConnection";

const mocks = vi.hoisted(() => ({
  loginPanel: vi.fn((_props: Record<string, unknown>) => null),
}));

vi.mock("../AgentConfigForm", () => ({
  AdapterLoginPanel: (props: Record<string, unknown>) => mocks.loginPanel(props),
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
    // A slow preparation: the auth signal has answered, and still no sign-in starts.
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

// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatEndpointSetup } from "./ChatEndpointSetup";

const searchState = vi.hoisted(() => ({
  params: new URLSearchParams("provider=slack"),
}));

vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: () => {} }) }));
vi.mock("@/api/companies-query", () => ({ useAccountIdentity: () => ({ userId: "user-1", settled: true }) }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn(async () => []) } }));
vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: {
    get: vi.fn(),
    slackSetupOptions: vi.fn(async () => ({ managedAvailable: false, defaultMethod: "automatic", workspaces: [] })),
  },
}));
vi.mock("@/components/chat/ChatSetupNavigation", () => ({ ChatSetupNavigation: () => null }));
vi.mock("@/components/SetupWizard", () => ({ SetupWizardFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("@/lib/router", () => ({
  useNavigate: () => vi.fn(),
  useSearchParams: () => [searchState.params, vi.fn()],
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient | null = null;

async function renderSetup(search: string) {
  searchState.params = new URLSearchParams(search);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={client!}>
        <ChatEndpointSetup />
      </QueryClientProvider>,
    );
  });
  return host;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  client?.clear();
  host?.remove();
  root = null;
  host = null;
  client = null;
});

describe("ChatEndpointSetup Slackbot entry", () => {
  it.each([
    "provider=slack",
    "provider=slack&toolHref=%2Fapps%2Fconnect%3Fsource%3Dslack",
    "provider=slack&purpose=chat",
  ])("opens agent selection directly without a Slack vs Slackbot menu (%s)", async (search) => {
    const view = await renderSetup(search);
    expect(view.textContent).toContain("Which agent do you want to chat with?");
    expect(view.textContent).not.toContain("Choose how to connect");
    expect(view.textContent).not.toContain("Use this connection as an agent tool");
  });
});

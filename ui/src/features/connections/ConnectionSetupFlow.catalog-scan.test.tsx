// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDefinition, ConnectionMethodDef } from "@paperclipai/shared";
import { ConnectionSetupFlow } from "./ConnectionSetupFlow";

const counter = vi.hoisted(() => ({
  calls: 0,
  maxAllowed: 10_000,
}));

const fixture = vi.hoisted(() => ({
  companyId: "company-1",
  search: "",
  params: {} as Record<string, string | undefined>,
  navigate: vi.fn(),
  breadcrumbs: vi.fn(),
  pushToast: vi.fn(),
  listGallery: vi.fn(),
  listApplications: vi.fn(),
  listConnections: vi.fn(),
  listAgents: vi.fn(),
}));

vi.mock("@paperclipai/shared", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared")>("@paperclipai/shared");
  return {
    ...actual,
    connectionMethodUsesManagedConnector: (method: ConnectionMethodDef) => {
      counter.calls += 1;
      if (counter.calls > counter.maxAllowed) {
        throw new Error(
          `connectionMethodUsesManagedConnector exceeded linear budget (${counter.calls} > ${counter.maxAllowed})`,
        );
      }
      return actual.connectionMethodUsesManagedConnector(method);
    },
  };
});

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: fixture.companyId,
    selectedCompany: { id: fixture.companyId, name: "Acme", issuePrefix: "ACM" },
  }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }),
}));
vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: fixture.pushToast }),
}));
// Deliberately omit `features.managedOAuthBroker` so ConnectionSetupFlow runs
// the fallback catalog scan over galleryQuery.data.apps.
vi.mock("@/hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => ({ status: "ok" }),
}));
vi.mock("@/hooks/useChatConnectorsEnabled", () => ({
  useChatConnectorsEnabled: () => ({ enabled: false }),
  chatProviderVisible: () => true,
}));
vi.mock("@/hooks/useConnectorAvailability", () => ({
  useConnectorAvailability: () => ({ loaded: true, failed: false, enabled: () => true }),
}));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>{children}</a>
  ),
  useNavigate: () => fixture.navigate,
  useParams: () => fixture.params,
  useSearchParams: () => [new URLSearchParams(fixture.search), vi.fn()],
}));
vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: (...args: unknown[]) => fixture.listGallery(...args),
    listApplications: (...args: unknown[]) => fixture.listApplications(...args),
    listConnections: (...args: unknown[]) => fixture.listConnections(...args),
    connectApp: vi.fn(),
    startOAuth: vi.fn(),
    putConnectionInstalls: vi.fn(),
    getConnection: vi.fn(),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => fixture.listAgents(...args),
  },
}));
vi.mock("@/api/connection-intents", () => ({
  connectionIntentsApi: {
    setPhase: vi.fn(),
    setupOptions: vi.fn(),
  },
}));
vi.mock("@/pages/apps/AppLogo", () => ({
  AppLogo: () => null,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }
}

describe("ConnectionSetupFlow shipped-catalog OAuth broker scan", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    counter.calls = 0;
    counter.maxAllowed = 10_000;
    fixture.search = "";
    fixture.params = {};
    fixture.listGallery.mockReset();
    fixture.listApplications.mockResolvedValue({ applications: [] });
    fixture.listConnections.mockResolvedValue({ connections: [] });
    fixture.listAgents.mockResolvedValue([]);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    queryClient.clear();
    container.remove();
  });

  it("bounds work linearly across the full shipped catalog when managedOAuthBroker is unset and avoids rescanning on unrelated re-renders", async () => {
    const shared = await vi.importActual<typeof import("@paperclipai/shared")>("@paperclipai/shared");
    const shippedCatalog = shared.APP_STORE_DEFINITIONS;
    expect(shippedCatalog.length).toBeGreaterThanOrEqual(200);

    // Worst-case self-hosted catalog: strip broker-managed methods so `.some()`
    // must scan every app in the shipped catalog without short-circuiting early.
    const selfHostedCatalog: AppDefinition[] = shippedCatalog.map((app) => ({
      ...app,
      methods: app.methods.filter((method) => !shared.connectionMethodUsesManagedConnector(method)),
    }));
    const totalMethods = selfHostedCatalog.reduce((sum, app) => sum + app.methods.length, 0);
    expect(totalMethods).toBeGreaterThan(200);

    // Deterministic throwing ceiling: one linear pass across all catalog methods plus a small constant for active entry checks.
    counter.calls = 0;
    counter.maxAllowed = totalMethods + 32;

    fixture.listGallery.mockResolvedValue({
      apps: selfHostedCatalog,
      capabilities: { canCreateShared: true, canCreatePersonal: true },
      credentialSources: {
        vercelConnect: { available: false, enabled: false, authentication: null, manageUrl: "", reason: null },
      },
    });
    fixture.search = "source=google-workspace";

    root = createRoot(container);
    const renderTree = (keyNonce: number) => (
      <QueryClientProvider client={queryClient}>
        <ConnectionSetupFlow host="dialog" onCancel={() => void keyNonce} />
      </QueryClientProvider>
    );

    await act(async () => {
      root!.render(renderTree(1));
    });
    await flushReact();

    // Confirm the full catalog fallback scan executed linearly.
    const callsAfterMount = counter.calls;
    expect(callsAfterMount).toBeGreaterThanOrEqual(totalMethods);
    expect(callsAfterMount).toBeLessThanOrEqual(counter.maxAllowed);

    // Trigger 5 unrelated parent re-renders (same galleryQuery.data reference)
    // and assert useMemo avoids re-scanning the 300+ app catalog.
    for (let i = 2; i <= 6; i += 1) {
      await act(async () => {
        root!.render(renderTree(i));
      });
    }
    await flushReact(2);

    expect(counter.calls - callsAfterMount).toBeLessThanOrEqual(20);
  });

  it("detects runtime OAuth broker availability from the shipped catalog when managedOAuthBroker is unset", async () => {
    const shared = await vi.importActual<typeof import("@paperclipai/shared")>("@paperclipai/shared");
    const shippedCatalog = shared.APP_STORE_DEFINITIONS;
    const totalMethods = shippedCatalog.reduce((sum, app) => sum + app.methods.length, 0);

    counter.calls = 0;
    counter.maxAllowed = totalMethods + 32;

    fixture.listGallery.mockResolvedValue({
      apps: shippedCatalog,
      capabilities: { canCreateShared: true, canCreatePersonal: true },
      credentialSources: {
        vercelConnect: { available: false, enabled: false, authentication: null, manageUrl: "", reason: null },
      },
    });
    fixture.search = "source=google-workspace";

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <ConnectionSetupFlow host="dialog" onCancel={() => {}} />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(counter.calls).toBeGreaterThan(0);
    expect(counter.calls).toBeLessThanOrEqual(counter.maxAllowed);
    expect(container.textContent).not.toContain(shared.GOOGLE_SIGN_IN_CLOUD_ONLY_MESSAGE);
  });
});

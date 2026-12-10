// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_OWNERSHIP_AVAILABILITY, getConnectableAppDefinition } from "@paperclipai/shared";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolsApi } from "@/api/tools";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { AppsConnect } from "./AppsConnect";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  searchParams: new URLSearchParams(),
  params: {} as { appKey?: string },
}));

vi.mock("@/lib/router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => mocks.params,
  useSearchParams: () => [mocks.searchParams, vi.fn()] as const,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: vi.fn().mockResolvedValue({ connections: [], canManageConnections: true }),
    loginSetup: vi.fn(),
    startLocalLogin: vi.fn().mockResolvedValue({
      attemptId: "attempt-1",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=antigravity-state",
    }),
    checkLocalLogin: vi.fn().mockResolvedValue({
      status: "sign_in_required",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=antigravity-state",
    }),
    cancelLocalLogin: vi.fn().mockResolvedValue({ ok: true }),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn().mockResolvedValue([]),
    getAdapterAuthSignal: vi.fn().mockResolvedValue({ status: "missing" }),
  },
}));

vi.mock("@/api/environments", () => ({
  environmentsApi: {
    list: vi.fn().mockResolvedValue([]),
    capabilities: vi.fn().mockResolvedValue({ environments: {} }),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: vi.fn().mockResolvedValue({}),
    getExperimental: vi.fn().mockResolvedValue({}),
    getGeneral: vi.fn().mockResolvedValue({ executionMode: "standard" }),
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: {
    get: vi.fn().mockResolvedValue({
      status: "ok",
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      localAiLoginSupported: false,
      hostedGoogleAiLoginSupported: true,
    }),
  },
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: vi.fn().mockResolvedValue({ apps: [] }),
    listApplications: vi.fn().mockResolvedValue({ applications: [] }),
    listConnections: vi.fn().mockResolvedValue({ connections: [] }),
    connectApp: vi.fn(),
    startOAuth: vi.fn(),
    getCloudConnectorEnrollment: vi.fn().mockResolvedValue({
      configured: true,
      status: "active",
    }),
  },
}));

vi.mock("@/components/new-agent/useSavedProviderKeys", () => ({
  useSavedProviderKeys: () => ({
    options: [],
    subscriptions: [],
    loading: false,
    storedLogin: { data: undefined, isPending: false, isError: false },
  }),
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({} as never);
  mocks.params = {};
  mocks.searchParams = new URLSearchParams();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

function renderAppsConnect() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <AppsConnect />
      </QueryClientProvider>,
    );
  });
}

describe("AppsConnect Antigravity routing and branding", () => {
  it.each(["google", "google-ai"])("redirects legacy source=%s links to source=antigravity while preserving query params", async (legacySource) => {
    mocks.searchParams = new URLSearchParams({ source: legacySource, reconnect: "conn-123" });
    renderAppsConnect();
    await vi.waitFor(() => {
      expect(mocks.navigate).toHaveBeenCalledWith(
        "/apps/connect?source=antigravity&reconnect=conn-123",
        { replace: true },
      );
    });
  });

  it("renders Antigravity on the shared model connect page with its sign-in inside the card", async () => {
    vi.mocked(toolsApi.listGallery).mockResolvedValueOnce({
      apps: [getConnectableAppDefinition("antigravity")!],
      capabilities: { canCreateOrganizationGrant: true, canSetCompanyInstall: true },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "antigravity" });
    renderAppsConnect();

    await vi.waitFor(() => {
      expect(host.querySelector("h1")?.textContent).toBe("Connect Antigravity");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('input[aria-label="Antigravity authorization code or callback URL"]')).not.toBeNull();
    });
    const buttons = () => Array.from(host.querySelectorAll("button")).map((button) => button.textContent?.trim());
    expect(host.querySelector('img[src="/brands/apps/antigravity.svg"]')).not.toBeNull();
    expect(host.textContent).toContain("Connection name");
    expect(buttons()).toContain("Sign in");
    expect(buttons()).not.toContain("Sign in to Antigravity");
    expect(buttons()).not.toContain("Back");
    expect(host.textContent).not.toContain("Connect Google");
  });

  it("defaults Buffer setup directly to Use a Buffer API key, omits agent instructions, and allows switching to local DCR OAuth", async () => {
    const buffer = getConnectableAppDefinition("buffer")!;
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [buffer],
      capabilities: {
        canCreateOrganizationGrant: true,
        canSetCompanyInstall: true,
      },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "buffer" });
    renderAppsConnect();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Connect Buffer");
      expect(host.querySelector('input[type="password"][aria-label="Your Buffer key"]')).not.toBeNull();
    });
    expect(host.textContent).not.toContain("Buffer sign-in is unavailable");
    expect(host.textContent).not.toContain("Connect with Paperclip");
    expect(host.querySelector('a[href="https://publish.buffer.com/settings/api"]')).not.toBeNull();
    expect(host.textContent).not.toContain("Continue to sign in");
    expect(host.querySelector('section[aria-label="Agent instructions"]')).toBeNull();
    expect(host.textContent).not.toContain("Tell agents to use Buffer");

    const changeButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Change",
    );
    expect(changeButton).toBeDefined();
    flushSync(() => {
      changeButton!.click();
    });
    const localOAuthOption = Array.from(host.querySelectorAll("button, label, [role='radio']")).find(
      (el) => el.textContent?.includes("Sign in with Buffer (local OAuth)"),
    ) as HTMLElement | undefined;
    expect(localOAuthOption).toBeDefined();
    flushSync(() => {
      localOAuthOption!.click();
    });

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Continue to sign in");
    });
    expect(host.textContent).not.toContain("Buffer sign-in is unavailable");
    expect(host.querySelector('input[type="password"][aria-label="Your Buffer key"]')).toBeNull();
  });

  it("does not reuse a stale managed OAuth draft when connecting Buffer via local DCR OAuth", async () => {
    const buffer = getConnectableAppDefinition("buffer")!;
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [buffer],
      capabilities: {
        canCreateOrganizationGrant: true,
        canSetCompanyInstall: true,
      },
    } as never);
    vi.mocked(toolsApi.listApplications).mockResolvedValue({
      applications: [
        {
          id: "app-buffer-stale",
          companyId: "company-1",
          applicationKey: "app-gallery:buffer:stale",
          status: "draft",
          metadata: { sourceTemplateKey: "buffer" },
        },
      ],
    } as never);
    vi.mocked(toolsApi.listConnections).mockResolvedValue({
      connections: [
        {
          id: "conn-buffer-stale-managed",
          companyId: "company-1",
          applicationId: "app-buffer-stale",
          name: "Buffer for the organization",
          status: "draft",
          authKind: "oauth",
          ownership: "platform_shared",
          credentialPolicy: "shared",
          config: {
            sourceTemplateKey: "buffer",
            connectionMethodKey: "managed",
            oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "buffer.mcp" },
          },
          transportConfig: {
            sourceTemplateKey: "buffer",
            connectionMethodKey: "managed",
            oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "buffer.mcp" },
          },
        },
      ],
    } as never);
    vi.mocked(toolsApi.connectApp).mockResolvedValue({
      connectionId: "conn-buffer-dcr-new",
      connection: { id: "conn-buffer-dcr-new", status: "draft" },
      auth: { kind: "oauth", startUrl: "https://auth.buffer.com/auth?state=new" },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "buffer", method: "mcp-oauth" });
    renderAppsConnect();

    let continueButton: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      continueButton = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Continue to sign in",
      );
      expect(continueButton).toBeDefined();
    });

    flushSync(() => {
      continueButton!.click();
    });

    await vi.waitFor(() => {
      expect(toolsApi.connectApp).toHaveBeenCalledWith(
        "company-1",
        expect.objectContaining({
          galleryKey: "buffer",
          connectionMethodKey: "mcp-oauth",
        }),
      );
    });
    expect(toolsApi.startOAuth).not.toHaveBeenCalledWith("conn-buffer-stale-managed", expect.anything());
  });

  it("reaches Buffer local DCR OAuth directly via ?method=mcp-oauth", async () => {
    const buffer = getConnectableAppDefinition("buffer")!;
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [buffer],
      capabilities: {
        canCreateOrganizationGrant: true,
        canSetCompanyInstall: true,
      },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "buffer", method: "mcp-oauth" });
    renderAppsConnect();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Connect Buffer");
      expect(host.textContent).toContain("Continue to sign in");
    });
    expect(host.textContent).not.toContain("Buffer sign-in is unavailable");
    expect(host.textContent).not.toContain("Connect with Paperclip");
  });

  it("offers GitHub personal access token fallback when managed GitHub is withheld", async () => {
    const baseGithub = getConnectableAppDefinition("github")!;
    const githubWithoutManaged = {
      ...baseGithub,
      methods: baseGithub.methods.filter((method) => method.key !== "managed"),
      ownershipAvailability: {
        ...DEFAULT_OWNERSHIP_AVAILABILITY,
        platform_shared: false,
      },
    };
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [githubWithoutManaged],
      capabilities: {
        canCreateOrganizationGrant: true,
        canSetCompanyInstall: true,
      },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "github" });
    renderAppsConnect();

    let patButton: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      expect(host.textContent).toContain("GitHub sign-in is unavailable");
      patButton = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Personal access token (advanced)",
      );
      expect(patButton).toBeDefined();
    });

    flushSync(() => {
      patButton!.click();
    });

    await vi.waitFor(() => {
      expect(host.textContent).not.toContain("GitHub sign-in is unavailable");
      expect(host.querySelector('input[type="password"]')).not.toBeNull();
    });
  });

  it("defaults to managed Dreamdata sign-in when dreamdata.mcp is advertised and omits the agent instructions editor", async () => {
    vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({
      enableDreamdataConnector: true,
    } as never);
    const baseDreamdata = getConnectableAppDefinition("dreamdata")!;
    const dreamdataWithManaged = {
      ...baseDreamdata,
      ownershipAvailability: {
        ...DEFAULT_OWNERSHIP_AVAILABILITY,
        platform_shared: true,
      },
    };
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [dreamdataWithManaged],
      capabilities: {
        canCreateOrganizationGrant: true,
        canSetCompanyInstall: true,
      },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "dreamdata" });
    renderAppsConnect();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Connect Dreamdata");
      expect(host.textContent).toContain("Continue to sign in");
    });
    expect(host.querySelector('section[aria-label="Agent instructions"]')).toBeNull();
    expect(host.textContent).not.toContain("Tell agents to use Dreamdata");
  });

  it("offers Use your own OAuth app when managed dreamdata.mcp is unavailable and can switch to local DCR OAuth", async () => {
    vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({
      enableDreamdataConnector: true,
    } as never);
    const baseDreamdata = getConnectableAppDefinition("dreamdata")!;
    const dreamdataWithoutManaged = {
      ...baseDreamdata,
      methods: baseDreamdata.methods.filter((method) => method.key !== "managed"),
      ownershipAvailability: {
        ...DEFAULT_OWNERSHIP_AVAILABILITY,
        platform_shared: false,
      },
    };
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [dreamdataWithoutManaged],
      capabilities: {
        canCreateOrganizationGrant: true,
        canSetCompanyInstall: true,
      },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "dreamdata" });
    renderAppsConnect();

    let ownAppButton: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Dreamdata sign-in is unavailable");
      ownAppButton = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Use your own Dreamdata OAuth app",
      );
      expect(ownAppButton).toBeDefined();
    });

    flushSync(() => {
      ownAppButton!.click();
    });

    await vi.waitFor(() => {
      expect(host.textContent).not.toContain("Dreamdata sign-in is unavailable");
      expect(host.textContent).toContain("Client ID");
    });
    expect(host.querySelector('section[aria-label="Agent instructions"]')).toBeNull();
  });

  it("reaches Dreamdata local DCR OAuth directly via ?method=mcp-oauth when managed dreamdata.mcp is withheld", async () => {
    vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({
      enableDreamdataConnector: true,
    } as never);
    const baseDreamdata = getConnectableAppDefinition("dreamdata")!;
    const dreamdataWithoutManaged = {
      ...baseDreamdata,
      methods: baseDreamdata.methods.filter((method) => method.key !== "managed"),
      ownershipAvailability: {
        ...DEFAULT_OWNERSHIP_AVAILABILITY,
        platform_shared: false,
      },
    };
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [dreamdataWithoutManaged],
      capabilities: {
        canCreateOrganizationGrant: true,
        canSetCompanyInstall: true,
      },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "dreamdata", method: "mcp-oauth" });
    renderAppsConnect();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Connect Dreamdata");
      expect(host.textContent).toContain("Continue to sign in");
    });
    expect(host.textContent).not.toContain("Dreamdata sign-in is unavailable");
    expect(host.textContent).not.toContain("Connect with Paperclip");
  });
});

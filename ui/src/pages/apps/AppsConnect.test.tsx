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
    listConnections: vi.fn().mockResolvedValue({ connections: [] }),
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

  it("defaults Buffer setup to managed Cloud OAuth when buffer.mcp is advertised and omits the agent instructions editor", async () => {
    const buffer = {
      ...getConnectableAppDefinition("buffer")!,
      ownershipAvailability: {
        ...DEFAULT_OWNERSHIP_AVAILABILITY,
        platform_shared: true,
      },
    };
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
      expect(host.textContent).toContain("Continue to sign in");
    });
    expect(host.querySelector('input[type="password"][aria-label="Your Buffer key"]')).toBeNull();
    expect(host.querySelector('section[aria-label="Agent instructions"]')).toBeNull();
    expect(host.textContent).not.toContain("Tell agents to use Buffer");
  });

  it("offers Use a Buffer API key when managed buffer.mcp is unavailable and omits the agent instructions editor", async () => {
    const baseBuffer = getConnectableAppDefinition("buffer")!;
    const bufferWithoutManaged = {
      ...baseBuffer,
      methods: baseBuffer.methods.filter((method) => method.key !== "managed"),
      ownershipAvailability: {
        ...DEFAULT_OWNERSHIP_AVAILABILITY,
        platform_shared: false,
      },
    };
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [bufferWithoutManaged],
      capabilities: {
        canCreateOrganizationGrant: true,
        canSetCompanyInstall: true,
      },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "buffer" });
    renderAppsConnect();

    let apiKeyButton: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Buffer sign-in is unavailable");
      apiKeyButton = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Use a Buffer API key",
      );
      expect(apiKeyButton).toBeDefined();
    });

    flushSync(() => {
      apiKeyButton!.click();
    });

    await vi.waitFor(() => {
      expect(host.querySelector('input[type="password"][aria-label="Your Buffer key"]')).not.toBeNull();
    });
    expect(host.querySelector('a[href="https://publish.buffer.com/settings/api"]')).not.toBeNull();
    expect(host.textContent).not.toContain("Continue to sign in");
    expect(host.querySelector('section[aria-label="Agent instructions"]')).toBeNull();
    expect(host.textContent).not.toContain("Tell agents to use Buffer");

    // Switching from the API-key fallback to local DCR OAuth must not bounce
    // back to the Paperclip Cloud unavailable screen.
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

  it("reaches Buffer local DCR OAuth directly via ?method=mcp-oauth when managed buffer.mcp is withheld", async () => {
    const baseBuffer = getConnectableAppDefinition("buffer")!;
    const bufferWithoutManaged = {
      ...baseBuffer,
      methods: baseBuffer.methods.filter((method) => method.key !== "managed"),
      ownershipAvailability: {
        ...DEFAULT_OWNERSHIP_AVAILABILITY,
        platform_shared: false,
      },
    };
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [bufferWithoutManaged],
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

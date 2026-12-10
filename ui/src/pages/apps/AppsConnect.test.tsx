// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_OWNERSHIP_AVAILABILITY, getConnectableAppDefinition } from "@paperclipai/shared";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolsApi } from "@/api/tools";
import { aiConnectionsApi } from "@/api/ai-connections";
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
    create: vi.fn().mockResolvedValue({ connectionId: "spark-connection", grantId: "spark-grant", method: "api_key" }),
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

describe("AppsConnect SparkMaaS preset", () => {
  function fill(input: HTMLInputElement, value: string) {
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("saves the supplied credential separately from the endpoint and both model IDs", async () => {
    mocks.searchParams = new URLSearchParams({ source: "sparkmaas" });
    renderAppsConnect();
    await vi.waitFor(() => expect(host.textContent).toContain("SparkMaaS"));
    expect((host.querySelector('[aria-label="Provider URL"]') as HTMLInputElement).value).toBe("https://maas-api.cn-huabei-1.xf-yun.com/v2");
    expect((host.querySelector('[aria-label="Model IDs"]') as HTMLInputElement).value).toBe("spark-x2.6, spark-x2.6-4b");
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    fill(host.querySelector('input[type="password"]')!, "fixture-spark-key");
    await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false));
    flushSync(() => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await vi.waitFor(() => expect(aiConnectionsApi.create).toHaveBeenCalledWith("company-1", expect.objectContaining({
      provider: "openai", method: "api_key", apiKey: "fixture-spark-key", name: "Company SparkMaaS",
      routing: { kind: "gateway", protocol: "chat", auth: "bearer", baseUrl: "https://maas-api.cn-huabei-1.xf-yun.com/v2", models: [{ id: "spark-x2.6", label: "Spark-X2.6" }, { id: "spark-x2.6-4b", label: "Spark-X2.6-4B" }] },
    })));
    await vi.waitFor(() => expect((host.querySelector('input[type="password"]') as HTMLInputElement).value).toBe(""));
  });

  it("preserves saved URL and model overrides when reconnecting", async () => {
    vi.mocked(aiConnectionsApi.list).mockResolvedValueOnce({ canManageConnections: true, connections: [{
      id: "spark-existing", provider: "openai", method: "api_key", ownership: "personal", name: "My saved Spark",
      routing: { kind: "gateway", protocol: "chat", auth: "bearer", baseUrl: "https://maas-api.cn-huabei-1.xf-yun.com/v2/", models: [{ id: "spark-x2.6-4b" }] },
    }] } as never);
    mocks.searchParams = new URLSearchParams({ source: "sparkmaas", reconnect: "spark-existing" });
    renderAppsConnect();
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Provider URL"]')).not.toBeNull());
    expect((host.querySelector('[aria-label="Provider URL"]') as HTMLInputElement).value).toBe("https://maas-api.cn-huabei-1.xf-yun.com/v2/");
    expect((host.querySelector('[aria-label="Model IDs"]') as HTMLInputElement).value).toBe("spark-x2.6-4b");
    expect((host.querySelector('[aria-label="Provider URL"]') as HTMLInputElement).disabled).toBe(true);
  });
});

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
});

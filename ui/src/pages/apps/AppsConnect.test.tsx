// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_OWNERSHIP_AVAILABILITY, getConnectableAppDefinition } from "@paperclipai/shared";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiConnectionsApi } from "@/api/ai-connections";
import { environmentsApi } from "@/api/environments";
import { healthApi } from "@/api/health";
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

vi.mock("@/api/agentSetupProgress", () => ({
  agentSetupProgressApi: {
    start: vi.fn().mockRejectedValue(new Error("handoff disabled in unit test")),
    get: vi.fn(),
    consumeGitHubApp: vi.fn(),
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

describe("AppsConnect OpenAI Cancel", () => {
  const cancelButtons = () => Array.from(host.querySelectorAll("button"))
    .filter((button) => button.textContent?.trim() === "Cancel");
  const apiKeySwitch = () => host.querySelector<HTMLButtonElement>('button[aria-label="Use API key instead"]');

  beforeEach(() => {
    vi.mocked(toolsApi.listGallery).mockResolvedValueOnce({
      apps: [getConnectableAppDefinition("openai")!],
      capabilities: { canCreateOrganizationGrant: true, canSetCompanyInstall: true },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "openai" });
  });

  it.each([
    { state: "preparing", prompt: {} },
    { state: "code ready", prompt: { authorizationUrl: "https://example.test/device", code: "TEST-0000" } },
  ])("keeps one Cancel below the subscription controls when sign-in is $state", async ({ state, prompt }) => {
    vi.mocked(healthApi.get).mockResolvedValueOnce({
      status: "ok",
      deploymentMode: "local_trusted",
      localAiLoginSupported: true,
    });
    vi.mocked(environmentsApi.list).mockResolvedValueOnce([{
      id: "local-env",
      name: "Local",
      description: null,
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
      metadata: { defaultForInstance: true },
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }]);
    vi.mocked(aiConnectionsApi.startLocalLogin).mockResolvedValueOnce({
      sessionId: "openai-attempt",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    vi.mocked(aiConnectionsApi.checkLocalLogin).mockResolvedValueOnce({ status: "sign_in_required", ...prompt });
    renderAppsConnect();

    await vi.waitFor(() => {
      expect(aiConnectionsApi.checkLocalLogin).toHaveBeenCalledWith("company-1", expect.objectContaining({
        provider: "openai",
        localSessionId: "openai-attempt",
      }));
      if (state === "preparing") {
        expect(host.querySelector('[role="status"][aria-label="Preparing the sign-in"]')).not.toBeNull();
      } else {
        expect(host.querySelector('a[href="https://example.test/device"]')?.textContent).toContain("Sign in");
        expect(host.textContent).toContain(prompt.code);
      }
    });
    expect(cancelButtons()).toHaveLength(1);
    const [cancel] = cancelButtons();
    expect(cancel.disabled).toBe(false);
    expect(apiKeySwitch()!.compareDocumentPosition(cancel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    flushSync(() => cancel.click());
    expect(mocks.navigate).toHaveBeenCalledWith("/apps");
    expect(aiConnectionsApi.cancelLocalLogin).not.toHaveBeenCalled();
  });

  it("moves the single Cancel between the form and header when the method changes", async () => {
    renderAppsConnect();
    await vi.waitFor(() => expect(apiKeySwitch()).not.toBeNull());
    expect(cancelButtons()).toHaveLength(1);
    expect(apiKeySwitch()!.compareDocumentPosition(cancelButtons()[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    flushSync(() => apiKeySwitch()!.click());
    const subscriptionSwitch = host.querySelector<HTMLButtonElement>('button[aria-label="Use subscription instead"]')!;
    expect(cancelButtons()).toHaveLength(1);
    expect(cancelButtons()[0].compareDocumentPosition(subscriptionSwitch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    flushSync(() => subscriptionSwitch.click());
    expect(cancelButtons()).toHaveLength(1);
    expect(apiKeySwitch()!.compareDocumentPosition(cancelButtons()[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
    const links = () => Array.from(host.querySelectorAll("a")).map((link) => link.textContent?.trim());
    expect(host.querySelector('img[src="/brands/apps/antigravity.svg"]')).not.toBeNull();
    expect(host.textContent).toContain("Connection name");
    expect(links()).toContain("Sign in");
    expect(buttons()).not.toContain("Sign in to Antigravity");
    expect(buttons()).not.toContain("Back");
    expect(host.textContent).not.toContain("Connect Google");
  });

  it("shows only Use a Buffer API key on Buffer setup with no sign-in unavailable message or OAuth option", async () => {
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
    expect(host.textContent).not.toContain("Sign in with Buffer");
    expect(host.querySelector('section[aria-label="Agent instructions"]')).toBeNull();
    expect(host.textContent).not.toContain("Tell agents to use Buffer");

    const changeButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Change",
    );
    expect(changeButton).toBeDefined();
    flushSync(() => {
      changeButton!.click();
    });
    expect(host.textContent).not.toContain("Sign in with Buffer");
    expect(host.textContent).not.toContain("Buffer sign-in is unavailable");
  });

  it.each(["managed", "mcp-oauth"])("falls back directly to Buffer API key when a legacy ?method=%s param is requested", async (legacyMethod) => {
    const buffer = getConnectableAppDefinition("buffer")!;
    vi.mocked(toolsApi.listGallery).mockResolvedValue({
      apps: [buffer],
      capabilities: {
        canCreateOrganizationGrant: true,
        canSetCompanyInstall: true,
      },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "buffer", method: legacyMethod });
    renderAppsConnect();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Connect Buffer");
      expect(host.querySelector('input[type="password"][aria-label="Your Buffer key"]')).not.toBeNull();
    });
    expect(host.textContent).not.toContain("Buffer sign-in is unavailable");
    expect(host.textContent).not.toContain("Connect with Paperclip");
    expect(host.textContent).not.toContain("Continue to sign in");
  });

  it("offers GitHub personal access token and GitHub App fallbacks under Advanced when managed GitHub is withheld", async () => {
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

    let advancedButton: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      expect(host.textContent).toContain("GitHub sign-in is unavailable");
      advancedButton = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Advanced",
      );
      expect(advancedButton).toBeDefined();
    });

    flushSync(() => {
      advancedButton!.click();
    });

    let patButton: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      const buttons = Array.from(host.querySelectorAll("button"));
      patButton = buttons.find((button) =>
        button.textContent?.includes("Personal access token (advanced)"),
      );
      const githubAppButton = buttons.find((button) =>
        button.textContent?.includes("GitHub App (Bot identity)"),
      );
      expect(patButton).toBeDefined();
      expect(githubAppButton).toBeDefined();
    });

    flushSync(() => {
      patButton!.click();
    });

    await vi.waitFor(() => {
      expect(host.textContent).not.toContain("GitHub sign-in is unavailable");
      expect(host.querySelector('input[type="password"]')).not.toBeNull();
    });
  });

  it("submits GitHub App (Bot identity) credentials cleanly when clicking Connect", async () => {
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
    vi.mocked(toolsApi.connectApp).mockResolvedValue({
      application: { id: "app-1", name: "GitHub", slug: "github" },
      connection: { id: "conn-1", name: "GitHub", authKind: "api_key" },
    } as never);
    mocks.searchParams = new URLSearchParams({ source: "github", method: "github-app" });
    renderAppsConnect();

    let manualAdvancedButton: HTMLButtonElement | undefined;
    await vi.waitFor(() => {
      expect(host.textContent).toContain("GitHub App (Bot identity)");
      manualAdvancedButton = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent?.includes("Advanced — enter App ID & private key manually"),
      );
      expect(manualAdvancedButton).toBeDefined();
    });

    flushSync(() => {
      manualAdvancedButton!.click();
    });

    const appIdInput = host.querySelector<HTMLInputElement>("#github-app-id");
    const privateKeyInput = host.querySelector<HTMLTextAreaElement>("#github-app-private-key");
    expect(appIdInput).not.toBeNull();
    expect(privateKeyInput).not.toBeNull();

    const setInputValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    flushSync(() => {
      setInputValue(appIdInput!, "123456");
      privateKeyInput!.focus();
      setInputValue(privateKeyInput!, "-----BEGIN PRIVATE KEY-----\n");
    });

    // While focused, multi-step entry stays editable in the textarea
    const activeTextarea = host.querySelector<HTMLTextAreaElement>("#github-app-private-key");
    expect(activeTextarea?.tagName).toBe("TEXTAREA");

    flushSync(() => {
      setInputValue(activeTextarea!, "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----");
      activeTextarea!.blur();
    });

    // Once blurred, the private key is masked like a password field and exposes no plaintext in the DOM
    const maskedKeyInput = host.querySelector<HTMLInputElement>('input[type="password"][aria-label="GitHub App Private Key (PEM)"]');
    expect(maskedKeyInput).not.toBeNull();
    expect(host.textContent).not.toContain("-----BEGIN PRIVATE KEY-----");

    const showButton = host.querySelector<HTMLButtonElement>('button[aria-label="Show private key"]');
    expect(showButton).not.toBeNull();
    flushSync(() => {
      showButton!.click();
    });
    expect(host.querySelector<HTMLTextAreaElement>("#github-app-private-key")?.value).toContain("-----BEGIN PRIVATE KEY-----");

    const hideButton = host.querySelector<HTMLButtonElement>('button[aria-label="Hide private key"]');
    expect(hideButton).not.toBeNull();
    flushSync(() => {
      hideButton!.click();
    });
    expect(host.querySelector<HTMLInputElement>('input[type="password"][aria-label="GitHub App Private Key (PEM)"]')).not.toBeNull();

    const connectButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Connect",
    );
    expect(connectButton).toBeDefined();
    expect(connectButton!.disabled).toBe(false);

    flushSync(() => {
      connectButton!.click();
    });

    await vi.waitFor(() => {
      expect(toolsApi.connectApp).toHaveBeenCalledWith(
        "company-1",
        expect.objectContaining({
          galleryKey: "github",
          connectionMethodKey: "github-app",
          configValues: expect.objectContaining({ appId: "123456" }),
          credentialValues: expect.objectContaining({
            "credentials.privateKey": "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----",
          }),
        }),
      );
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

  it("falls back directly to combined local OAuth when managed dreamdata.mcp is unavailable", async () => {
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

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Connect Dreamdata");
      expect(host.textContent).toContain("Continue to Dreamdata");
    });
    expect(host.textContent).not.toContain("Dreamdata sign-in is unavailable");
    expect(host.querySelector('section[aria-label="Agent instructions"]')).toBeNull();
  });

  it("reaches Dreamdata local OAuth directly via ?method=mcp-oauth when managed dreamdata.mcp is withheld", async () => {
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
      expect(host.textContent).toContain("Continue to Dreamdata");
    });
    expect(host.textContent).not.toContain("Dreamdata sign-in is unavailable");
    expect(host.textContent).not.toContain("Connect with Paperclip");
  });
});

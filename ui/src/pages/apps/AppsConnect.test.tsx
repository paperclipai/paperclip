// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_OWNERSHIP_AVAILABILITY, getConnectableAppDefinition } from "@paperclipai/shared";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolsApi } from "@/api/tools";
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

it("places Cancel after the OpenAI subscription fields and in the header for an API key", async () => {
  const openai = getConnectableAppDefinition("openai")!;
  vi.mocked(toolsApi.listGallery).mockResolvedValue({
    apps: [openai],
    capabilities: { canCreateOrganizationGrant: true, canSetCompanyInstall: true },
  } as never);
  mocks.searchParams = new URLSearchParams({ source: "openai" });
  renderAppsConnect();

  const cancelButtons = () => Array.from(host.querySelectorAll("button"))
    .filter((button) => button.textContent?.trim() === "Cancel");
  const apiKeySwitch = () => host.querySelector<HTMLButtonElement>('button[aria-label="Use API key instead"]');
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
  flushSync(() => cancelButtons()[0].click());
  expect(mocks.navigate).toHaveBeenCalledWith("/apps");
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

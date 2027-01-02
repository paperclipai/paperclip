// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectToolAppResult, ToolConnection } from "@paperclipai/shared";
import { ConnectionSetupFlow } from "./ConnectionSetupFlow";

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
  connectApp: vi.fn(),
  finishApp: vi.fn(),
  probeGenericMcp: vi.fn(),
  startOAuth: vi.fn(),
  getConnection: vi.fn(),
  putConnectionInstalls: vi.fn(),
  listAgents: vi.fn(),
}));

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
vi.mock("@/hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => null,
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
    connectApp: (...args: unknown[]) => fixture.connectApp(...args),
    finishApp: (...args: unknown[]) => fixture.finishApp(...args),
    probeGenericMcp: (...args: unknown[]) => fixture.probeGenericMcp(...args),
    startOAuth: (...args: unknown[]) => fixture.startOAuth(...args),
    putConnectionInstalls: (...args: unknown[]) => fixture.putConnectionInstalls(...args),
    getConnection: (...args: unknown[]) => fixture.getConnection(...args),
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

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

const CALLBACK_URL = "https://paperclip.example/api/tools/oauth/callback";
const DREAMDATA_URL = "https://mcp.dreamdata.io/mcp";

function draftConnection(
  id: string,
  credentialPolicy: ToolConnection["credentialPolicy"] = "shared",
): ToolConnection {
  return {
    id,
    companyId: "company-1",
    applicationId: `app-${id}`,
    name: "mcp.dreamdata.io/mcp",
    status: "draft",
    enabled: false,
    authKind: "oauth",
    transport: "mcp_remote",
    credentialPolicy,
    credentialSource: "paperclip_vault",
    config: { url: DREAMDATA_URL },
    transportConfig: {},
  } as unknown as ToolConnection;
}

function oauthConnectResult(
  id: string,
  credentialPolicy: ToolConnection["credentialPolicy"] = "shared",
  startUrl: string | null = null,
): ConnectToolAppResult {
  const connection = draftConnection(id, credentialPolicy);
  return {
    connectionId: id,
    connection,
    application: { id: `app-${id}`, name: "mcp.dreamdata.io/mcp" },
    auth: {
      kind: "oauth",
      startUrl,
      manualClientRequired: false,
    },
    actions: { readOnly: [], canMakeChanges: [] },
  } as unknown as ConnectToolAppResult;
}

function dcrRejectedError(connectionId?: string) {
  return Object.assign(new Error("The authorization server rejected Paperclip's callback URL."), {
    status: 502,
    body: {
      error: "The authorization server rejected Paperclip's callback URL.",
      details: {
        code: "oauth_dynamic_client_registration_failed",
        providerError: "invalid_redirect_uri",
        status: 400,
        ...(connectionId ? { connectionId } : {}),
      },
    },
  });
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }
}

async function renderFlow(props: Partial<React.ComponentProps<typeof ConnectionSetupFlow>> = {}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ConnectionSetupFlow host="page" {...props} />
      </QueryClientProvider>,
    );
  });
  await settle();
}

function findButton(label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!button) {
    throw new Error(`Button "${label}" not found. Available: ${[...container.querySelectorAll("button")].map((b) => b.textContent?.trim()).join(", ")}`);
  }
  return button as HTMLButtonElement;
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  await act(async () => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  fixture.companyId = "company-1";
  fixture.search = `link=${encodeURIComponent(DREAMDATA_URL)}`;
  fixture.params = {};
  fixture.listGallery.mockResolvedValue({
    apps: [],
    oauthCallbackUrl: CALLBACK_URL,
    capabilities: { canCreateOrganizationGrant: true, canSetCompanyInstall: true },
  });
  fixture.listApplications.mockResolvedValue({ applications: [] });
  fixture.listConnections.mockResolvedValue({ connections: [] });
  fixture.listAgents.mockResolvedValue([]);
  fixture.putConnectionInstalls.mockResolvedValue({});
  fixture.probeGenericMcp.mockImplementation(() => new Promise(() => undefined));
  vi.spyOn(window, "open").mockReturnValue({
    close: vi.fn(),
    closed: false,
    location: { href: "" },
  } as unknown as Window);

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  vi.restoreAllMocks();
});

describe("ConnectionSetupFlow — generic MCP OAuth recovery and draft resume", () => {
  it("reopens entry with callback URL and client fields after DCR rejection and resumes the saved draft on retry", async () => {
    fixture.connectApp
      .mockResolvedValueOnce(oauthConnectResult("conn-draft-1", "shared", null))
      .mockResolvedValueOnce(oauthConnectResult("conn-draft-1", "shared", "https://authenticate.dreamdata.io/authorize"));
    fixture.startOAuth.mockRejectedValueOnce(dcrRejectedError("conn-draft-1"));

    await renderFlow();

    await act(async () => {
      findButton("Check link").click();
    });
    await settle();

    expect(fixture.startOAuth).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("This server didn't allow Paperclip's callback URL");
    expect(container.textContent).not.toContain("Paperclip is temporarily unavailable");
    expect(container.textContent).toContain(CALLBACK_URL);

    const clientIdInput = container.querySelector<HTMLInputElement>("#generic-mcp-client-id");
    expect(clientIdInput, "expected manual OAuth client ID input to be visible").not.toBeNull();

    await setInputValue(clientIdInput!, "dreamdata-client-1");
    await act(async () => {
      findButton("Check link").click();
    });
    await settle();

    expect(fixture.connectApp).toHaveBeenCalledTimes(2);
    expect(fixture.connectApp.mock.calls[1]).toEqual([
      "company-1",
      expect.objectContaining({
        link: DREAMDATA_URL,
        authMode: "oauth",
        resumeConnectionId: "conn-draft-1",
        oauthClient: { clientId: "dreamdata-client-1" },
      }),
    ]);
  });

  it("starts a fresh draft instead of resuming when the user changes credential ownership before retrying", async () => {
    fixture.connectApp
      .mockResolvedValueOnce(oauthConnectResult("conn-draft-org", "shared", null))
      .mockResolvedValueOnce(oauthConnectResult("conn-draft-personal", "per_user", "https://authenticate.dreamdata.io/authorize"));
    fixture.startOAuth.mockRejectedValueOnce(dcrRejectedError("conn-draft-org"));

    await renderFlow();

    await act(async () => {
      findButton("Check link").click();
    });
    await settle();

    expect(container.textContent).toContain("This server didn't allow Paperclip's callback URL");

    // Expand access defaults and switch from "Any human in the organization" (organization) to "Just me" (user).
    await act(async () => {
      findButton("Change").click();
    });
    await settle();

    const justMeOption = [...container.querySelectorAll('[role="radio"]')].find(
      (item) => item.textContent?.includes("Just me"),
    ) as HTMLElement | undefined;
    expect(justMeOption, "expected personal access radio option").toBeDefined();
    await act(async () => {
      justMeOption!.click();
    });
    await settle();

    const clientIdInput = container.querySelector<HTMLInputElement>("#generic-mcp-client-id")!;
    await setInputValue(clientIdInput, "dreamdata-personal-client");
    await act(async () => {
      findButton("Check link").click();
    });
    await settle();

    expect(fixture.connectApp).toHaveBeenCalledTimes(2);
    const retryPayload = fixture.connectApp.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(retryPayload.resumeConnectionId).toBeUndefined();
    expect(retryPayload.grantKind).toBe("user");
    expect(retryPayload.oauthClient).toEqual({ clientId: "dreamdata-personal-client" });
  });

  it("clears the saved draft after 404 or connection_setup_not_incomplete so the next retry starts fresh", async () => {
    const staleNotIncompleteError = Object.assign(
      new Error("Connection setup is no longer incomplete."),
      {
        status: 409,
        body: {
          error: "Connection setup is no longer incomplete.",
          details: { code: "connection_setup_not_incomplete" },
        },
      },
    );
    const missingDraftError = Object.assign(new Error("Connection not found."), {
      status: 404,
      body: { error: "Connection not found." },
    });

    fixture.connectApp
      .mockRejectedValueOnce(dcrRejectedError("conn-draft-stale-1"))
      .mockRejectedValueOnce(staleNotIncompleteError)
      .mockRejectedValueOnce(dcrRejectedError("conn-draft-stale-2"))
      .mockRejectedValueOnce(missingDraftError)
      .mockResolvedValueOnce(oauthConnectResult("conn-draft-fresh", "shared", "https://authenticate.dreamdata.io/authorize"));

    await renderFlow();

    // 1. Initial attempt fails DCR and records conn-draft-stale-1.
    await act(async () => {
      findButton("Check link").click();
    });
    await settle();

    // 2. Retry sends resumeConnectionId: conn-draft-stale-1, receives connection_setup_not_incomplete, and clears it.
    await act(async () => {
      findButton("Check link").click();
    });
    await settle();
    expect(fixture.connectApp.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ resumeConnectionId: "conn-draft-stale-1" }),
    );

    // 3. Next attempt starts fresh (no resumeConnectionId) and records conn-draft-stale-2.
    await act(async () => {
      findButton("Check link").click();
    });
    await settle();
    expect((fixture.connectApp.mock.calls[2]?.[1] as Record<string, unknown>).resumeConnectionId).toBeUndefined();

    // 4. Retry sends resumeConnectionId: conn-draft-stale-2, receives 404, and clears it.
    await act(async () => {
      findButton("Check link").click();
    });
    await settle();
    expect(fixture.connectApp.mock.calls[3]?.[1]).toEqual(
      expect.objectContaining({ resumeConnectionId: "conn-draft-stale-2" }),
    );

    // 5. Final retry omits resumeConnectionId and succeeds with a fresh draft.
    await act(async () => {
      findButton("Check link").click();
    });
    await settle();
    expect((fixture.connectApp.mock.calls[4]?.[1] as Record<string, unknown>).resumeConnectionId).toBeUndefined();
  });

  it("auto-detects OAuth in the background, pre-fills editable display name, and submits the edited name", async () => {
    fixture.search = `link=${encodeURIComponent("https://api.spreadjam.com/mcp")}`;
    fixture.probeGenericMcp.mockResolvedValue({
      endpointUrl: "https://api.spreadjam.com/mcp",
      detectedAuth: "oauth_auto",
      registrationMethod: "dcr",
      authorizationHost: "api.spreadjam.com",
      issuer: "https://api.spreadjam.com",
      suggestedName: "Jam",
      toolCount: null,
      oauthCallbackUrl: CALLBACK_URL,
    });
    fixture.connectApp.mockResolvedValue(oauthConnectResult("conn-jam-1", "shared", "https://api.spreadjam.com/oauth/authorize"));

    await renderFlow({ byoOnly: true });

    expect(fixture.probeGenericMcp).toHaveBeenCalledWith("company-1", { link: "https://api.spreadjam.com/mcp" });
    expect(container.textContent).toContain("Browser sign-in detected at api.spreadjam.com");
    expect(container.textContent).toContain("Server URL");
    expect(container.textContent).not.toContain("Pick app");

    const nameInput = container.querySelector<HTMLInputElement>("#generic-mcp-name");
    expect(nameInput).toBeTruthy();
    expect(nameInput?.value).toBe("Jam");

    await setInputValue(nameInput!, "SpreadJam");
    await act(async () => {
      findButton("Check link").click();
    });
    await settle();

    expect(fixture.connectApp).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        link: "https://api.spreadjam.com/mcp",
        name: "SpreadJam for the organization",
      }),
    );
  });

  it("auto-reveals the key input when the background probe detects bearer auth", async () => {
    fixture.probeGenericMcp.mockResolvedValue({
      endpointUrl: DREAMDATA_URL,
      detectedAuth: "bearer",
      registrationMethod: null,
      authorizationHost: null,
      issuer: null,
      suggestedName: null,
      toolCount: null,
      oauthCallbackUrl: CALLBACK_URL,
    });

    await renderFlow({ byoOnly: true });

    expect(container.querySelector<HTMLInputElement>("#generic-mcp-key")).toBeTruthy();
    expect(container.textContent).toContain("key or token");
  });

  it("resumes a saved custom MCP draft via ?resume=<id>&editAuth=1 without a gallery entry", async () => {
    const savedDraft = draftConnection("conn-saved-1", "shared");
    savedDraft.name = "SpreadJam";
    savedDraft.config = { url: "https://api.spreadjam.com/mcp", unverifiedServer: true };
    fixture.search = "resume=conn-saved-1&editAuth=1";
    fixture.getConnection.mockResolvedValue(savedDraft);
    fixture.listConnections.mockResolvedValue({ connections: [savedDraft] });
    fixture.listApplications.mockResolvedValue({
      applications: [{ id: savedDraft.applicationId, companyId: "company-1", name: "SpreadJam", type: "mcp_remote", status: "draft" }],
    });
    fixture.connectApp.mockResolvedValue({
      connectionId: savedDraft.id,
      connection: { ...savedDraft, status: "active", enabled: true },
      application: { id: savedDraft.applicationId, name: "SpreadJam" },
      auth: null,
      actions: { readOnly: [], canMakeChanges: [] },
    });

    await renderFlow({ byoOnly: true });

    expect(container.textContent).toContain("https://api.spreadjam.com/mcp");
    expect(container.textContent).toContain("How does this server sign in?");
    expect(container.textContent).not.toContain("This setup can’t be resumed");

    // Switch to Key or token and enter an API key; submit resumes the exact draft.
    const keyOption = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((el) =>
      el.textContent?.includes("Key or token"),
    );
    expect(keyOption).toBeTruthy();
    await act(async () => {
      keyOption!.click();
    });
    const keyInput = container.querySelector<HTMLInputElement>("#generic-mcp-key");
    expect(keyInput).toBeTruthy();
    await setInputValue(keyInput!, "sk_live_test");
    await act(async () => {
      findButton("Check link").click();
    });
    await settle();

    expect(fixture.connectApp).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        link: "https://api.spreadjam.com/mcp",
        authMode: "bearer",
        resumeConnectionId: "conn-saved-1",
      }),
    );
  });

  it("renders a clean OAuth waiting screen without duplicate unverified badges and polls after opening in a new tab", async () => {
    vi.useFakeTimers();
    try {
      fixture.search = `link=${encodeURIComponent("https://api.spreadjam.com/mcp")}`;
      fixture.connectApp.mockResolvedValue(
        oauthConnectResult("conn-poll-1", "shared", "https://api.spreadjam.com/oauth/authorize"),
      );
      fixture.getConnection
        .mockResolvedValueOnce({ ...draftConnection("conn-poll-1", "shared"), status: "draft", firstSignInPending: true })
        .mockResolvedValueOnce({ ...draftConnection("conn-poll-1", "shared"), status: "active", enabled: true, firstSignInPending: false });

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <ConnectionSetupFlow host="page" byoOnly />
          </QueryClientProvider>,
        );
      });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await Promise.resolve(); });

      await act(async () => {
        findButton("Check link").click();
      });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await Promise.resolve(); });

      // Must show Unverified server badge only ONCE, not duplicated.
      const unverifiedMatches = (container.textContent ?? "").match(/Unverified server/g) ?? [];
      expect(unverifiedMatches).toHaveLength(1);
      // Must not talk about choosing a workspace for generic MCP servers.
      expect(container.textContent).not.toContain("choose a workspace");
      // Must not render a dead disabled "Opening …" button alongside the new-tab link.
      expect(container.textContent).not.toMatch(/Opening .*\u2026/);

      const newTabLink = [...container.querySelectorAll("a")].find((a) =>
        a.textContent?.includes("Open sign-in in a new tab"),
      );
      expect(newTabLink).toBeTruthy();

      // Clicking "Open sign-in in a new tab" drops the popup ref; polling must STILL detect activation.
      await act(async () => {
        newTabLink!.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      expect(fixture.getConnection).toHaveBeenCalledWith("conn-poll-1", { fresh: true });
      expect(fixture.navigate).toHaveBeenCalledWith("/apps/conn-poll-1/permissions");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Check link enabled in auto mode when reconnecting an archived api_key connection without editAuth=1", async () => {
    fixture.search = "byo=1&applicationId=app-1&reconnect=conn-archived-1";
    const archivedConnection = {
      ...draftConnection("conn-archived-1", "shared"),
      applicationId: "app-1",
      status: "archived",
      authKind: "api_key",
      name: "Bla",
      config: { url: "https://api.example.com/mcp", unverifiedServer: true },
      transportConfig: { url: "https://api.example.com/mcp", unverifiedServer: true },
    };
    fixture.listApplications.mockResolvedValue({
      applications: [{ id: "app-1", applicationKey: "app-gallery:link:app-1", name: "Bla" }],
    });
    fixture.listConnections.mockResolvedValue({ connections: [archivedConnection] });
    fixture.getConnection.mockResolvedValue(archivedConnection);
    fixture.probeGenericMcp.mockResolvedValue({
      endpointUrl: "https://api.example.com/mcp",
      detectedAuth: "none",
      registrationMethod: null,
      authorizationHost: null,
      issuer: null,
      suggestedName: "Bla",
      toolCount: 1,
      oauthCallbackUrl: CALLBACK_URL,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectionSetupFlow host="page" byoOnly />
        </QueryClientProvider>,
      );
    });
    await settle();

    const checkButton = findButton("Check link") as HTMLButtonElement;
    expect(checkButton.disabled).toBe(false);
  });

  it("preserves existing agent installs and passes preserveExistingAccess when changing sign-in method on an active custom MCP connection", async () => {
    fixture.search = "byo=1&reconnect=conn-active-1&editAuth=1";
    const activeConnection = {
      ...draftConnection("conn-active-1", "shared"),
      applicationId: "app-active-1",
      status: "active",
      enabled: true,
      firstSignInPending: false,
      authKind: "oauth",
      name: "SpreadJam",
      config: { url: "https://api.spreadjam.com/mcp", unverifiedServer: true },
      transportConfig: { url: "https://api.spreadjam.com/mcp", unverifiedServer: true },
    };
    fixture.listApplications.mockResolvedValue({
      applications: [{ id: "app-active-1", applicationKey: "app-gallery:link:app-active-1", name: "SpreadJam" }],
    });
    fixture.listConnections.mockResolvedValue({ connections: [activeConnection] });
    fixture.getConnection.mockResolvedValue(activeConnection);
    fixture.connectApp.mockResolvedValue({
      connectionId: "conn-active-1",
      connection: {
        ...activeConnection,
        authKind: "api_key",
        config: { ...activeConnection.config, mcpPreserveAccess: true },
      },
      application: { id: "app-active-1", name: "SpreadJam" },
      auth: { kind: "api_key", startUrl: null, manualClientRequired: false },
      actions: { readOnly: [{ catalogEntryId: "entry-1", name: "get_me" }], canMakeChanges: [] },
      catalog: [{ id: "entry-1", name: "get_me", status: "active" }],
    });
    fixture.finishApp.mockResolvedValue({ connection: activeConnection });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectionSetupFlow host="page" byoOnly />
        </QueryClientProvider>,
      );
    });
    await settle();

    expect(container.textContent).toContain("Your existing agent access and action permissions will stay unchanged.");

    const bearerRadio = [...container.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Key or token"),
    ) as HTMLElement | undefined;
    expect(bearerRadio).toBeDefined();
    await act(async () => {
      bearerRadio!.click();
    });
    await settle();

    const keyInput = container.querySelector<HTMLInputElement>("#generic-mcp-key");
    expect(keyInput).not.toBeNull();
    await setInputValue(keyInput!, "sk_live_replacement");

    await act(async () => {
      findButton("Check link").click();
    });
    await settle();

    expect(fixture.finishApp).toHaveBeenCalledWith(
      "company-1",
      "conn-active-1",
      expect.objectContaining({ preserveExistingAccess: true }),
    );
    expect(fixture.putConnectionInstalls).not.toHaveBeenCalled();
  });

  it("displays the Cloud MCP OAuth relay callback URL when advertised by the gallery", async () => {
    const relayCallbackUrl = "https://my.paperclip.app/v1/connector/oauth/mcp/callback";
    fixture.listGallery.mockResolvedValue({
      apps: [],
      oauthCallbackUrl: CALLBACK_URL,
      mcpOAuthCallbackUrl: relayCallbackUrl,
      capabilities: { canCreateOrganizationGrant: true, canSetCompanyInstall: true },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConnectionSetupFlow host="page" byoOnly />
        </QueryClientProvider>,
      );
    });
    await settle();

    await act(async () => {
      findButton("Change").click();
    });
    await settle();

    const oauthRadio = [...container.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Browser sign-in"),
    ) as HTMLElement | undefined;
    expect(oauthRadio).toBeDefined();
    await act(async () => {
      oauthRadio!.click();
    });
    await settle();

    await act(async () => {
      findButton("Use your own client ID").click();
    });
    await settle();

    expect(container.textContent).toContain(relayCallbackUrl);
    expect(container.textContent).not.toContain(CALLBACK_URL);
  });

  it("shows the saved direct callback while reusing an existing manual client on reconnect/editAuth, and switches to the relay callback for a new client ID", async () => {
    const relayCallbackUrl = "https://my.paperclip.app/v1/connector/oauth/mcp/callback";
    const savedManual = {
      ...draftConnection("conn-manual-1", "shared"),
      status: "active",
      enabled: true,
      authKind: "oauth",
      ownership: "customer",
      config: {
        url: DREAMDATA_URL,
        unverifiedServer: true,
        oauth: {
          clientId: "existing-manual-client-1",
          clientRegistrationSource: "manual",
          clientRedirectUri: CALLBACK_URL,
        },
      },
    };
    fixture.search = "byo=1&reconnect=conn-manual-1&editAuth=1";
    fixture.listGallery.mockResolvedValue({
      apps: [],
      oauthCallbackUrl: CALLBACK_URL,
      mcpOAuthCallbackUrl: relayCallbackUrl,
      capabilities: { canCreateOrganizationGrant: true, canSetCompanyInstall: true },
    });
    fixture.probeGenericMcp.mockResolvedValue({
      endpointUrl: DREAMDATA_URL,
      detectedAuth: "oauth_manual",
      registrationMethod: null,
      authorizationHost: "authenticate.dreamdata.io",
      issuer: "https://authenticate.dreamdata.io/oauth/2.1",
      suggestedName: "Dreamdata",
      toolCount: null,
      oauthCallbackUrl: relayCallbackUrl,
    });
    fixture.getConnection.mockResolvedValue(savedManual);
    fixture.listConnections.mockResolvedValue({ connections: [savedManual] });
    fixture.listApplications.mockResolvedValue({
      applications: [{ id: savedManual.applicationId, applicationKey: `app-gallery:link:${savedManual.applicationId}`, companyId: "company-1", name: "Dreamdata", type: "mcp_http", status: "active" }],
    });

    await renderFlow({ byoOnly: true });

    const clientIdInput = container.querySelector<HTMLInputElement>("#generic-mcp-client-id");
    expect(clientIdInput?.value).toBe("existing-manual-client-1");
    // While reusing the existing manual client ID, show its saved direct callback (not the relay URL).
    expect(container.textContent).toContain(CALLBACK_URL);
    expect(container.textContent).not.toContain(relayCallbackUrl);

    // Replacing the client ID with a new one switches the displayed callback to the relay URL.
    await setInputValue(clientIdInput!, "brand-new-relay-client-2");
    await settle();
    expect(container.textContent).toContain(relayCallbackUrl);
    expect(container.textContent).not.toContain(CALLBACK_URL);
  });

  it("adds a second account to an existing custom MCP application instead of reconnecting the first", async () => {
    fixture.search = `applicationId=app-1&name=Acme+MCP&link=${encodeURIComponent(DREAMDATA_URL)}`;
    fixture.listApplications.mockResolvedValue({
      applications: [{ id: "app-1", applicationKey: "app-gallery:link:app-1", name: "Acme MCP" }],
    });
    fixture.listConnections.mockResolvedValue({
      connections: [{ ...draftConnection("conn-1"), applicationId: "app-1", status: "active", enabled: true }],
    });
    fixture.connectApp.mockResolvedValue(oauthConnectResult("conn-2"));

    await renderFlow({ byoOnly: true });
    await act(async () => findButton("Check link").click());
    await settle();

    expect(fixture.connectApp).toHaveBeenCalledTimes(1);
    const payload = fixture.connectApp.mock.calls[0]![1];
    expect(payload).toMatchObject({ applicationId: "app-1", link: DREAMDATA_URL });
    expect(payload).not.toHaveProperty("reconnectConnectionId");
    expect(payload).not.toHaveProperty("resumeConnectionId");
  });
});

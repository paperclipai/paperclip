// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConnectableAppDefinition, type ToolApplication, type ToolConnection } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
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
  startOAuth: vi.fn(),
  cancelFirstSignIn: vi.fn(),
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
vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => false,
}));
vi.mock("@/hooks/useChatConnectorsEnabled", () => ({
  useChatConnectorsEnabled: () => ({ enabled: false }),
  chatProviderVisible: () => true,
}));
vi.mock("@/hooks/useMemoryConnectorsEnabled", () => ({
  useMemoryConnectorsEnabled: () => ({ loaded: true, enabled: false }),
}));
vi.mock("@/hooks/useConnectorAvailability", () => ({
  useConnectorAvailability: () => ({ loaded: true, failed: false, enabled: () => true }),
}));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => <a href={to} {...props}>{children}</a>,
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
    startOAuth: (...args: unknown[]) => fixture.startOAuth(...args),
    cancelFirstSignIn: (...args: unknown[]) => fixture.cancelFirstSignIn(...args),
    putConnectionInstalls: (...args: unknown[]) => fixture.putConnectionInstalls(...args),
    getConnection: (...args: unknown[]) => fixture.getConnection(...args),
    getCloudConnectorEnrollment: vi.fn(),
    startCloudConnectorEnrollment: vi.fn(),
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

const ELEVENLABS = getConnectableAppDefinition("elevenlabs")!;

const ELEVENLABS_APP = {
  id: "app-elevenlabs-1",
  companyId: "company-1",
  applicationKey: "app-gallery:elevenlabs",
  name: "ElevenLabs",
  status: "draft",
} as ToolApplication;

const ELEVENLABS_OAUTH_DRAFT = {
  id: "conn-elevenlabs-oauth-1",
  companyId: "company-1",
  applicationId: ELEVENLABS_APP.id,
  name: "ElevenLabs for the organization",
  status: "draft",
  authKind: "oauth",
  credentialPolicy: "shared",
  transport: "mcp_remote",
  config: {
    sourceTemplateKey: "elevenlabs",
    connectionMethodKey: "mcp-oauth",
    url: "https://api.elevenlabs.io/v1/mcp",
  },
} as unknown as ToolConnection;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function renderFlow() {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ConnectionSetupFlow host="page" />
      </QueryClientProvider>,
    );
  });
}

function clickButton(label: RegExp) {
  const button = [...container.querySelectorAll("button")].find((candidate) =>
    label.test(candidate.textContent ?? ""),
  );
  expect(button, `button matching ${label}`).toBeTruthy();
  flushSync(() => {
    button!.click();
  });
}

function selectChoice(label: RegExp) {
  const option = [...container.querySelectorAll("button, label, [role='radio']")].find((candidate) =>
    label.test(candidate.textContent ?? ""),
  ) as HTMLElement | undefined;
  expect(option, `choice matching ${label}`).toBeTruthy();
  flushSync(() => {
    const input = option!.querySelector<HTMLInputElement>("input[type='radio']");
    if (input) input.click();
    else option!.click();
  });
}

describe("ConnectionSetupFlow ElevenLabs regressions", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    fixture.params = { appKey: "elevenlabs", step: "key" };
    fixture.search = "";
    fixture.navigate.mockReset();
    fixture.pushToast.mockReset();
    fixture.listGallery.mockResolvedValue({ apps: [ELEVENLABS], pluginApps: [] });
    fixture.listApplications.mockResolvedValue({ applications: [] });
    fixture.listConnections.mockResolvedValue({ connections: [] });
    fixture.listAgents.mockResolvedValue([]);
    fixture.putConnectionInstalls.mockResolvedValue({ installs: [] });
    fixture.cancelFirstSignIn.mockResolvedValue({ removed: true });
    fixture.connectApp.mockReset();
    fixture.startOAuth.mockReset();
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    queryClient?.clear();
  });

  it("renders pre-connect guidance and warnings for Global and EU OAuth and surfaces CIMD error instead of hanging on Preparing", async () => {
    const cimdReason =
      "This provider uses OAuth Client ID Metadata Documents (CIMD), which requires a public HTTPS Paperclip URL. Use a public HTTPS instance or connect with an API key instead.";
    fixture.connectApp.mockResolvedValue({
      connectionId: ELEVENLABS_OAUTH_DRAFT.id,
      application: ELEVENLABS_APP,
      connection: ELEVENLABS_OAUTH_DRAFT,
      catalog: [],
      actions: { readOnly: [], canMakeChanges: [] },
      suggestedDefaults: { access: "all_agents", askFirstRiskLevels: [] },
      auth: {
        kind: "oauth",
        startUrl: null,
        manualClientRequired: true,
        manualClientReason: cimdReason,
      },
    });

    renderFlow();
    await settle();

    // Global OAuth pre-connect guidance & warnings
    expect(container.textContent).toContain("public HTTPS Paperclip instance for OAuth CIMD");
    expect(container.textContent).toContain("does not support per-OAuth-token credit caps");
    expect(container.textContent).toContain("Restrict access to a dedicated agent");

    // Open Advanced disclosure and switch to EU OAuth
    clickButton(/^Change$/i);
    await settle();
    selectChoice(/EU Residency, TTS/i);
    await settle();
    expect(container.textContent).toContain("public HTTPS Paperclip instance for OAuth CIMD");
    expect(container.textContent).toContain("does not support per-OAuth-token credit caps");
    expect(container.textContent).toContain("Requires an ElevenLabs EU data-residency account");

    // Clicking Continue to sign in on localhost does not hang on "Preparing secure sign-in" / "Preparing…"
    clickButton(/Continue to sign in/i);
    await settle();

    expect(container.textContent).not.toContain("Preparing secure sign-in");
    expect(container.textContent).toContain("ElevenLabs couldn’t connect");
    expect(container.textContent).toContain(cimdReason);
    expect(container.textContent).toContain("Try again");
  });

  it("uses appearance-none on the Data residency select and renders actionable 422 invalid-key errors near the Connect button", async () => {
    const deniedMessage =
      "ElevenLabs denied access. Check that your API key has the required permissions (Text-to-Speech, Voices, Models, User) and has not hit its configured character limit.";
    fixture.connectApp.mockRejectedValue(
      new ApiError(deniedMessage, 422, {
        error: deniedMessage,
        details: { code: "elevenlabs_credential_invalid" },
      }),
    );

    renderFlow();
    await settle();

    // Open Advanced disclosure and switch to scoped TTS API key method
    clickButton(/^Change$/i);
    await settle();
    selectChoice(/scoped TTS API key/i);
    await settle();

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Data residency"]');
    expect(select).toBeTruthy();
    expect(select!.className).toContain("appearance-none");
    expect(select!.className).toContain("bg-none");

    // Fill a bogus API key and submit
    const keyInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(keyInput).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    flushSync(() => {
      nativeSetter.call(keyInput, "sk_bogus_1234567890");
      keyInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();

    clickButton(/^Connect$/);
    await settle();

    const alert = container.querySelector('[role="alert"]');
    expect(alert).toBeTruthy();
    expect(alert!.textContent).toContain("ElevenLabs denied access");
    expect(alert!.textContent).not.toContain("Paperclip is temporarily unavailable");

    // Ensure alert appears after the password input (near the Connect button, not above the fold)
    expect(Boolean(keyInput!.compareDocumentPosition(alert!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });
});

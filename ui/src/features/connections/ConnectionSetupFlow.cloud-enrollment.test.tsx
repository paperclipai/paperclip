// @vitest-environment jsdom

import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConnectableAppDefinition, type AppDefinition } from "@paperclipai/shared";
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
  getConnection: vi.fn(),
  putConnectionInstalls: vi.fn(),
  listAgents: vi.fn(),
  getCloudConnectorEnrollment: vi.fn(),
  startCloudConnectorEnrollment: vi.fn(),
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
    putConnectionInstalls: (...args: unknown[]) => fixture.putConnectionInstalls(...args),
    getConnection: (...args: unknown[]) => fixture.getConnection(...args),
    getCloudConnectorEnrollment: (...args: unknown[]) => fixture.getCloudConnectorEnrollment(...args),
    startCloudConnectorEnrollment: (...args: unknown[]) => fixture.startCloudConnectorEnrollment(...args),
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

const GITHUB = getConnectableAppDefinition("github")!;

function preEnrollmentEntry(definition: AppDefinition): AppDefinition {
  return {
    ...definition,
    methods: definition.methods.filter((method) =>
      method.oauthStrategy !== "paperclip_cloud_connector"
      && method.oauthStrategy !== "paperclip_id_connector"),
  };
}

const VERIFICATION_URL = "https://my.paperclip.app/connections/enroll?id=enr_123";
const FUTURE = new Date(Date.now() + 10 * 60_000).toISOString();
const PAST = new Date(Date.now() - 10 * 60_000).toISOString();

function enrollmentStatus(overrides: Record<string, unknown> = {}) {
  return {
    configured: false,
    status: "unenrolled",
    brokerBaseUrl: "https://my.paperclip.app",
    instanceId: null,
    environment: "production",
    origins: [],
    ...overrides,
  };
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
}

function renderFlow() {
  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ConnectionSetupFlow host="page" />
      </QueryClientProvider>,
    );
  });
}

function buttonWithText(text: string | RegExp) {
  return [...container.querySelectorAll("button")].find((button) =>
    typeof text === "string" ? button.textContent?.includes(text) : text.test(button.textContent ?? ""),
  );
}

function browserLink() {
  return [...container.querySelectorAll("a")].find((link) => link.textContent?.includes("Open sign-in in a new tab"));
}

function useGallery(entry: AppDefinition) {
  fixture.listGallery.mockResolvedValue({
    apps: [entry],
    oauthCallbackUrl: "https://paperclip.example/api/tools/oauth/callback",
    capabilities: { canCreateOrganizationGrant: true, canSetCompanyInstall: true },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.companyId = "company-1";
  fixture.search = "source=github";
  fixture.params = {};
  useGallery(preEnrollmentEntry(GITHUB));
  fixture.listApplications.mockResolvedValue({ applications: [] });
  fixture.listConnections.mockResolvedValue({ connections: [] });
  fixture.listAgents.mockResolvedValue([]);
  fixture.putConnectionInstalls.mockResolvedValue({});
  fixture.getCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus());
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  container.remove();
  vi.restoreAllMocks();
});

describe("ConnectionSetupFlow: Paperclip Cloud enrollment browser link", () => {
  it("shows the pending enrollment's sign-in link before any click", async () => {
    fixture.getCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus({
      status: "pending",
      verificationUrl: VERIFICATION_URL,
      expiresAt: FUTURE,
    }));

    renderFlow();
    await settle();

    expect(container.textContent).toContain("Connect with Paperclip");
    expect(buttonWithText(/^Continue$/)).toBeDefined();
    const link = browserLink();
    expect(link, "expected a visible browser link for the pending enrollment").toBeDefined();
    expect(link!.getAttribute("href")).toBe(VERIFICATION_URL);
    expect(link!.getAttribute("target")).toBe("_blank");
    expect(link!.getAttribute("rel")).toBe("noopener noreferrer");
    expect(container.textContent).toContain("Open the sign-in page to continue.");
    expect(container.textContent).not.toContain("opened window");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(fixture.startCloudConnectorEnrollment).not.toHaveBeenCalled();
  });

  it("hides an expired pending link and keeps Continue to start a fresh enrollment", async () => {
    fixture.getCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus({
      status: "pending",
      verificationUrl: VERIFICATION_URL,
      expiresAt: PAST,
    }));

    renderFlow();
    await settle();

    expect(buttonWithText(/^Continue$/)).toBeDefined();
    expect(browserLink()).toBeUndefined();
  });

  it("never links a pending verification URL that fails the authorization URL check", async () => {
    fixture.getCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus({
      status: "pending",
      verificationUrl: "javascript:alert(1)",
      expiresAt: FUTURE,
    }));

    renderFlow();
    await settle();

    expect(browserLink()).toBeUndefined();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it("shows the link with neutral copy when window.open is blocked", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    fixture.startCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus({
      status: "pending",
      verificationUrl: VERIFICATION_URL,
      expiresAt: FUTURE,
    }));

    renderFlow();
    await settle();
    expect(browserLink()).toBeUndefined();

    const connect = buttonWithText("Connect with Paperclip");
    expect(connect).toBeDefined();
    flushSync(() => connect!.click());
    await settle();

    expect(open).toHaveBeenCalled();
    expect(fixture.startCloudConnectorEnrollment).toHaveBeenCalledTimes(1);
    const link = browserLink();
    expect(link).toBeDefined();
    expect(link!.getAttribute("href")).toBe(VERIFICATION_URL);
    expect(container.textContent).toContain("Open the sign-in page to continue.");
    expect(container.textContent).not.toContain("opened window");
    expect(container.textContent).not.toContain("Open authorization in a new tab to continue.");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("says the window opened only when the reserved popup really opened", async () => {
    const popup = {
      closed: false,
      opener: null,
      close: vi.fn(),
      focus: vi.fn(),
      location: { assign: vi.fn() },
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);
    fixture.startCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus({
      status: "pending",
      verificationUrl: VERIFICATION_URL,
      expiresAt: FUTURE,
    }));

    renderFlow();
    await settle();
    flushSync(() => buttonWithText("Connect with Paperclip")!.click());
    await settle();

    expect(popup.location.assign).toHaveBeenCalledWith(VERIFICATION_URL);
    expect(container.textContent).toContain("Finish authorization in the opened window.");
    expect(browserLink()?.getAttribute("href")).toBe(VERIFICATION_URL);
  });

  describe("with fake timers", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function advance(ms = 0) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    it("reloads the catalog after sign-in finishes from the browser link", async () => {
      fixture.getCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus({
        status: "pending",
        verificationUrl: VERIFICATION_URL,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      }));

      renderFlow();
      await advance();
      const link = browserLink();
      expect(link).toBeDefined();
      const galleryLoads = fixture.listGallery.mock.calls.length;

      flushSync(() => link!.click());
      fixture.getCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus({
        configured: true,
        status: "active",
      }));
      await advance(2_000);
      await advance(50);

      expect(fixture.listGallery.mock.calls.length).toBeGreaterThan(galleryLoads);
      expect(browserLink()).toBeUndefined();
    });

    it("hides the pending link once it expires while the card is open", async () => {
      fixture.getCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus({
        status: "pending",
        verificationUrl: VERIFICATION_URL,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }));

      renderFlow();
      await advance();
      expect(browserLink()).toBeDefined();

      await advance(60_000);

      expect(browserLink()).toBeUndefined();
      expect(buttonWithText(/^Continue$/)).toBeDefined();
    });

    it("does not follow a pending link clicked after it expired", async () => {
      const expiresAt = Date.now() + 60_000;
      fixture.getCloudConnectorEnrollment.mockResolvedValue(enrollmentStatus({
        status: "pending",
        verificationUrl: VERIFICATION_URL,
        expiresAt: new Date(expiresAt).toISOString(),
      }));

      renderFlow();
      await advance();
      const link = browserLink();
      expect(link).toBeDefined();
      const enrollmentReads = fixture.getCloudConnectorEnrollment.mock.calls.length;

      vi.setSystemTime(expiresAt + 1);
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      flushSync(() => link!.dispatchEvent(click));
      await advance();

      expect(click.defaultPrevented).toBe(true);
      expect(browserLink()).toBeUndefined();
      expect(buttonWithText(/^Continue$/)).toBeDefined();
      expect(fixture.getCloudConnectorEnrollment.mock.calls.length).toBe(enrollmentReads);
    });
  });
});

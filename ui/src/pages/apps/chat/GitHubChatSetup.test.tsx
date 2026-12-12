// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubAppWizardState } from "@paperclipai/shared";
import { GitHubChatSetup } from "./GitHubChatSetup";

const mocks = vi.hoisted(() => ({
  getEndpoint: vi.fn(),
  advance: vi.fn(),
  listAgents: vi.fn(),
  listEndpoints: vi.fn(),
  repositoryOptions: vi.fn(),
  navigate: vi.fn(),
  setParams: vi.fn(),
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: {
    get: mocks.getEndpoint,
    list: mocks.listEndpoints,
    create: vi.fn(),
    setup: vi.fn(),
  },
}));
vi.mock("@/api/githubChat", () => ({
  githubChatApi: {
    advance: mocks.advance,
    personalConnections: vi.fn().mockResolvedValue([]),
    saveDraft: vi.fn(),
    registration: vi.fn(),
    restartRegistration: vi.fn(),
    confirmIdentity: vi.fn(),
    startIdentity: vi.fn(),
    identity: vi.fn(),
    connectApp: vi.fn(),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: { list: mocks.listAgents, updatePermissions: vi.fn() },
}));
vi.mock("@/api/projects", () => ({
  projectsApi: { repositoryOptions: mocks.repositoryOptions },
}));
vi.mock("@/api/tools", () => ({
  toolsApi: { startCloudConnectorEnrollment: vi.fn() },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
    isMobile: false,
  }),
}));
vi.mock("@/hooks/useAuthorizationWindow", () => ({
  useAuthorizationWindow: () => ({
    fallback: null,
    reserve: vi.fn(),
    open: vi.fn(),
    cancel: vi.fn(),
  }),
}));
vi.mock("@/lib/router", () => ({
  useNavigate: () => mocks.navigate,
  useSearchParams: () => [
    new URLSearchParams("provider=github&purpose=chat&resume=endpoint-1"),
    mocks.setParams,
  ],
  Link: ({ children, to, ...props }: React.ComponentProps<"a"> & { to: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

const baseEndpoint = {
  id: "endpoint-1",
  companyId: "company-1",
  provider: "github",
  status: "verifying",
  assignedAgentId: "agent-1",
  assignedAgentName: "Maya",
  botExternalId: "777",
  botUsername: "maya-reviews[bot]",
  setup: {
    webhookVerifiedAt: "2026-10-10T00:00:00Z",
    github: {
      stage: "repositories",
      appOwnerType: "organization",
      appOwnerLogin: "acme",
      installationUrl: "https://github.com/apps/maya-reviews/installations/new",
      managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
    },
  },
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getEndpoint.mockResolvedValue(baseEndpoint);
  mocks.listAgents.mockResolvedValue([{ id: "agent-1", name: "Maya", permissions: {} }]);
  mocks.listEndpoints.mockResolvedValue([]);
  mocks.repositoryOptions.mockResolvedValue({ repositories: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
});

async function renderWizard() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <GitHubChatSetup />
      </QueryClientProvider>,
    );
  });
}

describe("GitHubChatSetup verify UX", () => {
  it("shows a clear non-checking error state with a direct GitHub App installation link when no installation repositories exist", async () => {
    const state: GitHubAppWizardState = {
      endpointId: "endpoint-1",
      state: "verify",
      managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
      installationUrl: "https://github.com/apps/maya-reviews/installations/new",
      verification: {
        ready: false,
        checks: [
          {
            key: "repositories",
            label: "Enabled repositories",
            ok: false,
            code: "no_installation_repositories",
            detail: "No repositories are accessible to this GitHub App installation. Grant access to at least one repository on GitHub, then try again.",
          },
        ],
      },
    };
    mocks.advance.mockResolvedValue(state);

    await renderWizard();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("No repositories are accessible to this GitHub App installation");
    });

    // Must NOT show misleading "Checking GitHub access…" when idle with a failed check.
    expect(container.textContent).not.toContain("Checking GitHub access…");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    // Must link directly to the GitHub App installation URL.
    const githubLink = [...container.querySelectorAll("a")].find(
      (link) => link.getAttribute("href") === "https://github.com/organizations/acme/settings/installations/12345",
    );
    expect(githubLink).toBeDefined();
    expect(githubLink?.getAttribute("target")).toBe("_blank");

    // Must also expose a clear Access settings link.
    const accessLink = [...container.querySelectorAll("a")].find(
      (link) => link.getAttribute("href") === "/apps/chat/endpoint-1/access",
    );
    expect(accessLink).toBeDefined();
  });

  it("shows a direct Access settings link and GitHub installation link when GitHub has repositories but none are enabled in Paperclip", async () => {
    mocks.advance.mockResolvedValue({
      endpointId: "endpoint-1",
      state: "verify",
      managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
      verification: {
        ready: false,
        checks: [
          {
            key: "repositories",
            label: "Enabled repositories",
            ok: false,
            code: "no_enabled_repositories",
            detail: "GitHub granted access to 1 repository, but none are enabled in Paperclip. Enable at least one repository in Access settings, then try again.",
          },
        ],
      },
    } satisfies GitHubAppWizardState);

    await renderWizard();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("GitHub granted access to 1 repository, but none are enabled in Paperclip");
    });
    expect(container.textContent).not.toContain("Checking GitHub access…");
    const accessLink = [...container.querySelectorAll("a")].find(
      (link) => link.getAttribute("href") === "/apps/chat/endpoint-1/access",
    );
    expect(accessLink).toBeDefined();
    const githubLink = [...container.querySelectorAll("a")].find(
      (link) => link.getAttribute("href") === "https://github.com/organizations/acme/settings/installations/12345",
    );
    expect(githubLink).toBeDefined();
  });

  it("shows active checking feedback while retrying and transitions once verification succeeds", async () => {
    let resolveRetry!: (value: GitHubAppWizardState) => void;
    mocks.advance
      .mockResolvedValueOnce({
        endpointId: "endpoint-1",
        state: "verify",
        managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
        verification: {
          ready: false,
          checks: [
            {
              key: "repositories",
              label: "Enabled repositories",
              ok: false,
              code: "no_installation_repositories",
              detail: "No repositories are accessible to this GitHub App installation. Grant access to at least one repository on GitHub, then try again.",
            },
          ],
        },
      } satisfies GitHubAppWizardState)
      .mockImplementationOnce(
        () => new Promise<GitHubAppWizardState>((resolve) => { resolveRetry = resolve; }),
      );

    await renderWizard();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("No repositories are accessible");
    });

    const retryButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.includes("Try again"),
    );
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton!.click();
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Checking");
    });
    expect(retryButton!.disabled).toBe(true);

    await act(async () => {
      resolveRetry({
        endpointId: "endpoint-1",
        state: "connected",
        identityLinked: true,
        verification: { ready: true, checks: [] },
      });
    });

    await vi.waitFor(() => {
      expect(mocks.navigate).toHaveBeenCalledWith(
        "/apps/chat/endpoint-1/settings",
        expect.objectContaining({ replace: true }),
      );
    });
  });

  it("keeps showing the waiting status when waiting for GitHub webhook delivery", async () => {
    mocks.getEndpoint.mockResolvedValue({
      ...baseEndpoint,
      setup: { ...baseEndpoint.setup, webhookVerifiedAt: null },
    });
    mocks.advance.mockResolvedValue({
      endpointId: "endpoint-1",
      state: "verify",
      message: "Waiting for GitHub to verify webhook delivery…",
      verification: {
        ready: false,
        checks: [
          {
            key: "webhook",
            label: "Signed webhook delivery",
            ok: false,
            code: "webhook_pending",
            detail: "Keep this page open. Setup will continue automatically when GitHub’s signed ping arrives.",
          },
        ],
      },
    } satisfies GitHubAppWizardState);

    await renderWizard();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Waiting for GitHub to verify webhook delivery…");
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("links to installationUrl when the App installation is missing and rejects unsafe management URLs", async () => {
    mocks.getEndpoint.mockResolvedValue({
      ...baseEndpoint,
      setup: {
        ...baseEndpoint.setup,
        github: {
          ...baseEndpoint.setup.github,
          managementUrl: "https://github.com/organizations/acme/settings/installations/12345?next=https://evil.example",
        },
      },
    });
    mocks.advance.mockResolvedValue({
      endpointId: "endpoint-1",
      state: "verify",
      managementUrl: "https://evil.example/settings/installations/12345",
      installationUrl: "https://github.com/apps/maya-reviews/installations/new",
      verification: {
        ready: false,
        checks: [
          {
            key: "permissions",
            label: "Review installation permissions",
            ok: false,
            code: "installation_missing",
            detail: "This GitHub App is not installed on an accessible account. Install the App on GitHub, then try again.",
          },
        ],
      },
    } satisfies GitHubAppWizardState);

    await renderWizard();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Install App on GitHub");
    });
    const links = [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(links).toContain("https://github.com/apps/maya-reviews/installations/new");
    expect(links).not.toContain("https://evil.example/settings/installations/12345");
  });

  it("shows a retry error message cleanly when Try again fails", async () => {
    mocks.advance
      .mockResolvedValueOnce({
        endpointId: "endpoint-1",
        state: "verify",
        managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
        verification: {
          ready: false,
          checks: [
            {
              key: "repositories",
              label: "Enabled repositories",
              ok: false,
              code: "no_installation_repositories",
              detail: "No repositories are accessible to this GitHub App installation. Grant access to at least one repository on GitHub, then try again.",
            },
          ],
        },
      } satisfies GitHubAppWizardState)
      .mockRejectedValueOnce(new Error("GitHub API temporarily unavailable"));

    await renderWizard();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("No repositories are accessible");
    });

    const retryButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.includes("Try again"),
    );
    await act(async () => {
      retryButton!.click();
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("GitHub API temporarily unavailable");
    });
    expect(container.textContent).not.toContain("Checking GitHub access…");
    expect(retryButton!.disabled).toBe(false);
  });

  it("shows Checking status only while the initial advance check or a background recheck is pending, then replaces it with the error state", async () => {
    let resolveInitial!: (value: GitHubAppWizardState) => void;
    let resolveRecheck!: (value: GitHubAppWizardState) => void;
    const missingReposState: GitHubAppWizardState = {
      endpointId: "endpoint-1",
      state: "verify",
      managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
      verification: {
        ready: false,
        checks: [
          {
            key: "repositories",
            label: "Enabled repositories",
            ok: false,
            code: "no_installation_repositories",
            detail: "No repositories are accessible to this GitHub App installation. Grant access to at least one repository on GitHub, then try again.",
          },
        ],
      },
    };
    mocks.advance
      .mockImplementationOnce(
        () => new Promise<GitHubAppWizardState>((resolve) => { resolveInitial = resolve; }),
      )
      .mockImplementationOnce(
        () => new Promise<GitHubAppWizardState>((resolve) => { resolveRecheck = resolve; }),
      );

    await renderWizard();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Checking your GitHub connection…");
    });

    await act(async () => {
      resolveInitial(missingReposState);
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("No repositories granted on GitHub");
    });
    expect(container.textContent).not.toContain("Checking GitHub access…");
    expect(container.textContent).not.toContain("Checking your GitHub connection…");

    // Simulate returning to the tab and triggering a background query refetch.
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["github-wizard", "endpoint-1"] });
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Checking GitHub access…");
    });

    await act(async () => {
      resolveRecheck(missingReposState);
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("No repositories granted on GitHub");
    });
    expect(container.textContent).not.toContain("Checking GitHub access…");
  });

  it("uses the management label when installation_missing falls back to managementUrl without a safe installationUrl", async () => {
    mocks.getEndpoint.mockResolvedValue({
      ...baseEndpoint,
      setup: {
        ...baseEndpoint.setup,
        github: {
          ...baseEndpoint.setup.github,
          installationUrl: "https://evil.example/apps/maya-reviews/installations/new",
          managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
        },
      },
    });
    mocks.advance.mockResolvedValue({
      endpointId: "endpoint-1",
      state: "verify",
      managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
      installationUrl: undefined,
      verification: {
        ready: false,
        checks: [
          {
            key: "permissions",
            label: "Review installation permissions",
            ok: false,
            code: "installation_missing",
            detail: "This GitHub App is not installed on an accessible account. Install the App on GitHub, then try again.",
          },
        ],
      },
    } satisfies GitHubAppWizardState);

    await renderWizard();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("GitHub App installation is missing");
    });

    const githubLink = [...container.querySelectorAll("a")].find(
      (link) =>
        link.getAttribute("href") ===
        "https://github.com/organizations/acme/settings/installations/12345",
    );
    expect(githubLink).toBeDefined();
    expect(githubLink?.textContent).toContain("Manage GitHub App installation");
    expect(container.textContent).not.toContain("Install App on GitHub");
  });

  it("shows a retryable repository sync error instead of empty-installation guidance when GitHub inventory sync fails", async () => {
    mocks.advance.mockResolvedValue({
      endpointId: "endpoint-1",
      state: "verify",
      managementUrl: "https://github.com/organizations/acme/settings/installations/12345",
      verification: {
        ready: false,
        checks: [
          {
            key: "repositories",
            label: "Enabled repositories",
            ok: false,
            code: "repositories_sync_failed",
            detail: "Could not refresh repositories from GitHub right now. Try again in a moment.",
          },
        ],
      },
    } satisfies GitHubAppWizardState);

    await renderWizard();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Could not load repositories from GitHub");
    });
    expect(container.textContent).toContain("Could not refresh repositories from GitHub right now");
    expect(container.textContent).not.toContain("No repositories granted on GitHub");
    expect(container.textContent).not.toContain("Checking GitHub access…");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });
});

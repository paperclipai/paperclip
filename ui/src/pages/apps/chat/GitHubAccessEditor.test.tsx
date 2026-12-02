// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultGitHubReviewPolicy,
  type GitHubChatConfiguration,
} from "@paperclipai/shared";
import { GitHubAccessEditor } from "./GitHubBotConfiguration";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), listPrincipals: vi.fn(), listConnections: vi.fn() }));
vi.mock("@/api/access", () => ({
  accessApi: { listMembers: async () => ({ members: [] }) },
}));
vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: { listPrincipals: mocks.listPrincipals, revokeLink: vi.fn() },
}));
vi.mock("@/api/githubChat", () => ({ githubChatApi: { lookup: mocks.lookup } }));
vi.mock("@/api/tools", () => ({ toolsApi: { listConnections: mocks.listConnections } }));
vi.mock("@/context/CompanyContext", () => ({ useOptionalCompany: () => null }));
vi.mock("@/lib/router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

const baseConfiguration: GitHubChatConfiguration = {
  version: 1,
  toolsEnabled: true,
  responsibleUserId: "owner-user",
  memberAccess: "all_linked",
  people: [],
  defaults: defaultGitHubReviewPolicy(),
  repositories: {},
};

describe("GitHubAccessEditor guest run connections", () => {
  let container: HTMLDivElement;
  let root: Root;
  let onChange: ReturnType<
    typeof vi.fn<(configuration: GitHubChatConfiguration) => void>
  >;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    onChange = vi.fn<(configuration: GitHubChatConfiguration) => void>();
    mocks.lookup.mockResolvedValue({ githubUserId: "91", login: "teammate" });
    mocks.listPrincipals.mockResolvedValue([]);
    mocks.listConnections.mockResolvedValue({ connections: [] });
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function settle() {
    for (let attempt = 0; attempt < 5; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => {});
  }

  function render(configuration: GitHubChatConfiguration) {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <GitHubAccessEditor
            endpointId="endpoint-a"
            companyId="company-a"
            configuration={configuration}
            onChange={onChange}
          />
        </QueryClientProvider>,
      ),
    );
  }

  // Dialog content renders in a portal outside the container.
  async function click(text: string) {
    const button = [...document.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === text,
    );
    expect(button, text).toBeDefined();
    flushSync(() => button!.click());
    await settle();
  }

  function connection(name: string, overrides: Record<string, unknown> = {}) {
    return { id: `${name}-id`, name, enabled: true, status: "active", connectionPurpose: "tool",
      credentialPolicy: "shared", config: {}, transportConfig: {}, ...overrides };
  }

  it("offers only connections that never use a person's credentials for guest runs", async () => {
    mocks.listConnections.mockResolvedValue({ connections: [
      connection("Code graph"),
      connection("Agent account", { credentialPolicy: "per_agent" }),
      connection("Personal account", { credentialPolicy: "per_user" }),
      connection("Personal with fallback", { credentialPolicy: "per_user_with_fallback" }),
      connection("GitHub", { config: { sourceTemplateKey: "github" } }),
      connection("Bot channel", { connectionPurpose: "channel" }),
      connection("Archived", { status: "archived" }),
    ] });
    render(baseConfiguration);
    await settle();
    const section = container.querySelector('[aria-label="Connections for guest runs"]')!;
    const offered = [...section.querySelectorAll('[role="switch"]')].map((node) => node.getAttribute("aria-label"));
    expect(offered).toEqual(["Code graph", "Agent account"]);
    flushSync(() => section.querySelector<HTMLButtonElement>('[aria-label="Code graph"]')!.click());
    expect(onChange).toHaveBeenLastCalledWith({
      ...baseConfiguration,
      guestToolConnectionIds: ["Code graph-id"],
    });
  });

  it("reads each connection a bounded number of times for a company-sized list", async () => {
    const connectionCount = 500;
    const idReadLimit = connectionCount * 12;
    let idReads = 0;
    const connections = Array.from({ length: connectionCount }, (_, index) => {
      const listed = connection(`Connection ${index}`, index % 5 === 0 ? { credentialPolicy: "per_user" } : {});
      const { id, ...rest } = listed;
      return Object.defineProperty(rest, "id", {
        enumerable: true,
        get() {
          idReads += 1;
          if (idReads > idReadLimit) throw new Error(`connection ids were read more than ${idReadLimit} times`);
          return id;
        },
      });
    });
    mocks.listConnections.mockResolvedValue({ connections });
    const offeredIds = Array.from({ length: 15 }, (_, index) => `Connection ${index * 5 + 1}-id`);
    const personalIds = ["Connection 0-id", "Connection 5-id", "Connection 10-id"];
    render({ ...baseConfiguration, guestToolConnectionIds: [...offeredIds, ...personalIds, "deleted-1-id", "deleted-2-id"] });
    await settle();
    const section = container.querySelector('[aria-label="Connections for guest runs"]')!;
    expect(section.querySelectorAll('[role="switch"]')).toHaveLength(400);
    expect(section.querySelectorAll('[role="switch"][aria-checked="true"]')).toHaveLength(15);
    expect(container.textContent).toContain("5 listed connections are ignored");
    expect(idReads).toBeLessThanOrEqual(idReadLimit);
  });

  it("removes listed connections that guest runs ignore", async () => {
    mocks.listConnections.mockResolvedValue({ connections: [
      connection("Code graph"),
      connection("Personal account", { credentialPolicy: "per_user" }),
    ] });
    render({ ...baseConfiguration, guestToolConnectionIds: ["Code graph-id", "Personal account-id", "deleted-id"] });
    await settle();
    expect(container.textContent).toContain("2 listed connections are ignored");
    await click("Remove");
    expect(onChange).toHaveBeenLastCalledWith({
      ...baseConfiguration,
      guestToolConnectionIds: ["Code graph-id"],
    });
  });
});

// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConnectableAppDefinition } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Browse } from "./apps/Browse";
import { CompanyAccess, CompanyAccessLegacyRoute } from "./CompanyAccess";
import { CompanyConnections } from "./CompanyConnections";
import { DecisionQueuePage } from "./DecisionQueuePage";

const state = vi.hoisted(() => ({
  companyId: "company-1" as string | null,
  queueKey: undefined as string | undefined,
  connectivity: "online" as "online" | "reconnecting" | "offline",
  api: {
    gallery: vi.fn(),
    applications: vi.fn(),
    connections: vi.fn(),
    chatEndpoints: vi.fn(),
    userDirectory: vi.fn(),
    agents: vi.fn(),
    members: vi.fn(),
    invites: vi.fn(),
    joinRequests: vi.fn(),
    decisionModel: vi.fn(),
    promptInjection: vi.fn(),
    fastResponse: vi.fn(),
    experimental: vi.fn(),
    attention: vi.fn(),
    queues: vi.fn(),
    session: vi.fn(),
  },
  pluginSlots: vi.fn(),
  ready: vi.fn(),
  gates: new Map<string, { ready: boolean; enabled: boolean }>(),
}));

vi.mock("@/hooks/usePageContentReady", async () => {
  const { useEffect, useId } = await import("react");
  return {
    usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) => {
      const id = useId();
      const enabled = options?.enabled ?? true;
      state.ready(ready, paintedAt, options);
      state.gates.set(id, { ready, enabled });
      useEffect(() => () => {
        state.gates.delete(id);
      }, [id]);
    },
  };
});
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: state.companyId,
    selectedCompany: state.companyId ? { id: state.companyId, name: "Acme", issuePrefix: "APP" } : null,
  }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/lib/router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/router")>();
  return {
    ...actual,
    useParams: (...args: Parameters<typeof actual.useParams>) => {
      const params = actual.useParams(...args);
      return state.queueKey === undefined ? params : { ...params, key: state.queueKey };
    },
  };
});
vi.mock("@/plugins/slots", () => ({
  usePluginSlots: (...args: unknown[]) => state.pluginSlots(...args),
  PluginSlotMount: () => null,
}));
vi.mock("@/lib/connectivity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/connectivity")>();
  return {
    ...actual,
    useConnectivity: () => ({
      status: state.connectivity,
      troubleSince: null,
      recoveredAt: null,
      pendingWrites: 0,
    }),
  };
});
vi.mock("@/hooks/useCloudInstance", () => ({ useCloudInstance: () => null }));
vi.mock("@/hooks/useChatConnectorsEnabled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatConnectorsEnabled")>();
  return { ...actual, useChatConnectorsEnabled: () => ({ enabled: true }) };
});
vi.mock("@/hooks/useMemoryConnectorsEnabled", () => ({ useMemoryConnectorsEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useConnectorAvailability", () => ({ useConnectorAvailability: () => ({ enabled: () => true }) }));
vi.mock("@/hooks/useTailscaleConnections", () => ({
  useTailscaleConnections: () => ({ canManage: false, data: [] }),
}));
vi.mock("@/hooks/useInboxBadge", () => ({ useInboxDismissals: () => ({ dismiss: vi.fn(), snooze: vi.fn() }) }));
vi.mock("@/api/companies-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/companies-query")>();
  return { ...actual, useAccountIdentity: () => ({ userId: "user-1", settled: true }) };
});
vi.mock("@/pages/apps/AssistantConnection", () => ({
  AssistantConnectionTile: () => null,
  useAssistantConnections: () => ({ loaded: true, rows: [] }),
}));
vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: (...args: unknown[]) => state.api.gallery(...args),
    listApplications: (...args: unknown[]) => state.api.applications(...args),
    listConnections: (...args: unknown[]) => state.api.connections(...args),
    listAggregatorApps: vi.fn(),
    syncAggregatorApps: vi.fn(),
  },
}));
vi.mock("@/api/chatEndpoints", () => ({ chatEndpointsApi: { list: (...args: unknown[]) => state.api.chatEndpoints(...args) } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: (...args: unknown[]) => state.api.agents(...args) } }));
vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: (...args: unknown[]) => state.api.userDirectory(...args),
    listMembers: (...args: unknown[]) => state.api.members(...args),
    listJoinRequests: (...args: unknown[]) => state.api.joinRequests(...args),
    listInvites: (...args: unknown[]) => state.api.invites(...args),
  },
}));
vi.mock("@/api/mcpSkills", () => ({ mcpSkillsApi: { list: vi.fn(async () => []) } }));
vi.mock("@/api/companySkills", () => ({
  companySkillsApi: { catalogList: vi.fn(async () => []), list: vi.fn(async () => []), installCatalog: vi.fn() },
}));
vi.mock("@/api/issues", () => ({ issuesApi: { list: vi.fn(async () => []) } }));
vi.mock("@/api/decision-models", () => ({
  decisionModelsApi: { settings: (...args: unknown[]) => state.api.decisionModel(...args), update: vi.fn(), test: vi.fn() },
}));
vi.mock("@/api/prompt-injection-prevention", () => ({
  promptInjectionPreventionApi: {
    settings: (...args: unknown[]) => state.api.promptInjection(...args),
    models: () => pending(),
    update: vi.fn(),
    test: vi.fn(),
  },
}));
vi.mock("@/api/fast-responses", () => ({
  fastResponsesApi: { settings: (...args: unknown[]) => state.api.fastResponse(...args) },
}));
vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: () => state.api.experimental() },
}));
vi.mock("@/api/attention", () => ({ attentionApi: { list: (...args: unknown[]) => state.api.attention(...args) } }));
vi.mock("@/api/decisionQueues", () => ({
  decisionQueuesApi: { list: (...args: unknown[]) => state.api.queues(...args), update: vi.fn(), removeItem: vi.fn() },
}));
vi.mock("@/api/auth", () => ({ authApi: { getSession: () => state.api.session() } }));
vi.mock("@/components/DecisionQueueRail", async () => ({
  ...(await vi.importActual<typeof import("@/components/DecisionQueueRail")>("@/components/DecisionQueueRail")),
  DecisionQueueRail: () => null,
}));
vi.mock("@/components/DecisionsToolbar", () => ({ DecisionsToolbar: () => null }));
vi.mock("@/components/DecisionDateChips", () => ({ DecisionDateChips: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function pending() {
  return deferred().promise;
}

describe("settings and apps page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  const gate = () => ({
    ready: state.ready.mock.calls.at(-1)?.[0] as boolean,
    options: state.ready.mock.calls.at(-1)?.[2] as { enabled?: boolean },
  });
  const activeGates = () => [...state.gates.values()].filter((entry) => entry.enabled);
  const allGatesReady = () => activeGates().length > 0 && activeGates().every((entry) => entry.ready);

  async function render(element: ReactNode, path = "/APP/page") {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route path="/:companyPrefix/apps/plugin/:pluginKey" element={element} />
                <Route path="*" element={element} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
  }

  beforeEach(() => {
    state.companyId = "company-1";
    state.queueKey = undefined;
    state.connectivity = "online";
    state.gates.clear();
    for (const mock of [...Object.values(state.api), state.pluginSlots, state.ready]) mock.mockReset();
    state.pluginSlots.mockReturnValue({ slots: [], isLoading: false, errorMessage: null });
    state.api.gallery.mockReturnValue(pending());
    state.api.applications.mockReturnValue(pending());
    state.api.connections.mockReturnValue(pending());
    state.api.chatEndpoints.mockReturnValue(pending());
    state.api.userDirectory.mockReturnValue(pending());
    state.api.agents.mockReturnValue(pending());
    state.api.members.mockReturnValue(pending());
    state.api.invites.mockReturnValue(pending());
    state.api.joinRequests.mockReturnValue(pending());
    state.api.decisionModel.mockReturnValue(pending());
    state.api.promptInjection.mockReturnValue(pending());
    state.api.fastResponse.mockReturnValue(pending());
    state.api.experimental.mockReturnValue(pending());
    state.api.attention.mockReturnValue(pending());
    state.api.queues.mockReturnValue(pending());
    state.api.session.mockResolvedValue({ user: { id: "user-1" } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  describe("Browse", () => {
    const slack = () => getConnectableAppDefinition("slack");

    it("waits for the gallery and ignores pending account queries", async () => {
      const gallery = deferred();
      state.api.gallery.mockReturnValue(gallery.promise);
      await render(<Browse />, "/APP/apps");
      expect(container.querySelector('[aria-label="Loading connectors"]')).not.toBeNull();
      expect(gate()).toEqual({ ready: false, options: { enabled: true } });

      await act(async () => gallery.resolve({ apps: [slack()] }));
      await vi.waitFor(() => {
        expect(container.querySelector('[aria-label="Loading connectors"]')).toBeNull();
        expect(gate().ready).toBe(true);
      });
    });

    it("is ready on a plugin page once the gallery supplies its row", async () => {
      const gallery = deferred();
      state.api.gallery.mockReturnValue(gallery.promise);
      await render(<Browse />, "/APP/apps/plugin/gallery:slack");
      expect(gate().ready).toBe(false);

      await act(async () => gallery.resolve({ apps: [slack()] }));
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Slack");
        expect(gate().ready).toBe(true);
      });
    });

    it("is ready when the gallery fails and renders the error", async () => {
      state.api.gallery.mockRejectedValue(new ApiError("Gallery failed", 500, null));
      await render(<Browse />, "/APP/apps");
      await vi.waitFor(() => {
        expect(container.querySelector('[aria-label="Loading connectors"]')).toBeNull();
        expect(container.textContent).toContain("load every connector");
        expect(gate()).toEqual({ ready: true, options: { enabled: true } });
      });
    });

    it("is ready on a plugin detail page when the gallery fails while account queries stay pending", async () => {
      state.api.gallery.mockRejectedValue(new ApiError("Gallery failed", 500, null));
      await render(<Browse />, "/APP/apps/plugin/gallery:slack");
      await vi.waitFor(() => {
        expect(container.textContent).toContain("load every connector");
        expect(gate()).toEqual({ ready: true, options: { enabled: true } });
      });
    });

    it("keeps waiting while gallery is loading even if a secondary account query fails", async () => {
      const gallery = deferred();
      state.api.gallery.mockReturnValue(gallery.promise);
      state.api.connections.mockRejectedValue(new ApiError("Connections failed", 500, null));
      await render(<Browse />, "/APP/apps");
      await vi.waitFor(() => {
        expect(container.querySelector('[aria-label="Loading connectors"]')).not.toBeNull();
        expect(container.textContent).toContain("load every connector");
        expect(gate()).toEqual({ ready: false, options: { enabled: true } });
      });

      await act(async () => gallery.resolve({ apps: [slack()] }));
      await vi.waitFor(() => {
        expect(container.querySelector('[aria-label="Loading connectors"]')).toBeNull();
        expect(gate()).toEqual({ ready: true, options: { enabled: true } });
      });
    });

    it("disables the gate without a company", async () => {
      state.companyId = null;
      await render(<Browse />, "/APP/apps");
      expect(container.textContent).toContain("Select an organization to manage connectors.");
      expect(gate()).toEqual({ ready: true, options: { enabled: false } });
    });
  });

  describe("CompanyConnections", () => {
    it("settles once decision model and prompt injection settings load without waiting for models or fast responses", async () => {
      const decisionModel = deferred();
      const promptInjection = deferred();
      state.api.decisionModel.mockReturnValue(decisionModel.promise);
      state.api.promptInjection.mockReturnValue(promptInjection.promise);
      await render(<CompanyConnections />);
      expect(gate()).toEqual({ ready: false, options: { enabled: true } });

      await act(async () =>
        decisionModel.resolve({
          canManage: true,
          settings: { companyId: "company-1", enabled: false, connectionId: null, grantId: null, allowBackground: false },
          choices: [],
        }),
      );
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Decision model");
        expect(container.textContent).toContain("Loading prompt injection settings");
        expect(allGatesReady()).toBe(false);
      });

      await act(async () =>
        promptInjection.resolve({
          canManage: true,
          settings: { companyId: "company-1", enabled: true, connectionId: "conn-1", grantId: "grant-1", model: "test-model" },
          choices: [],
        }),
      );
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Prompt Injection Prevention");
        expect(allGatesReady()).toBe(true);
      });
    });

    it("waits for prompt injection settings when decision model returns canManage false", async () => {
      const decisionModel = deferred();
      const promptInjection = deferred();
      state.api.decisionModel.mockReturnValue(decisionModel.promise);
      state.api.promptInjection.mockReturnValue(promptInjection.promise);
      await render(<CompanyConnections />);

      await act(async () => decisionModel.resolve({ canManage: false, settings: null, choices: [] }));
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Loading prompt injection settings");
        expect(allGatesReady()).toBe(false);
      });

      await act(async () => promptInjection.resolve({ canManage: false, settings: null, choices: [] }));
      await vi.waitFor(() => {
        expect(container.textContent).not.toContain("Loading prompt injection settings");
        expect(allGatesReady()).toBe(true);
      });
    });

    it("is ready when both sections fail and renders their errors", async () => {
      state.api.decisionModel.mockRejectedValue(new ApiError("Unavailable", 500, null));
      state.api.promptInjection.mockRejectedValue(new ApiError("Unavailable", 500, null));
      await render(<CompanyConnections />);
      await vi.waitFor(() => {
        expect(container.textContent).toContain("load decision settings");
        expect(container.textContent).toContain("Could not load prompt injection settings.");
        expect(allGatesReady()).toBe(true);
      });
    });

    it("settles prompt injection error during degraded connectivity when the error UI renders", async () => {
      state.connectivity = "reconnecting";
      state.api.decisionModel.mockResolvedValue({ canManage: false, settings: null, choices: [] });
      state.api.promptInjection.mockRejectedValue(new ApiError("Temporarily unavailable", 503, null));
      await render(<CompanyConnections />);
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Could not load prompt injection settings.");
        expect(allGatesReady()).toBe(true);
      });
    });

    it("registers no content gate without a company", async () => {
      state.companyId = null;
      await render(<CompanyConnections />);
      expect(container.textContent).toContain("No organization selected.");
      expect(state.ready).not.toHaveBeenCalled();
    });
  });

  describe("CompanyAccess", () => {
    it("settles on members, not on agents or join requests", async () => {
      const members = deferred();
      state.api.members.mockReturnValue(members.promise);
      await render(<CompanyAccess />);
      expect(container.textContent).toContain("Loading organization access");
      expect(gate()).toEqual({ ready: false, options: { enabled: true } });

      await act(async () =>
        members.resolve({ members: [], access: { currentUserRole: "owner", canApproveJoinRequests: true } }),
      );
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Organization Members");
        expect(gate().ready).toBe(true);
      });
    });

    it("delegates readiness to InvitesSection on the invites tab until invites settle", async () => {
      const members = deferred();
      const invites = deferred();
      state.api.members.mockReturnValue(members.promise);
      state.api.invites.mockReturnValue(invites.promise);
      await render(<CompanyAccess />, "/APP/company/settings/members?tab=invites");
      expect(gate()).toEqual({ ready: false, options: { enabled: true } });

      await act(async () =>
        members.resolve({ members: [], access: { currentUserRole: "owner", canApproveJoinRequests: false } }),
      );
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Loading invites");
        expect(gate()).toEqual({ ready: false, options: { enabled: true } });
      });

      await act(async () => invites.resolve({ invites: [], nextOffset: null }));
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Invite people to request access");
        expect(gate()).toEqual({ ready: true, options: { enabled: true } });
      });
    });

    it("is ready when members are forbidden and renders the message", async () => {
      state.api.members.mockRejectedValue(new ApiError("Forbidden", 403, null));
      await render(<CompanyAccess />);
      await vi.waitFor(() => {
        expect(container.textContent).toContain("You do not have permission to manage organization members.");
        expect(gate()).toEqual({ ready: true, options: { enabled: true } });
      });
    });

    it("disables the gate without a company", async () => {
      state.companyId = null;
      await render(<CompanyAccess />);
      expect(container.textContent).toContain("Select an organization to manage access.");
      expect(gate()).toEqual({ ready: true, options: { enabled: false } });
    });

    it("gates the legacy route on plugin slots and yields once it redirects", async () => {
      state.pluginSlots.mockReturnValue({ slots: [], isLoading: true, errorMessage: null });
      await render(<CompanyAccessLegacyRoute />);
      expect(gate()).toEqual({ ready: false, options: { enabled: true } });

      state.pluginSlots.mockReturnValue({ slots: [{ id: "slot", routePath: "permissions" }], isLoading: false, errorMessage: null });
      await render(<CompanyAccessLegacyRoute />);
      expect(gate().options).toEqual({ enabled: false });
    });
  });

  describe("DecisionQueuePage", () => {
    beforeEach(() => {
      state.queueKey = "approvals";
    });

    it("settles on the queue feed, not on queues, agents or the session", async () => {
      const feed = deferred();
      state.api.attention.mockReturnValue(feed.promise);
      await render(<DecisionQueuePage />);
      expect(gate()).toEqual({ ready: false, options: { enabled: true } });

      await act(async () => feed.resolve({ items: [], generatedAt: "2026-08-01T10:00:00Z" }));
      await vi.waitFor(() => {
        expect(container.textContent).toContain("This queue is empty.");
        expect(gate().ready).toBe(true);
      });
    });

    it("is ready when the feed fails and renders the error", async () => {
      state.api.attention.mockRejectedValue(new ApiError("Queue failed", 500, null));
      await render(<DecisionQueuePage />);
      await vi.waitFor(() => {
        expect(container.textContent).toContain("load this queue");
        expect(gate()).toEqual({ ready: true, options: { enabled: true } });
      });
    });

    it("disables the gate without a company or a queue key", async () => {
      state.companyId = null;
      await render(<DecisionQueuePage />);
      expect(gate()).toEqual({ ready: true, options: { enabled: false } });

      state.companyId = "company-1";
      state.queueKey = "";
      await render(<DecisionQueuePage />);
      expect(gate()).toEqual({ ready: true, options: { enabled: false } });
    });
  });
});

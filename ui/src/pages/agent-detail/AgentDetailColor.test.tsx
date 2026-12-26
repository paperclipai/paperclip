// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { appearanceForPalette, type Agent, type AgentAppearance } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AgentDetail } from "@/pages/AgentDetail";

const COMPANY_ID = "00000000-0000-4000-8000-000000000099";
const AGENT_ID = "00000000-0000-4000-8000-000000000001";

const mockAgentsApi = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(),
  runtimeState: vi.fn(),
  skills: vi.fn(),
  activitySummary: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/api/agents", () => ({ agentsApi: mockAgentsApi }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { list: async () => [] } }));
vi.mock("@/api/issues", () => ({ issuesApi: { list: async () => [] } }));
vi.mock("@/api/access", () => ({
  accessApi: {
    getCurrentBoardAccess: async () => ({ source: "local_implicit", isInstanceAdmin: true }),
    listUserDirectory: async () => ({ users: [] }),
  },
}));
vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: async () => ({ enableBuiltInAgents: false }) },
}));
vi.mock("@/api/builtInAgents", () => ({ builtInAgentsApi: { list: async () => [] } }));
vi.mock("@/api/resourceMemberships", () => ({
  resourceMembershipsApi: {
    listMine: async () => ({
      projectMemberships: {},
      agentMemberships: {},
      starredProjectIds: [],
      starredAgentIds: [],
      starredDocumentIds: [],
    }),
  },
}));
vi.mock("@/context/CompanyContext", () => {
  const company = {
    companies: [],
    selectedCompany: null,
    selectedCompanyId: "00000000-0000-4000-8000-000000000099",
    setSelectedCompanyId: vi.fn(),
  };
  return { useCompany: () => company, useOptionalCompany: () => company };
});
vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/context/PanelContext", () => ({ usePanel: () => ({ closePanel: vi.fn() }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: vi.fn() }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

function agentWith(appearance: AgentAppearance) {
  return {
    id: AGENT_ID,
    companyId: COMPANY_ID,
    name: "Fry",
    urlKey: "fry",
    role: "engineer",
    status: "idle",
    adapterType: "claude_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
    pauseReason: null,
    pausedAt: null,
    lifecycleState: "ready",
    lifecycleVersion: 1,
    lifecycleError: null,
    appearance,
  } as unknown as Agent;
}

async function flushReact() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function openAgent(appearance: AgentAppearance) {
  mockAgentsApi.get.mockResolvedValue(agentWith(appearance));
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/agents/fry/overview"]}>
            <Routes>
              <Route path="agents/:agentId/:tab" element={<AgentDetail />} />
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  await flushReact();
}

function button(label: string) {
  return document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}

function headerAvatar() {
  return document.querySelector('[aria-label="Fry avatar"] img')!.getAttribute("src");
}

async function chooseColor(label: string) {
  await act(async () => button("Change color")!.click());
  await act(async () => button(label)!.click());
  await flushReact();
}

beforeEach(() => {
  mockAgentsApi.list.mockResolvedValue([]);
  mockAgentsApi.runtimeState.mockResolvedValue({ sessionId: null });
  mockAgentsApi.activitySummary.mockResolvedValue({ count: 0, capped: false });
  mockAgentsApi.skills.mockResolvedValue({
    adapterType: "claude_local",
    supported: true,
    mode: "ephemeral",
    desiredSkills: [],
    entries: [],
    warnings: [],
  });
});

afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

it("saves the chosen color and shows it in the header", async () => {
  await openAgent(appearanceForPalette("arctic-blue"));
  expect(headerAvatar()).toContain("/arctic-blue/");

  const recolored = agentWith(appearanceForPalette("cherry-pop"));
  mockAgentsApi.update.mockImplementation(async () => {
    mockAgentsApi.get.mockResolvedValue(recolored);
    return recolored;
  });
  await chooseColor("Cherry pop");

  expect(mockAgentsApi.update).toHaveBeenCalledExactlyOnceWith(
    AGENT_ID,
    { appearance: appearanceForPalette("cherry-pop") },
    COMPANY_ID,
  );
  expect(headerAvatar()).toContain("/cherry-pop/");
});

it("shows why a color was not saved and keeps the current one", async () => {
  await openAgent(appearanceForPalette("arctic-blue"));

  mockAgentsApi.update.mockRejectedValue(new Error("Operator access required"));
  await chooseColor("Cherry pop");

  expect(document.body.textContent).toContain("Operator access required");
  expect(headerAvatar()).toContain("/arctic-blue/");
});

it("offers no color for an agent with an uploaded image", async () => {
  await openAgent({
    ...appearanceForPalette("arctic-blue"),
    customAvatarAssetId: "22222222-2222-4222-8222-222222222222",
  });

  expect(headerAvatar()).toContain("/api/assets/22222222-2222-4222-8222-222222222222/");
  expect(button("Change color")).toBeNull();
});

import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { useQueryClient } from "@tanstack/react-query";
import { Routes, Route, useNavigate } from "@/lib/router";
import { useCompany } from "@/context/CompanyContext";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { Layout } from "@/components/Layout";
import { Agents } from "@/pages/Agents";
import { AgentDetail } from "@/pages/AgentDetail";
import { queryKeys } from "@/lib/queryKeys";
import { taskCollectionPreferencesStorageKey } from "@/lib/task-collection-preferences";
import { models as claudeLocalModels } from "@paperclipai/adapter-claude-local";
import { models as codexLocalModels } from "@paperclipai/adapter-codex-local";
import { models as geminiLocalModels } from "@paperclipai/adapter-gemini-local";
import { models as grokLocalModels } from "@paperclipai/adapter-grok-local";
import type {
  Agent,
  AiConnectionBinding,
  AiManagedConnectionSummary,
  Environment,
} from "@paperclipai/shared";
import { storybookAgents } from "../../fixtures/paperclipData";
import { resetOnboardingFixtureState, setOnboardingFixtureState } from "../../fixtures/onboardingEnvironment";

const companyId = "company-storybook";
const uuid = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const accounts: AiManagedConnectionSummary[] = [
  {
    id: uuid(1),
    grantId: uuid(101),
    companyId,
    name: "OpenAI · Engineering",
    provider: "openai",
    method: "api_key",
    ownership: "shared",
    status: "connected",
    isDefault: false,
  },
  {
    id: uuid(2),
    grantId: uuid(102),
    companyId,
    name: "Anthropic · Engineering",
    provider: "anthropic",
    method: "api_key",
    ownership: "shared",
    status: "connected",
    isDefault: false,
  },
  {
    id: uuid(3),
    grantId: uuid(103),
    companyId,
    name: "Google · Engineering",
    provider: "google",
    method: "api_key",
    ownership: "shared",
    status: "connected",
    isDefault: false,
  },
  {
    id: uuid(4),
    grantId: uuid(104),
    companyId,
    name: "xAI · Engineering",
    provider: "xai",
    method: "api_key",
    ownership: "shared",
    status: "connected",
    isDefault: false,
  },
];

const sandboxEnv: Environment = {
  id: "env-model-upgrade-sandbox",
  name: "Paperclip Sandbox",
  description: null,
  driver: "sandbox",
  status: "active",
  config: { provider: "daytona" },
  envVars: {},
  metadata: { managedByPaperclip: true },
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

interface SeedAgentSpec {
  id: string;
  urlKey: string;
  name: string;
  title: string;
  adapterType: string;
  model: string;
  accountIdx: number;
  status?: Agent["status"];
}

const SEED_SPECS: SeedAgentSpec[] = [
  { id: uuid(201), urlKey: "atlas", name: "Atlas", title: "Engineering lead", adapterType: "codex_local", model: "gpt-6.1-sol", accountIdx: 0, status: "running" },
  { id: uuid(202), urlKey: "sage", name: "Sage", title: "Staff researcher", adapterType: "claude_local", model: "claude-opus-5-5", accountIdx: 1, status: "idle" },
  { id: uuid(203), urlKey: "nova", name: "Nova", title: "Frontend engineer", adapterType: "claude_local", model: "claude-sonnet-4-6", accountIdx: 1, status: "idle" },
  { id: uuid(204), urlKey: "pixel", name: "Pixel", title: "Systems architect", adapterType: "claude_local", model: "claude-opus-5-6", accountIdx: 1, status: "idle" },
  { id: uuid(205), urlKey: "vector", name: "Vector", title: "Release engineer", adapterType: "codex_local", model: "gpt-6.3-astra", accountIdx: 0, status: "idle" },
  { id: uuid(206), urlKey: "orbit", name: "Orbit", title: "Market analyst", adapterType: "gemini_local", model: "gemini-3.5-flash", accountIdx: 2, status: "idle" },
  { id: uuid(207), urlKey: "spark", name: "Spark", title: "Triage engineer", adapterType: "grok_local", model: "grok-4.5", accountIdx: 3, status: "idle" },
];

function buildUpgradeAgents(): Agent[] {
  const now = Date.now();
  return SEED_SPECS.map((spec, idx) => {
    const account = accounts[spec.accountIdx]!;
    const binding: AiConnectionBinding = {
      provider: account.provider,
      method: account.method,
      mode: "shared",
      connectionId: account.id,
      grantId: account.grantId,
    };
    return {
      ...storybookAgents[idx % storybookAgents.length]!,
      id: spec.id,
      urlKey: spec.urlKey,
      name: spec.name,
      title: spec.title,
      companyId,
      adapterType: spec.adapterType,
      adapterConfig: { model: spec.model, cwd: "/workspace" },
      runtimeConfig: {
        heartbeat: { intervalSec: 900, enabled: false, wakeOnDemand: true },
        aiConnection: binding,
      },
      defaultEnvironmentId: sandboxEnv.id,
      status: spec.status ?? "idle",
      pausedAt: null,
      lastHeartbeatAt: new Date(now - (idx + 1) * 8 * 60_000),
    };
  });
}

function adapterModelsFor(adapterType: string) {
  switch (adapterType) {
    case "claude_local":
      return claudeLocalModels;
    case "codex_local":
      return codexLocalModels;
    case "gemini_local":
      return geminiLocalModels;
    case "grok_local":
      return grokLocalModels;
    default:
      return [];
  }
}

function ModelUpgradesStoryPage({ initialRoute }: { initialRoute: string }) {
  const [ready, setReady] = useState(false);
  const client = useQueryClient();
  const navigate = useNavigate();
  const { setSelectedCompanyId } = useCompany();

  useEffect(() => {
    resetOnboardingFixtureState();
    setOnboardingFixtureState({ environments: "local", authSignal: "present", localLoginStatus: "ready" });

    const rosterPreferenceKey = taskCollectionPreferencesStorageKey({
      companyId,
      collectionKey: "agents-roster",
    });
    let previousRosterPreference: string | null = null;
    try {
      previousRosterPreference = localStorage.getItem(rosterPreferenceKey);
      localStorage.removeItem(rosterPreferenceKey);
    } catch {
      // Ignore storage access failures in restricted preview environments.
    }

    let agents = buildUpgradeAgents();
    const liveRuns = [{ id: "run-live-atlas", agentId: agents[0]!.id, status: "running" }];
    const previous = window.fetch;

    const fixtureFetch: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        location.origin,
      );
      const path = url.pathname;
      const method = (init?.method ?? "GET").toUpperCase();

      if (path === `/api/companies/${companyId}/agents`) return Response.json(agents);
      if (path === `/api/companies/${companyId}/environments`) return Response.json([sandboxEnv]);
      if (path === `/api/companies/${companyId}/environments/capabilities`) {
        return Response.json({ sandboxProviders: {} });
      }
      if (path === `/api/companies/${companyId}/live-runs`) return Response.json(liveRuns);
      if (path === `/api/instance/settings`) {
        return Response.json({
          defaultEnvironmentId: sandboxEnv.id,
          experimental: { enableBuiltInAgents: false, enableEnvironments: true },
        });
      }
      if (path === `/api/companies/${companyId}/ai-connections`) {
        return Response.json({
          currentUserId: "user-maya",
          canManageConnections: true,
          connections: accounts,
          pools: [],
        });
      }
      if (path === `/api/companies/${companyId}/sidebar-preferences/me/pins`) {
        return Response.json({ companyId, pinnedKeys: ["/apps"], updatedAt: null });
      }

      const adapterModelsMatch = path.match(/^\/api\/companies\/[^/]+\/adapters\/([^/]+)\/models$/);
      if (adapterModelsMatch) {
        return Response.json(adapterModelsFor(decodeURIComponent(adapterModelsMatch[1]!)));
      }

      const agentMatch = path.match(/^\/api\/agents\/([^/]+)$/);
      if (agentMatch) {
        const ref = decodeURIComponent(agentMatch[1]!);
        const foundIdx = agents.findIndex((a) => a.id === ref || a.urlKey === ref);
        if (foundIdx !== -1) {
          if (method === "PATCH") {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              runtimeSettings?: { model?: string };
              adapterConfig?: Record<string, unknown>;
            };
            const current = agents[foundIdx]!;
            const nextModel = body.runtimeSettings?.model ?? (body.adapterConfig?.model as string | undefined);
            const updated: Agent = {
              ...current,
              adapterConfig: {
                ...current.adapterConfig,
                ...(body.adapterConfig ?? {}),
                ...(nextModel ? { model: nextModel } : {}),
              },
            };
            agents = agents.map((item, i) => (i === foundIdx ? updated : item));
            return Response.json(updated);
          }
          return Response.json({
            ...agents[foundIdx]!,
            chainOfCommand: [],
            access: { canAssignTasks: true, taskAssignSource: "explicit_grant", membership: null, grants: [] },
          });
        }
      }

      return previous(input, init);
    };

    window.fetch = fixtureFetch;
    client.setQueryData(queryKeys.agents.list(companyId), agents);
    client.setQueryData(queryKeys.environments.list(companyId), [sandboxEnv]);
    client.setQueryData(queryKeys.liveRuns(companyId), liveRuns);
    client.setQueryData(queryKeys.instance.settings, {
      defaultEnvironmentId: sandboxEnv.id,
      experimental: { enableBuiltInAgents: false, enableEnvironments: true },
    });
    client.setQueryData(["ai-connections", companyId], {
      currentUserId: "user-maya",
      canManageConnections: true,
      connections: accounts,
      pools: [],
    });
    setSelectedCompanyId(companyId);
    navigate(initialRoute, { replace: true });
    setReady(true);

    return () => {
      if (window.fetch === fixtureFetch) window.fetch = previous;
      resetOnboardingFixtureState();
      try {
        if (previousRosterPreference === null) {
          localStorage.removeItem(rosterPreferenceKey);
        } else {
          localStorage.setItem(rosterPreferenceKey, previousRosterPreference);
        }
      } catch {
        // Ignore storage access failures.
      }
    };
  }, [client, initialRoute, navigate, setSelectedCompanyId]);

  return ready ? (
    <PluginLauncherProvider>
      <Routes>
        <Route path="/:companyPrefix" element={<Layout />}>
          <Route path="agents/all" element={<Agents />} />
          <Route path="agents/:agentId/:tab?" element={<AgentDetail />} />
        </Route>
      </Routes>
    </PluginLauncherProvider>
  ) : null;
}

const meta = {
  id: "agents-model-upgrades",
  title: "Agents and reusable capabilities/Hiring, configuration, and organization/Agents/Model upgrades",
  component: ModelUpgradesStoryPage,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Production /agents/all roster and AgentDetail runtime configuration showing automatic same-class 'clearly upgrade' model recommendations, one-click confirmation popovers, and inline config banners.",
      },
    },
    paperclip: {
      capabilities: ["agents/organization", "runs-adapters/validation"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Production Agents roster, AgentBulkRoster, AgentModelUpgradeButton, AgentDetail, AgentConfigForm, and AgentModelUpgradeBanner backed by mutable HTTP fixtures.",
    },
  },
  args: {
    initialRoute: "/PAP/agents/all",
  },
  render: (args) => <ModelUpgradesStoryPage {...args} />,
} satisfies Meta<typeof ModelUpgradesStoryPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const RosterWithUpgrades: Story = {
  args: { initialRoute: "/PAP/agents/all" },
};

export const RosterUpgradePopoverOpen: Story = {
  args: { initialRoute: "/PAP/agents/all" },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const upgradeButton = await page.findByRole("button", { name: "Upgrade Atlas to gpt-6.2-sol" });
    await userEvent.click(upgradeButton);
    await expect(
      await within(document.body).findByText("gpt-6.2-sol is available. Do you want to upgrade Atlas?"),
    ).toBeInTheDocument();
  },
};

export const RosterAfterUpgrade: Story = {
  args: { initialRoute: "/PAP/agents/all" },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const upgradeButton = await page.findByRole("button", { name: "Upgrade Atlas to gpt-6.2-sol" });
    await userEvent.click(upgradeButton);
    const confirmButton = await within(document.body).findByRole("button", { name: "Upgrade agent" });
    await userEvent.click(confirmButton);
    await waitFor(() => {
      expect(page.getByText("Upgraded Atlas to gpt-6.2-sol.")).toBeInTheDocument();
    });
  },
};

export const ConfigPageCodexUpgrade: Story = {
  args: { initialRoute: "/PAP/agents/atlas/runtime" },
};

export const ConfigPageClaudeUpgrade: Story = {
  args: { initialRoute: "/PAP/agents/sage/runtime" },
};

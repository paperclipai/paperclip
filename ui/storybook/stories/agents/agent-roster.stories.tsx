import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { useQueryClient } from "@tanstack/react-query";
import { Routes, Route, useNavigate } from "@/lib/router";
import { useCompany } from "@/context/CompanyContext";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { Layout } from "@/components/Layout";
import { Agents } from "@/pages/Agents";
import { queryKeys } from "@/lib/queryKeys";
import { taskCollectionPreferencesStorageKey } from "@/lib/task-collection-preferences";
import type { CompanyUserDirectoryEntry } from "@/api/access";
import type {
  Agent,
  AiConnectionBinding,
  AiManagedConnectionSummary,
  Environment,
} from "@paperclipai/shared";
import { storybookAgents } from "../../fixtures/paperclipData";
import { connections, harnesses, roster } from "../../support/design-proposals/bulk-agent-settings-data";

const companyId = "company-storybook";
const uuid = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function svgAvatar(bg: string, fg: string, initials: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="32" fill="${bg}"/><text x="32" y="34" text-anchor="middle" dominant-baseline="central" font-family="system-ui,sans-serif" font-size="24" font-weight="600" fill="${fg}">${initials}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const accounts: AiManagedConnectionSummary[] = connections.map((c, i) => ({
  ...c,
  id: uuid(i + 1),
  grantId: uuid(i + 101),
  isDefault: false,
}));

const directoryUsers: CompanyUserDirectoryEntry[] = [
  {
    principalId: "user-maya",
    status: "active",
    membershipRole: "owner",
    user: {
      id: "user-maya",
      name: "Maya Lin",
      email: "maya@paperclip.ai",
      image: svgAvatar("#2563EB", "#FFFFFF", "ML"),
    },
  },
  {
    principalId: "user-devon",
    status: "active",
    membershipRole: "admin",
    user: {
      id: "user-devon",
      name: "Devon Brooks",
      email: "devon@paperclip.ai",
      image: svgAvatar("#0F766E", "#FFFFFF", "DB"),
    },
  },
  {
    principalId: "user-priya",
    status: "active",
    membershipRole: "member",
    user: {
      id: "user-priya",
      name: "Priya Nair",
      email: "priya@paperclip.ai",
      image: svgAvatar("#7C3AED", "#FFFFFF", "PN"),
    },
  },
];

const legacySandboxEnv: Environment = {
  id: "env-legacy-sandbox",
  name: "Paperclip Sandbox (Legacy)",
  description: null,
  driver: "sandbox",
  status: "active",
  config: { provider: "daytona" },
  envVars: {},
  metadata: { managedByPaperclip: true },
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

const localEnv: Environment = {
  id: "env-local",
  name: "Local",
  description: null,
  driver: "local",
  status: "active",
  config: {},
  envVars: {},
  metadata: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

const environments: Environment[] = [legacySandboxEnv, localEnv];

const creatorAssignments = ["user-maya", "user-devon", "user-priya", "user-maya", "user-devon", "user-priya", "user-maya"];

function buildRosterAgents(): Agent[] {
  const now = Date.now();
  const heartbeatOffsetsMs = [
    2 * 60_000,
    18 * 60_000,
    3 * 3600_000,
    26 * 3600_000,
    null,
    5 * 60_000,
    48 * 3600_000,
  ];
  const envAssignments: Array<string | null> = [
    legacySandboxEnv.id,
    legacySandboxEnv.id,
    localEnv.id,
    legacySandboxEnv.id,
    localEnv.id,
    legacySandboxEnv.id,
    null,
  ];
  return roster.map((r, i) => {
    const connection = accounts[connections.findIndex((c) => c.id === r.connectionId)];
    const binding: AiConnectionBinding | undefined = connection
      ? {
          provider: connection.provider,
          method: connection.method,
          mode: "shared",
          connectionId: connection.id,
          grantId: connection.grantId,
        }
      : undefined;
    const offset = heartbeatOffsetsMs[i % heartbeatOffsetsMs.length];
    return {
      ...storybookAgents[i % storybookAgents.length],
      id: uuid(i + 201),
      urlKey: r.id,
      name: r.name,
      title: r.title,
      companyId,
      adapterType: r.harness === "external" ? "http" : harnesses[r.harness].adapter,
      adapterConfig: { model: r.model, cwd: "/workspace" },
      runtimeConfig: {
        heartbeat: { intervalSec: 900 },
        ...(binding ? { aiConnection: binding } : {}),
      },
      defaultEnvironmentId: envAssignments[i % envAssignments.length] ?? null,
      status: r.paused ? "paused" : i === 0 ? "running" : "idle",
      pausedAt: r.paused ? new Date("2026-10-22T00:00:00Z") : null,
      lastHeartbeatAt: offset !== null ? new Date(now - offset) : null,
      createdByUserId: creatorAssignments[i % creatorAssignments.length] ?? null,
    };
  });
}

function AgentsRosterStoryPage() {
  const [ready, setReady] = useState(false);
  const client = useQueryClient();
  const navigate = useNavigate();
  const { setSelectedCompanyId } = useCompany();

  useEffect(() => {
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
    const agents = buildRosterAgents();
    const liveRuns = [
      {
        id: "run-live-1",
        agentId: agents[0].id,
        status: "running",
      },
    ];
    const previous = window.fetch;
    window.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        location.origin,
      );
      const path = url.pathname;
      if (path === `/api/companies/${companyId}/agents`) return Response.json(agents);
      if (path === `/api/companies/${companyId}/environments`) return Response.json(environments);
      if (path === `/api/companies/${companyId}/environments/capabilities`) {
        return Response.json({ sandboxProviders: {} });
      }
      if (path === `/api/companies/${companyId}/live-runs`) return Response.json(liveRuns);
      if (path === `/api/instance/settings`) {
        return Response.json({
          defaultEnvironmentId: legacySandboxEnv.id,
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
      if (path === `/api/companies/${companyId}/user-directory`) {
        return Response.json({ users: directoryUsers });
      }
      if (path === `/api/companies/${companyId}/sidebar-preferences/me/pins`) {
        return Response.json({ companyId, pinnedKeys: ["/apps"], updatedAt: null });
      }
      return previous(input, init);
    };
    client.setQueryData(queryKeys.agents.list(companyId), agents);
    client.setQueryData(queryKeys.environments.list(companyId), environments);
    client.setQueryData(queryKeys.liveRuns(companyId), liveRuns);
    client.setQueryData(queryKeys.instance.settings, {
      defaultEnvironmentId: legacySandboxEnv.id,
      experimental: { enableBuiltInAgents: false, enableEnvironments: true },
    });
    client.setQueryData(["ai-connections", companyId], {
      currentUserId: "user-maya",
      canManageConnections: true,
      connections: accounts,
      pools: [],
    });
    client.setQueryData(queryKeys.access.companyUserDirectory(companyId), { users: directoryUsers });
    setSelectedCompanyId(companyId);
    navigate("/PAP/agents/all", { replace: true });
    setReady(true);
    return () => {
      window.fetch = previous;
      try {
        if (previousRosterPreference === null) {
          localStorage.removeItem(rosterPreferenceKey);
        } else {
          localStorage.setItem(rosterPreferenceKey, previousRosterPreference);
        }
      } catch {
        // Ignore storage access failures in restricted preview environments.
      }
    };
  }, [client, navigate, setSelectedCompanyId]);

  return ready ? (
    <PluginLauncherProvider>
      <Routes>
        <Route path="/:companyPrefix" element={<Layout />}>
          <Route path="agents/all" element={<Agents />} />
        </Route>
      </Routes>
    </PluginLauncherProvider>
  ) : null;
}

const meta = {
  id: "agents-roster",
  title: "Agents and reusable capabilities/Hiring, configuration, and organization/Agents/Roster",
  component: AgentsRosterStoryPage,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/agents/all"],
    paperclip: {
      capabilities: ["agents/organization"],
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Actual Agents page (/PAP/agents/all) with chats-sidebar-style 40px rows, hover-revealed checkboxes, Columns3 column picker, Environment column without 'Managed by Paperclip', and optional Status (Live without duplicate Running) and Last run columns hidden by default.",
    },
  },
} satisfies Meta<typeof AgentsRosterStoryPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DefaultDark: Story = {};

export const DefaultLight: Story = {
  globals: { theme: "light" },
};

export const ColumnsPickerOpen: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const trigger = await page.findByRole("button", { name: "Columns" });
    await userEvent.click(trigger);
    const screen = within(canvasElement.ownerDocument.body);
    await expect(await screen.findByRole("menuitemcheckbox", { name: "Status" })).toHaveAttribute("aria-checked", "false");
    await expect(screen.getByRole("menuitemcheckbox", { name: "Environment" })).toHaveAttribute("aria-checked", "true");
    await expect(screen.getByRole("menuitemcheckbox", { name: "Last run" })).toHaveAttribute("aria-checked", "false");
  },
};

export const WithStatusAndLastRun: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const screen = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole("button", { name: "Columns" }));
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Status" }));
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Last run" }));
    await userEvent.keyboard("{Escape}");
    await expect(page.getByRole("columnheader", { name: "Status" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Last run" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Environment" })).toBeVisible();
  },
};

export const RowSelected: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const checkbox = await page.findByRole("checkbox", { name: "Select Atlas" });
    await userEvent.click(checkbox);
    await expect(checkbox).toBeChecked();
  },
};

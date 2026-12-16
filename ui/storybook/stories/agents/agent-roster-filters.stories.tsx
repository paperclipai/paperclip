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
import type { CompanyUserDirectoryEntry } from "@/api/access";
import type { Agent, AiConnectionBinding, AiManagedConnectionSummary } from "@paperclipai/shared";
import { storybookAgents } from "../../fixtures/paperclipData";
import { connections, harnesses, roster } from "../../support/design-proposals/bulk-agent-settings-data";

const companyId = "company-storybook";
const uuid = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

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
  {
    principalId: "user-sam",
    status: "active",
    membershipRole: "member",
    user: {
      id: "user-sam",
      name: "Sam Rivera",
      email: "sam@paperclip.ai",
      image: null,
    },
  },
];

const creatorAssignments = [
  "user-maya",
  "user-devon",
  "user-priya",
  "user-maya",
  "user-sam",
  "user-devon",
  "user-removed",
];

function buildRosterAgents(): Agent[] {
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
    return {
      ...storybookAgents[0],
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
      status: r.paused ? "paused" : i === 0 ? "running" : "idle",
      pausedAt: r.paused ? new Date("2026-10-22T00:00:00Z") : null,
      createdByUserId: creatorAssignments[i % creatorAssignments.length] ?? null,
    };
  });
}

function AgentsFiltersStoryPage({ failFirstDirectory = false }: { failFirstDirectory?: boolean }) {
  const [ready, setReady] = useState(false);
  const client = useQueryClient();
  const navigate = useNavigate();
  const { setSelectedCompanyId } = useCompany();

  useEffect(() => {
    const agents = buildRosterAgents();
    let failedDirectoryOnce = false;
    const previous = window.fetch;
    window.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        location.origin,
      );
      const path = url.pathname;
      if (path === `/api/companies/${companyId}/agents`) return Response.json(agents);
      if (path === `/api/companies/${companyId}/ai-connections`) {
        return Response.json({
          currentUserId: "user-maya",
          canManageConnections: true,
          connections: accounts,
          pools: [],
        });
      }
      if (path === `/api/companies/${companyId}/user-directory`) {
        if (failFirstDirectory && !failedDirectoryOnce) {
          failedDirectoryOnce = true;
          return Response.json({ error: "User directory temporarily unavailable." }, { status: 503 });
        }
        return Response.json({ users: directoryUsers });
      }
      return previous(input, init);
    };
    client.setQueryData(queryKeys.agents.list(companyId), agents);
    client.setQueryData(["ai-connections", companyId], {
      currentUserId: "user-maya",
      canManageConnections: true,
      connections: accounts,
      pools: [],
    });
    client.removeQueries({ queryKey: queryKeys.access.companyUserDirectory(companyId) });
    setSelectedCompanyId(companyId);
    navigate("/PAP/agents/all", { replace: true });
    setReady(true);
    return () => {
      window.fetch = previous;
    };
  }, [client, navigate, setSelectedCompanyId, failFirstDirectory]);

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
  id: "agents-roster-filters",
  title: "Agents and reusable capabilities/Hiring, configuration, and organization/Agents/Roster filters",
  component: AgentsFiltersStoryPage,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/agents/all"],
    paperclip: {
      capabilities: ["agents/organization"],
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Actual Agents page (/PAP/agents/all) with the rich searchable multiselect filter popover: Model, Status, Harness, Connection, and Created by with user avatars and initials fallback. Uses fixture agents, AI connections, and company user directory responses.",
    },
  },
} satisfies Meta<typeof AgentsFiltersStoryPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PopoverOpenDark: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const screen = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole("button", { name: "Filter agents" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Agent filter choices" }));
    await expect(dialog.getByRole("textbox", { name: "Search creators" })).toBeVisible();
    await expect(await dialog.findByRole("checkbox", { name: "Maya Lin" })).toBeVisible();
  },
};

export const PopoverOpenLight: Story = {
  globals: { theme: "light" },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const screen = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole("button", { name: "Filter agents" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Agent filter choices" }));
    await userEvent.click(await dialog.findByRole("checkbox", { name: "Maya Lin" }));
    await userEvent.click(dialog.getByRole("checkbox", { name: "Devon Brooks" }));
    await userEvent.click(dialog.getByRole("checkbox", { name: "Codex" }));
    await expect(dialog.getByRole("button", { name: "Clear filters" })).toBeVisible();
  },
};

export const SearchAndMultiselectJourney: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const screen = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole("button", { name: "Filter agents" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Agent filter choices" }));
    await expect(await dialog.findByRole("checkbox", { name: "Maya Lin" })).toBeVisible();

    // Search creators by email and select Maya Lin
    const creatorSearch = dialog.getByRole("textbox", { name: "Search creators" });
    await userEvent.type(creatorSearch, "maya@paperclip.ai");
    await expect(dialog.getByRole("checkbox", { name: "Maya Lin" })).toBeVisible();
    await expect(dialog.queryByRole("checkbox", { name: "Devon Brooks" })).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole("checkbox", { name: "Maya Lin" }));

    // Clear search and also select Priya Nair (OR within Created by)
    await userEvent.clear(creatorSearch);
    await userEvent.click(dialog.getByRole("checkbox", { name: "Priya Nair" }));

    // Search models and narrow by model
    const modelSearch = dialog.getByRole("textbox", { name: "Search models" });
    await userEvent.type(modelSearch, "gpt-5.3");
    await userEvent.click(dialog.getByRole("checkbox", { name: "gpt-5.3-codex" }));

    // Verify Clear filters restores all agents
    await userEvent.click(dialog.getByRole("button", { name: "Clear filters" }));
    await expect(dialog.queryByRole("button", { name: "Clear filters" })).not.toBeInTheDocument();
  },
};

export const DirectoryRetryJourney: Story = {
  args: { failFirstDirectory: true },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const screen = within(canvasElement.ownerDocument.body);

    // Wait for initial /user-directory failure alert and select the fallback creator before retry
    const creatorAlert = (await page.findByText(/Creator names couldn’t be loaded/)).closest('[role="alert"]') as HTMLElement;
    await userEvent.click(page.getByRole("button", { name: "Filter agents" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Agent filter choices" }));
    await userEvent.click(await dialog.findByRole("checkbox", { name: "user-rem" }));
    await userEvent.keyboard("{Escape}");

    // Retry triggers a fresh /user-directory request that resolves with the story's directoryUsers
    await userEvent.click(within(creatorAlert).getByRole("button", { name: "Retry" }));
    await userEvent.click(page.getByRole("button", { name: "Filter agents" }));
    const refreshedDialog = within(await screen.findByRole("dialog", { name: "Agent filter choices" }));
    await expect(await refreshedDialog.findByRole("checkbox", { name: "Maya Lin" })).toBeVisible();
    await expect(refreshedDialog.getByRole("checkbox", { name: "Former member" })).toBeChecked();
    await expect(refreshedDialog.queryByText(/Previously selected/)).not.toBeInTheDocument();
  },
};

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { CostByProviderModel, CostSummary, ProviderQuotaResult } from "@paperclipai/shared";
import { Layout } from "@/components/Layout";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { Route, Routes, useLocation, useNavigate } from "@/lib/router";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { CompanySettings } from "@/pages/CompanySettings";
import { InstanceExperimentalSettings } from "@/pages/InstanceExperimentalSettings";
import { NotificationSettings } from "@/pages/NotificationSettings";
import { ProfileSettings } from "@/pages/ProfileSettings";
import { SettingsAppearance } from "@/pages/SettingsAppearance";
import { SettingsShortcuts } from "@/pages/SettingsShortcuts";
import { SettingsUsage } from "@/pages/SettingsUsage";
import { prepareFixtureApi } from "../../support/capability-gaps/api";
import { storybookAgents, storybookAuthSession, storybookSidebarBadges } from "../../fixtures/paperclipData";

const COMPANY_ID = "company-storybook";
const HOUR = 60 * 60 * 1000;

function quotaFixture(): ProviderQuotaResult[] {
  const now = Date.now();
  const capturedAt = new Date(now - 60 * 1000).toISOString();
  return [
    {
      provider: "anthropic",
      accountKey: "anthropic:max",
      accountLabel: "Claude Max",
      capturedAt,
      ok: true,
      windows: [
        { label: "5 hours", usedPercent: 41, resetsAt: new Date(now + 3 * HOUR).toISOString(), valueLabel: null },
        { label: "Week", usedPercent: 96, resetsAt: new Date(now + 52 * HOUR).toISOString(), valueLabel: null },
        { label: "Week, Opus", usedPercent: 97, resetsAt: new Date(now + 52 * HOUR).toISOString(), valueLabel: null },
      ],
    },
    {
      provider: "openai",
      accountKey: "openai:pro",
      accountLabel: "ChatGPT Pro",
      capturedAt,
      ok: true,
      windows: [
        { label: "5 hours", usedPercent: 12, resetsAt: new Date(now + 38 * 60 * 1000).toISOString(), valueLabel: null },
        { label: "Week", usedPercent: 54, resetsAt: new Date(now + 100 * HOUR).toISOString(), valueLabel: null },
      ],
    },
  ];
}

function providerRow(provider: string, model: string, runs: number, tokens: number, costCents: number): CostByProviderModel {
  return {
    provider,
    biller: provider,
    billingType: "subscription_included",
    model,
    costCents,
    inputTokens: Math.round(tokens * 0.7),
    cachedInputTokens: Math.round(tokens * 0.2),
    outputTokens: Math.round(tokens * 0.1),
    apiRunCount: 0,
    subscriptionRunCount: runs,
    subscriptionCachedInputTokens: 0,
    subscriptionInputTokens: 0,
    subscriptionOutputTokens: 0,
  };
}

const weekFixture: CostByProviderModel[] = [
  providerRow("anthropic", "claude-opus-5-5", 7, 238_000, 0),
  providerRow("openai", "gpt-6.2-sol", 18, 523_000, 0),
  providerRow("openrouter", "deepseek-v4", 3, 41_000, 1840),
];

const monthSummary: CostSummary = {
  eventCount: 61,
  pendingRunCount: 0,
  unpricedEventCount: 0,
  pricingComplete: true,
  companyId: COMPANY_ID,
  spendCents: 4620,
  budgetCents: 20000,
  utilizationPercent: 23.1,
};

function settingsRoutes() {
  return prepareFixtureApi([
    { path: /^\/api\/companies\/[^/]+\/costs\/quota-windows$/, read: () => quotaFixture() },
    { path: /^\/api\/companies\/[^/]+\/costs\/by-provider$/, read: () => weekFixture },
    { path: /^\/api\/companies\/[^/]+\/costs\/summary$/, read: () => monthSummary },
    {
      path: "/api/workspace-preferences/me",
      method: "GET",
      read: () => ({ userId: storybookAuthSession.user.id, coordinatorWorkspaceEnabled: true, updatedAt: null }),
    },
  ]).cleanup;
}

function SettingsShellHarness({ path }: { path: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { selectedCompanyId, setSelectedCompanyId } = useCompany();
  const [ready, setReady] = useState(false);
  const initializedPath = useRef<string | null>(null);

  useEffect(() => {
    if (initializedPath.current === path) return;
    initializedPath.current = path;
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), storybookAgents);
    queryClient.setQueryData(queryKeys.sidebarBadges(COMPANY_ID), storybookSidebarBadges);
    setSelectedCompanyId(COMPANY_ID);
    navigate(path, { replace: true });
    setReady(true);
  }, [navigate, path, queryClient, setSelectedCompanyId]);

  if (!ready || selectedCompanyId !== COMPANY_ID || location.pathname === "/PAP/storybook") return null;

  return (
    <PluginLauncherProvider>
      <Routes>
        <Route path="/:companyPrefix" element={<Layout />}>
          <Route path="company/settings" element={<CompanySettings />} />
          <Route path="company/settings/usage" element={<SettingsUsage />} />
          <Route path="company/settings/appearance" element={<SettingsAppearance />} />
          <Route path="company/settings/shortcuts" element={<SettingsShortcuts />} />
          <Route path="company/settings/notifications" element={<NotificationSettings />} />
          <Route path="company/settings/instance/profile" element={<ProfileSettings />} />
          <Route path="company/settings/instance/experimental" element={<InstanceExperimentalSettings />} />
        </Route>
      </Routes>
    </PluginLauncherProvider>
  );
}

const meta = {
  id: "product-settings-shell",
  title: "Oversight and operation/Navigation, profile, and announcements/Settings shell",
  component: SettingsShellHarness,
  args: { path: "/PAP/company/settings/usage" },
  beforeEach: settingsRoutes,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["navigation-preferences/preferences"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "The real Layout with the grouped Settings menu (Personal, Agents, Workspace, Billing, Data) and the restyled pages. Quota windows, weekly provider usage and month spend are fixtures; feature flags use the shared Storybook experimental fixture.",
    },
  },
} satisfies Meta<typeof SettingsShellHarness>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Usage: Story = {
  args: { path: "/PAP/company/settings/usage" },
};

export const FeatureFlags: Story = {
  args: { path: "/PAP/company/settings/instance/experimental" },
};

export const Shortcuts: Story = {
  args: { path: "/PAP/company/settings/shortcuts" },
};

export const General: Story = {
  args: { path: "/PAP/company/settings" },
};

export const Notifications: Story = {
  args: { path: "/PAP/company/settings/notifications" },
};

export const Profile: Story = {
  args: { path: "/PAP/company/settings/instance/profile" },
};

export const Appearance: Story = {
  args: { path: "/PAP/company/settings/appearance" },
};

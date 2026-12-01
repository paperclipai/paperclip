import { useMemo, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import type { AttentionFeed, AttentionItem } from "@paperclipai/shared";
import { expect, waitFor, within } from "storybook/test";
import { coordinatorAttentionQueryKey } from "@/lib/coordinator-attention";
import { installFixtureApi } from "../../support/capability-gaps/api";
import { storybookAuthSession, storybookEmptyCostSummary } from "../../fixtures/paperclipData";
import { Layout } from "@/components/Layout";
import { Route, Routes } from "@/lib/router";
import CombinedDashboard from "@/pages/CombinedDashboard";
import { PluginLauncherProvider } from "@/plugins/launchers";

const companyId = "company-storybook";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function attentionItem(
  id: string,
  sourceKind: AttentionItem["sourceKind"],
  identifier: string,
  title: string,
  whyNow: string,
  minutes: number,
): AttentionItem {
  const issue = { kind: "issue", id: `issue-${id}`, companyId, title, identifier, status: "in_review", href: `/PAP/issues/${identifier}` };
  return {
    id, companyId, sourceKind, whyNow, severity: "high", rank: 0,
    subject: sourceKind === "approval" ? { ...issue, kind: "approval", id: `approval-${id}`, title, identifier: null, href: "/PAP/approvals" } : issue,
    relatedIssue: issue, dismissal: null, obligationKey: null, obligationLeadId: null, detail: null,
    decisionVerbs: [], inlineResolvable: false, activityAt: minutesAgo(minutes), createdAt: minutesAgo(minutes), updatedAt: minutesAgo(minutes),
  } as unknown as AttentionItem;
}

const NEEDS_YOU: AttentionItem[] = [
  attentionItem("a1", "approval", "PAP-214", "Hire a QA agent for the release train", "Approval requested by CEO.", 12),
  attentionItem("a2", "failed_run", "PAP-198", "Agent skills installation UX", "Typecheck failed after applying the requested dashboard change.", 40),
  attentionItem("a3", "issue_thread_interaction", "PAP-205", "Pick the onboarding copy", "CodexCoder asked which of two drafts to ship.", 95),
];

function PrimeNeedsYou({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  useMemo(() => {
    const feed = {
      companyId, generatedAt: new Date().toISOString(), totalCount: NEEDS_YOU.length, deskBadgeCount: NEEDS_YOU.length,
      viewCounts: { mine: NEEDS_YOU.length, unassigned: 0, company: 0, archived: 0, all: NEEDS_YOU.length },
      nextCursor: null, countsBySourceKind: {} as AttentionFeed["countsBySourceKind"], items: NEEDS_YOU,
    } as AttentionFeed;
    queryClient.setQueryData(coordinatorAttentionQueryKey(companyId, storybookAuthSession.user!.id, "mine"), feed);
  }, [queryClient]);
  return <>{children}</>;
}

function RoutedDashboardPage() {
  return (
    <PrimeNeedsYou>
    <PluginLauncherProvider>
      <Routes>
        <Route path="/:companyPrefix" element={<Layout />}>
          <Route path="overview" element={<CombinedDashboard />} />
        </Route>
      </Routes>
    </PluginLauncherProvider>
    </PrimeNeedsYou>
  );
}

const meta = {
  id: "activity-dashboard-mobile",
  title: "Oversight and operation/Dashboards and audit trails/Dashboard (Mobile)",
  component: RoutedDashboardPage,
  beforeEach: () => installFixtureApi([
    { path: `/api/companies/${companyId}/costs/summary`, read: () => storybookEmptyCostSummary },
    { path: `/api/companies/${companyId}/costs/by-agent`, read: () => [] },
    { path: `/api/companies/${companyId}/costs/by-project`, read: () => [] },
  ]).cleanup,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/overview"],
    docs: {
      description: {
        component:
          "The production Overview inside the app shell at mobile (390×844) and desktop viewports, including Now, Needs you, and Finished.",
      },
    },
    paperclip: {
      capabilities: ["activity/overview"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Mounts Layout with the shipped Overview route over Storybook API fixtures, with a seeded For you attention feed. Checks that the dashboard panels render and zero horizontal overflow on mobile; live WebSocket updates and server aggregation are not verified.",
    },
  },
} satisfies Meta<typeof RoutedDashboardPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DashboardMobile: Story = {
  globals: { viewport: { value: "mobile", isRotated: false } },
  parameters: {
    layout: "fullscreen",
    waitForViewport: true,
    initialEntries: ["/PAP/overview"],
  },
  play: async () => {
    const page = within(document.body);
    await expect(await page.findByRole("heading", { name: "Now" })).toBeVisible();
    await expect(await page.findByRole("heading", { name: "Needs you" })).toBeVisible();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth));
  },
};

export const DashboardDesktop: Story = {
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/overview"],
  },
  play: async () => {
    const page = within(document.body);
    await expect(await page.findByRole("heading", { name: "Now" })).toBeVisible();
    await expect(await page.findByRole("heading", { name: "Needs you" })).toBeVisible();
    await expect(await page.findByRole("heading", { name: "Finished" })).toBeVisible();
  },
};

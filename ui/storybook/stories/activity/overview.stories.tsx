import type { Meta, StoryObj } from "@storybook/react-vite";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { expect, userEvent, within } from "storybook/test";
import type { CompactIssue, IssueCostSummary } from "@paperclipai/shared";
import { Layout } from "@/components/Layout";
import { Route, Routes } from "@/lib/router";
import CombinedDashboard from "@/pages/CombinedDashboard";
import { PluginLauncherProvider } from "@/plugins/launchers";
import type { LiveRunForIssue } from "@/api/heartbeats";
import { storybookAgents, storybookProjects } from "../../fixtures/paperclipData";

const COMPANY_ID = "company-storybook";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type Scenario = "busy" | "quiet";

interface OverviewFixture {
  done: CompactIssue[];
  costs: Map<string, IssueCostSummary>;
  liveRuns: LiveRunForIssue[];
  liveIssues: Map<string, CompactIssue>;
  spend: { current: number; previous: number };
}

const DONE_TITLES: Array<[string, number, number, number, number]> = [
  // title, finished (minutes ago), took (minutes), cost (cents), runs
  ["Stress fixture for 5,000 run events", 18, 2, 184, 1],
  ["Retry backoff respects the provider reset", 180, 38, 210, 1],
  ["Show token usage per provider", 360, 72, 465, 2],
  ["Install skills for routed repositories", 1_500, 37, 231, 1],
  ["Move board cards between states", 2 * 1_440 + 30, 54, 302, 1],
  ["Clean up workspaces after a terminal state", 3 * 1_440, 22, 112, 1],
  ["Dependency graph for blocked tasks", 4 * 1_440 + 90, 108, 690, 3],
  ["Keychain storage for the API key", 6 * 1_440, 29, 147, 1],
  ["Light and dark theme toggle", 9 * 1_440, 44, 226, 1],
  ["Run event payload viewer", 12 * 1_440, 51, 338, 2],
];

function isoAgo(now: number, ms: number) {
  return new Date(now - ms).toISOString();
}

function compactIssue(now: number, input: { id: string; number: number; title: string; status: CompactIssue["status"]; agentId: string | null; projectId: string | null; startedAgo: number | null; completedAgo: number | null; reviewed?: boolean }): CompactIssue {
  return {
    id: input.id,
    companyId: COMPANY_ID,
    projectId: input.projectId,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: input.title,
    description: null,
    status: input.status,
    scope: "board",
    workMode: "standard",
    priority: "medium",
    reviewPolicy: input.reviewed ? "anyone" : null,
    assigneeAgentId: input.agentId,
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: null,
    issueNumber: input.number,
    identifier: `PAP-${input.number}`,
    requestDepth: 0,
    billingCode: null,
    executionWorkspaceId: null,
    startedAt: input.startedAgo === null ? null : isoAgo(now, input.startedAgo),
    completedAt: input.completedAgo === null ? null : isoAgo(now, input.completedAgo),
    cancelledAt: null,
    createdAt: isoAgo(now, 20 * DAY),
    updatedAt: isoAgo(now, input.completedAgo ?? 0),
    activeRecoveryAction: null,
    successfulRunHandoff: null,
  } as unknown as CompactIssue;
}

function costSummary(issueId: string, costCents: number, runCount: number, runtimeMs: number): IssueCostSummary {
  return { issueId, issueCount: 1, includeDescendants: true, costCents, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount, runtimeMs };
}

function buildFixture(scenario: Scenario): OverviewFixture {
  const now = Date.now();
  const agents = storybookAgents.slice(0, 2);
  const projects = storybookProjects.slice(0, 2);
  const costs = new Map<string, IssueCostSummary>();
  const liveIssues = new Map<string, CompactIssue>();
  if (scenario === "quiet") return { done: [], costs, liveRuns: [], liveIssues, spend: { current: 0, previous: 0 } };

  const done = DONE_TITLES.map(([title, finishedMin, tookMin, cents, runs], index) => {
    const id = `overview-done-${index + 1}`;
    costs.set(id, costSummary(id, cents, runs, tookMin * MINUTE));
    return compactIssue(now, {
      id,
      number: 140 - index,
      title,
      status: "done",
      agentId: agents[index % agents.length]?.id ?? null,
      projectId: projects[index % projects.length]?.id ?? null,
      startedAgo: (finishedMin + tookMin) * MINUTE,
      completedAgo: finishedMin * MINUTE,
      reviewed: index % 3 !== 1,
    });
  });

  const running = [
    { id: "overview-live-1", number: 141, title: "Ability to stop an individual run", agent: agents[0], startedAgo: 12 * MINUTE, cents: 121, status: "running", latest: "Wired the Stop button to the cancellation token." },
    { id: "overview-live-2", number: 142, title: "Record stops on the task timeline", agent: agents[1] ?? agents[0], startedAgo: 3 * MINUTE, cents: 18, status: "running", latest: "Reading the run event schema." },
    { id: "overview-live-3", number: 143, title: "Cost per task in dollars", agent: agents[0], startedAgo: null, cents: 0, status: "queued", latest: null },
  ];
  const liveRuns = running.map((item, index) => {
    liveIssues.set(item.id, compactIssue(now, {
      id: item.id, number: item.number, title: item.title, status: "in_progress",
      agentId: item.agent?.id ?? null, projectId: projects[0]?.id ?? null, startedAgo: item.startedAgo, completedAgo: null,
    }));
    costs.set(item.id, costSummary(item.id, item.cents, 1, item.startedAgo ?? 0));
    return {
      id: `overview-run-${index + 1}`,
      status: item.status,
      invocationSource: "assignment",
      triggerDetail: null,
      startedAt: item.startedAgo === null ? null : isoAgo(now, item.startedAgo),
      finishedAt: null,
      createdAt: isoAgo(now, (item.startedAgo ?? 2 * MINUTE) + MINUTE),
      agentId: item.agent?.id ?? "agent-unknown",
      agentName: item.agent?.name ?? "Agent",
      adapterType: "codex_local",
      issueId: item.id,
      currentStatusMessage: item.latest,
    } satisfies LiveRunForIssue;
  });

  return { done, costs, liveRuns, liveIssues, spend: { current: 3_822, previous: 4_405 } };
}

/** Answers the Overview's reads from the fixture and passes every other request on. */
function installOverviewApi(fixture: OverviewFixture) {
  const previous = window.fetch;
  window.fetch = async (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, window.location.origin);
    const path = url.pathname;
    const base = `/api/companies/${COMPANY_ID}`;
    if (path === `${base}/issues` && url.searchParams.get("status") === "done") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      return Response.json(offset > 0 ? [] : fixture.done);
    }
    // The task index the top of the page reads to name the tasks being worked on.
    if (path === `${base}/issues` && url.searchParams.get("view") === "index" && !url.searchParams.get("status")) {
      return Response.json([...fixture.done, ...fixture.liveIssues.values()]);
    }
    if (path === `${base}/costs/summary`) {
      const cents = url.searchParams.get("to") ? fixture.spend.previous : fixture.spend.current;
      return Response.json({ companyId: COMPANY_ID, eventCount: 40, pendingRunCount: 0, unpricedEventCount: 0, pricingComplete: true, spendCents: cents, budgetCents: 0, utilizationPercent: 0 });
    }
    if (path === `${base}/costs/by-agent` || path === `${base}/costs/by-project`) return Response.json([]);
    if (path === `${base}/live-runs`) return Response.json(fixture.liveRuns);
    const costMatch = path.match(/^\/api\/issues\/([^/]+)\/cost-summary$/);
    if (costMatch) {
      const summary = fixture.costs.get(decodeURIComponent(costMatch[1]!));
      return summary ? Response.json(summary) : Response.json({ error: "Not found" }, { status: 404 });
    }
    const issueMatch = path.match(/^\/api\/issues\/([^/]+)$/);
    if (issueMatch) {
      const issue = fixture.liveIssues.get(decodeURIComponent(issueMatch[1]!));
      if (issue) return Response.json(issue);
    }
    return previous(input, init);
  };
  return () => {
    window.fetch = previous;
  };
}

function OverviewSandbox({ scenario, children }: { scenario: Scenario; children: ReactNode }) {
  const [fixture] = useState(() => buildFixture(scenario));
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const restore = installOverviewApi(fixture);
    setReady(true);
    return restore;
  }, [fixture]);
  return ready ? <>{children}</> : null;
}

function RoutedOverviewPage({ scenario }: { scenario: Scenario }) {
  return (
    <OverviewSandbox scenario={scenario}>
      <PluginLauncherProvider>
        <Routes>
          <Route path="/:companyPrefix" element={<Layout />}>
            <Route path="overview" element={<CombinedDashboard />} />
          </Route>
        </Routes>
      </PluginLauncherProvider>
    </OverviewSandbox>
  );
}

const meta = {
  id: "activity-overview",
  title: "Oversight and operation/Dashboards and audit trails/Overview",
  component: RoutedOverviewPage,
  args: { scenario: "busy" },
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/overview"],
    docs: {
      description: {
        component:
          "Production Overview inside the app shell with live work, attention items, run history, and time and cost metrics for the selected range.",
      },
      story: { inline: false, height: "900px" },
    },
    paperclip: {
      capabilities: ["activity/overview"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Mounts Layout with the shipped Overview route. Done tasks, company spend, per-task cost summaries and live runs come from a scoped fetch fixture built relative to now; server aggregation and live updates are not verified.",
    },
  },
} satisfies Meta<typeof RoutedOverviewPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Busy: Story = {
  play: async () => {
    const page = within(document.body);
    await expect(await page.findByText("Tasks done")).toBeVisible();
    const finished = await page.findByRole("table", { name: "Finished tasks" });
    await expect(await within(finished).findByText(/Show token usage per provider/)).toBeVisible();
    const now = await page.findByRole("heading", { name: "Now" });
    await expect(await within(now.closest("section")!).findByText("Ability to stop an individual run")).toBeVisible();
  },
};

export const ThirtyDays: Story = {
  play: async () => {
    const page = within(document.body);
    await userEvent.click(await page.findByRole("radio", { name: "30 days" }));
    await userEvent.click(await page.findByRole("link", { name: "All 10" }));
    await userEvent.click(await page.findByRole("button", { name: "Next" }));
    const finished = await page.findByRole("table", { name: "Finished tasks" });
    await expect(await within(finished).findByText(/Run event payload viewer/)).toBeVisible();
  },
};

export const Quiet: Story = {
  args: { scenario: "quiet" },
  play: async () => {
    const page = within(document.body);
    await expect(await page.findByText("Nothing finished in this range.")).toBeVisible();
    await expect(await page.findByText(/Nothing running/)).toBeVisible();
  },
};

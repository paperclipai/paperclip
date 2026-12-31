import { useLayoutEffect, useMemo, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import type { AttentionItem } from "@paperclipai/shared";
import { Routes, Route } from "@/lib/router";
import { Layout } from "@/components/Layout";
import { CoordinatorNeedsYou } from "@/components/coordinator/CoordinatorNeedsYou";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { queryKeys } from "@/lib/queryKeys";
import { coordinatorAttentionQueryKey } from "@/lib/coordinator-attention";
import { installFixtureApi } from "../../support/capability-gaps/api";
import {
  AGENTS,
  ARCHIVED_ITEMS,
  RICH_ITEMS,
  STORYBOOK_USER_ID,
  WAITING_ITEMS,
  buildFeed,
  buildFixtureRoutes,
  companyId,
} from "../../fixtures/threeColumnDecisionInbox";

function PrimeInboxFixtures({
  items,
  children,
}: {
  items: AttentionItem[];
  children: ReactNode;
}) {
  const qc = useQueryClient();
  useLayoutEffect(() => {
    const handle = installFixtureApi(buildFixtureRoutes(items));
    return () => handle.cleanup();
  }, [items]);
  useMemo(() => {
    const data = buildFeed(items);
    const waitingData = buildFeed(WAITING_ITEMS);
    const archivedData = buildFeed(ARCHIVED_ITEMS);
    qc.setQueryData(queryKeys.agents.list(companyId), AGENTS);
    qc.setQueryData(coordinatorAttentionQueryKey(companyId, STORYBOOK_USER_ID, "mine"), data);
    qc.setQueryData(coordinatorAttentionQueryKey(companyId, STORYBOOK_USER_ID, "all"), data);
    qc.setQueryData(coordinatorAttentionQueryKey(companyId, STORYBOOK_USER_ID, "waiting"), waitingData);
    qc.setQueryData(coordinatorAttentionQueryKey(companyId, STORYBOOK_USER_ID, "archived"), archivedData);
    qc.setQueryData([...queryKeys.attention(companyId), STORYBOOK_USER_ID, "run-history"], {
      pages: [[]],
      pageParams: [undefined],
    });
    qc.setQueryData(queryKeys.attention(companyId), data);
    qc.setQueryData(queryKeys.instance.experimentalSettings, {
      enableThreeColumnDecisionInbox: true,
      canUseThreeColumnDecisionInbox: true,
      enableDottasRightTask: true,
    });
  }, [qc, items]);
  return <>{children}</>;
}

function makeBeforeEach(items: AttentionItem[]) {
  return () => installFixtureApi(buildFixtureRoutes(items)).cleanup;
}

function ThreeColumnInboxShell({ items }: { items: AttentionItem[] }) {
  return (
    <PrimeInboxFixtures items={items}>
      <PluginLauncherProvider>
        <Routes>
          <Route path="/:companyPrefix" element={<Layout />}>
            <Route path="decisions" element={<CoordinatorNeedsYou threeColumn />} />
          </Route>
        </Routes>
      </PluginLauncherProvider>
    </PrimeInboxFixtures>
  );
}

const meta: Meta<typeof ThreeColumnInboxShell> = {
  id: "pages-three-column-decision-inbox",
  title: "Tasks and conversations/Inbox, decisions, and search/Pages/Three-column decision inbox",
  component: ThreeColumnInboxShell,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/decisions"],
    paperclip: {
      capabilities: ["inbox-search/decisions"],
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Full-shell 3-column decision inbox (Gmail-style vertical split): folder dropdown, single-row toolbar with paginator, draggable list column width, foldable Gmail-style grouping, and realistic staging decision types.",
    },
  },
};
export default meta;

type Story = StoryObj<typeof ThreeColumnInboxShell>;

/** Full desktop 3-column inbox with realistic staging decision types (PR merge confirm, multi-choice question, prototype confirm, freeform question, stalled review, tool access, failed run, blocked task, budget alert). */
export const Default: Story = {
  args: { items: RICH_ITEMS },
  beforeEach: makeBeforeEach(RICH_ITEMS),
};

/** Short list (2 items) verifying both left and right columns still stretch all the way to the bottom. */
export const FewItems: Story = {
  args: { items: RICH_ITEMS.slice(0, 2) },
  beforeEach: makeBeforeEach(RICH_ITEMS.slice(0, 2)),
};

/** Grouped by agent with Gmail-style collapsible group headers. */
export const GroupedByAgent: Story = {
  args: { items: RICH_ITEMS },
  beforeEach: () => {
    window.localStorage.setItem("paperclip:decision-inbox:group-by:v1", "agent");
    const cleanup = makeBeforeEach(RICH_ITEMS)();
    return () => {
      window.localStorage.removeItem("paperclip:decision-inbox:group-by:v1");
      cleanup();
    };
  },
};

/** Mobile viewport: list-to-detail navigation with back button. */
export const Mobile: Story = {
  args: { items: RICH_ITEMS },
  globals: { viewport: { value: "mobile", isRotated: false } },
  parameters: { waitForViewport: true },
  beforeEach: makeBeforeEach(RICH_ITEMS),
};

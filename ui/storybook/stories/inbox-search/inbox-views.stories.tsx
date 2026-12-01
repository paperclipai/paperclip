import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ComponentProps } from "react";
import { Inbox } from "@/pages/Inbox";
import {
  instanceExperimentalSettingsSchema,
  type AttentionItem,
  type ExternalInboxActionKind,
  type ExternalInboxSource,
} from "@paperclipai/shared";
import { storybookAuthSession, storybookIssues } from "../../fixtures/paperclipData";
import {
  prepareFixtureApi,
  type FixtureState,
} from "../../support/capability-gaps/api";
// ORG-1378 / ORG-1379: one outside item from each source, as the attention feed sends them.
function outsideItem(
  id: string,
  source: ExternalInboxSource,
  title: string,
  from: string,
  snippet: string,
  actions: ExternalInboxActionKind[],
  minutesAgo: number,
): AttentionItem {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return {
    id,
    companyId: "company-storybook",
    sourceKind: "external_item",
    subject: {
      kind: "external", id, companyId: "company-storybook", title, identifier: null, status: "open", href: null,
      metadata: { source, account: "scott@example.com", externalId: id },
    },
    whyNow: "Item waiting on you.",
    decisionVerbs: [],
    inlineResolvable: true,
    entryRule: "", exitRule: "",
    dedupKey: `external:${id}`, dismissalKey: `attention:external:${id}`, dismissal: null,
    severity: source === "gmail" ? "low" : "medium",
    rank: 0, activityAt: at, createdAt: at, updatedAt: at,
    relatedIssue: null,
    audience: { kind: "user", userId: storybookAuthSession.user.id, reason: "addressee" },
    stale: null, required: false, changeFingerprint: id, closeModes: ["archive", "snooze"],
    obligationKey: null, obligationLeadId: null, project: null, workspace: null, expiresAt: null, ruleKey: null,
    originAgentName: null, queues: [], shelf: false, retentionDays: 30, keep: false, archivedAt: null,
    retentionVersion: 1, decideBy: null, decideByAttribution: null, snoozedUntil: null, trainingExampleId: null,
    detail: {
      kind: "external", source, account: "scott@example.com", from, snippet,
      url: `https://example.com/${source}/${id}`, actions, images: [],
    },
  };
}

const OUTSIDE_ITEMS: AttentionItem[] = [
  outsideItem("ext-gmail", "gmail", "Wire instructions for 14 Elm St", "Ana Ruiz <ana@harborescrow.example>",
    "Can you confirm the receiving account before Friday? The buyer's lender needs it.", ["reply", "archive", "mark_read"], 12),
  outsideItem("ext-calendar", "calendar", "Closing walkthrough, 14 Elm St", "Ben Ode",
    "Tue Dec 8, 2:00 to 2:30pm. Suite 400, conference room B.", ["accept", "tentative", "decline"], 45),
  outsideItem("ext-linear", "linear", "ORG-1378 Inbox shows outside items", "Cara Lin",
    "Assigned to you. The redesigned Inbox needs Gmail, Calendar and Linear rows.", ["comment"], 180),
];

function InboxHost(props: NonNullable<ComponentProps<typeof Inbox>>) {
  return <Inbox {...props} />;
}
const meta = {
  id: "feature-inbox-views",
  title:
    "Tasks and conversations/Inbox, decisions, and search/Personal task views",
  component: InboxHost,
  args: { tab: "mine" },
  parameters: { layout: "padded",
    paperclip: {
      "capabilities": [
        "inbox-search/views"
      ],
      "status": "current",
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Shipped Inbox host with Mine/Recent/Unread/Blocked under combined-inbox flags and list states. Approvals/join requests/run lists are isolated alongside tasks. Failed/denied list queries currently fall back to Inbox zero; personal participation/read metadata and server counts remain production verification. Mine/recent fixture tasks are human-created; the upstream agent-created-task filter changes are separate visibility scenarios."
    },
  },
  beforeEach: ({ parameters }) => {
    const api = prepareFixtureApi(
      [
        {
          path: "/api/companies/company-storybook/issues",
          read: () =>
            parameters.fixtureState === "empty" ? [] : storybookIssues,
        },
        {
          // Mine reads one aggregate snapshot, not the issue list.
          path: "/api/companies/company-storybook/inbox/mine",
          read: () => ({
            userId: storybookAuthSession.user.id,
            issues: parameters.fixtureState === "empty" ? [] : storybookIssues,
            contextIssues: [],
            failureRuns: [],
            failureIssueIds: [],
          }),
        },
        {
          path: /^\/api\/companies\/company-storybook\/(approvals|join-requests|heartbeat-runs)$/,
          read: () => [],
        },
        {
          // Outside items reach the Inbox through the attention feed.
          path: "/api/companies/company-storybook/attention",
          read: () => {
            const items = parameters.outsideItems ? OUTSIDE_ITEMS : [];
            return {
              companyId: "company-storybook", generatedAt: new Date().toISOString(), totalCount: items.length,
              deskBadgeCount: items.length, viewCounts: { mine: items.length, unassigned: 0, company: 0 },
              nextCursor: null, countsBySourceKind: {}, items,
            };
          },
        },
      ],
      parameters.fixtureState as FixtureState,
    );
    const flags = prepareFixtureApi([
      {
        path: "/api/instance/settings/experimental",
        read: () => ({
          ...instanceExperimentalSettingsSchema.parse({}),
          enableStreamlinedUi: true,
          enableCombinedInboxTasks: true,
        }),
      },
    ]);
    return () => {
      flags.cleanup();
      api.cleanup();
    };
  },
} satisfies Meta<typeof InboxHost>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Mine: Story = { args: { tab: "mine" } };
export const Recent: Story = { args: { tab: "recent" } };
export const Unread: Story = { args: { tab: "unread" } };
export const Blocked: Story = { args: { tab: "blocked" } };
export const MineWithOutsideItems: Story = {
  name: "Mine with Gmail, Calendar and Linear items",
  args: { tab: "mine" },
  parameters: { outsideItems: true },
};
export const Empty: Story = {
  args: { tab: "mine" },
  parameters: { fixtureState: "empty" },
};
export const Loading: Story = { parameters: { fixtureState: "loading" } };
export const Failed: Story = { parameters: { fixtureState: "failure" } };
export const PermissionDenied: Story = {
  parameters: { fixtureState: "permission" },
};

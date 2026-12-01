import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import type { ExternalInboxSourceStatus } from "@paperclipai/shared";
import { ConnectedSourcesPanel } from "@/components/ConnectedSources";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const mixed: ExternalInboxSourceStatus[] = [
  { source: "gmail", account: "seb@example.com", enabled: true, lastSyncedAt: minutesAgo(4), lastError: null, openCount: 12 },
  {
    source: "linear",
    account: "seb@example.com",
    enabled: true,
    lastSyncedAt: null,
    lastError: "No Linear API key for seb@example.com. Add one to the Keychain as paperclip-linear.",
    openCount: 0,
  },
];

const meta = {
  id: "feature-inbox-connected-sources",
  title: "Tasks and conversations/Inbox, decisions, and search/Connected sources",
  component: ConnectedSourcesPanel,
  parameters: {
    layout: "padded",
    paperclip: {
      "capabilities": [
        "inbox-search/views"
      ],
      "status": "current",
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Settings > Notifications panel that turns Gmail, Google Calendar and Linear on or off for the one inbox. Fixture rows only; toggles and Sync now call spies."
    },
  },
  args: { sources: mixed, onSetSource: fn(), onSync: fn() },
  decorators: [
    (Story) => (
      <div className="max-w-3xl bg-background p-4 text-foreground">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ConnectedSourcesPanel>;
export default meta;
type Story = StoryObj<typeof meta>;

export const MixedStatus: Story = {};
export const NothingConnected: Story = { args: { sources: [] } };
export const GogSignedOut: Story = {
  args: {
    sources: [{
      source: "calendar",
      account: "seb@example.com",
      enabled: true,
      lastSyncedAt: minutesAgo(90),
      lastError: "gog calendar events failed: no refresh token for seb@example.com; run gog auth add",
      openCount: 2,
    }],
  },
};
export const NotOwner: Story = { args: { notice: "Only this computer's owner can connect or turn off accounts." } };

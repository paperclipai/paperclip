import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import type { CreditScoreSummary, FinanceAccount, FinanceConnectionStatus } from "@paperclipai/shared";
import { FinancePanel } from "@/components/ConnectedFinanceSources";

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const daysAgo = (d: number) => hoursAgo(d * 24);

const notConnected: FinanceConnectionStatus[] = [
  { provider: "simplefin", connected: false, lastSyncedAt: null, lastAttemptAt: null, lastError: null, institutionErrors: [], accountCount: 0 },
  { provider: "mercury", connected: false, lastSyncedAt: null, lastAttemptAt: null, lastError: null, institutionErrors: [], accountCount: 0 },
];

const connected: FinanceConnectionStatus[] = [
  {
    provider: "simplefin", connected: true, lastSyncedAt: hoursAgo(2), lastAttemptAt: hoursAgo(2), lastError: null, accountCount: 5,
    institutionErrors: [{ institution: "Chase", message: "Chase needs re-linking at SimpleFIN Bridge." }],
  },
  { provider: "mercury", connected: true, lastSyncedAt: hoursAgo(2), lastAttemptAt: hoursAgo(2), lastError: null, institutionErrors: [], accountCount: 2 },
];

const account = (a: Partial<FinanceAccount> & Pick<FinanceAccount, "id" | "provider" | "name">): FinanceAccount => ({
  institution: null, type: null, mask: null, currency: "USD", balance: null, availableBalance: null,
  balanceDate: hoursAgo(3), syncedAt: hoursAgo(2), ...a,
});

/** Invented fixture balances. */
const accounts: FinanceAccount[] = [
  account({ id: "1", provider: "simplefin", name: "Advantage Checking", institution: "Bank of America", mask: "4417", balance: "3210.55", availableBalance: "3110.55" }),
  account({ id: "2", provider: "simplefin", name: "Brokerage", institution: "Fidelity", mask: "9876", balance: "48250.00" }),
  account({ id: "3", provider: "simplefin", name: "CMA", institution: "Merrill", mask: "2231", balance: "12004.18" }),
  account({ id: "4", provider: "simplefin", name: "Individual", institution: "Schwab", mask: "0612", balance: "7300.00" }),
  account({ id: "5", provider: "simplefin", name: "Freedom Unlimited", institution: "Chase", mask: "5521", balance: "-842.19" }),
  account({ id: "6", provider: "mercury", name: "Veto Operating", institution: "Mercury", type: "checking", mask: "4321", balance: "50123.45", availableBalance: "50000.00" }),
  account({ id: "7", provider: "mercury", name: "Veto Treasury", institution: "Mercury", type: "savings", mask: "8890", balance: "120000.00" }),
];

const noCredit: CreditScoreSummary = { latest: [], entries: [], gmailAccounts: 1, lastSyncedAt: null, lastError: null };

const credit: CreditScoreSummary = {
  latest: [
    { id: "c1", source: "creditwise", bureau: "TransUnion", score: 742, change: 12, reportedAt: daysAgo(2) },
    { id: "c3", source: "creditwise", bureau: "Experian", score: 728, change: -4, reportedAt: daysAgo(9) },
  ],
  entries: [
    { id: "c0", source: "creditwise", bureau: "Experian", score: null, change: null, reportedAt: daysAgo(1) },
    { id: "c1", source: "creditwise", bureau: "TransUnion", score: 742, change: 12, reportedAt: daysAgo(2) },
    { id: "c3", source: "creditwise", bureau: "Experian", score: 728, change: -4, reportedAt: daysAgo(9) },
  ],
  gmailAccounts: 1,
  lastSyncedAt: hoursAgo(2),
  lastError: null,
};

const meta = {
  id: "feature-inbox-finance-sources",
  title: "Tasks and conversations/Inbox, decisions, and search/Finance sources",
  component: FinancePanel,
  parameters: {
    layout: "padded",
    paperclip: {
      "capabilities": [
        "inbox-search/views"
      ],
      "status": "current",
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Connected sources → Finance: read-only SimpleFIN (personal) and Mercury (Veto business) cards with paste fields, status, accounts (balances hidden until Show balances) and Sync now, plus the credit score card (CreditWise, Credit Karma or Experian alerts). Invented fixture data; buttons call spies."
    },
  },
  args: {
    connections: notConnected,
    accounts: [],
    credit: noCredit,
    onConnect: fn(),
    onSync: fn(),
    onDisconnect: fn(),
  },
  decorators: [
    (Story) => (
      <div className="max-w-3xl bg-background p-4 text-foreground">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof FinancePanel>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Setup: Story = {};
export const Connected: Story = { args: { connections: connected, accounts, credit: noCredit } };
export const CreditScore: Story = { args: { connections: connected, accounts, credit } };
export const SyncFailed: Story = {
  args: {
    connections: [
      { ...connected[0]!, lastError: "SimpleFIN no longer accepts this connection. Make a new Setup Token at SimpleFIN Bridge and paste it again", institutionErrors: [] },
      connected[1]!,
    ],
    accounts,
    credit,
  },
};

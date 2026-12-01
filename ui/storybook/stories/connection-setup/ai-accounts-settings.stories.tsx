import { useMemo } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AiConnectionList } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { currentWeekRange } from "@/lib/settings-usage";
import { AI_PROVIDER_PAGE_DETAILS, AiAccountsPanel, AiProviderPanel } from "@/pages/AiAccountsSettings";
import { defaultModelsView } from "../../support/default-models/fixtures";

/** ORG-1422 — Settings → AI accounts: one picker, then the connected accounts. */
const COMPANY = "company-storybook";
const USER = "user-sebastian";

const ACCOUNTS: AiConnectionList = {
  currentUserId: USER,
  canManageConnections: true,
  connections: [
    { id: "11111111-1111-4111-8111-111111111101", grantId: "11111111-1111-4111-8111-111111111201", companyId: COMPANY,
      provider: "anthropic", method: "subscription", name: "Company Claude", ownership: "shared", isDefault: true, canSetDefault: true, status: "connected" },
    { id: "11111111-1111-4111-8111-111111111102", grantId: "11111111-1111-4111-8111-111111111202", companyId: COMPANY,
      provider: "openai", method: "subscription", name: "Company ChatGPT", ownership: "shared", isDefault: true, canSetDefault: true, status: "expired" },
    { id: "11111111-1111-4111-8111-111111111103", grantId: "11111111-1111-4111-8111-111111111203", companyId: COMPANY,
      provider: "openrouter", method: "api_key", name: "Company OpenRouter", routing: { kind: "openrouter", protocol: "chat", auth: "bearer", models: [] },
      ownership: "shared", isDefault: false, canSetDefault: true, status: "connected" },
    { id: "11111111-1111-4111-8111-111111111104", grantId: "11111111-1111-4111-8111-111111111204", companyId: COMPANY,
      provider: "openai", method: "api_key", name: "My OpenAI API", ownership: "personal", ownerUserId: USER, ownerName: "Sebastian",
      isDefault: false, canSetDefault: true, status: "connected" },
  ],
};

function Host({ accounts, provider }: { accounts: AiConnectionList; provider?: string }) {
  const client = useMemo(() => {
    const c = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false, refetchOnMount: false } } });
    c.setQueryData(["ai-connections", COMPANY], accounts);
    c.setQueryData(["default-models", COMPANY], defaultModelsView);
    const { from, to } = currentWeekRange();
    c.setQueryData(queryKeys.usageByProvider(COMPANY, from, to), []);
    return c;
  }, [accounts]);
  return <QueryClientProvider client={client}><div className="p-8">{provider ? <AiProviderPanel companyId={COMPANY} page={AI_PROVIDER_PAGE_DETAILS.find((page) => page.slug === provider)!} /> : <AiAccountsPanel companyId={COMPANY} />}</div></QueryClientProvider>;
}

const meta: Meta = {
  id: "settings-ai-accounts-org-1422",
  title: "Apps, channels, and extensions/Connection setup/Settings/AI accounts (ORG-1422)",
  parameters: { layout: "fullscreen",
    paperclip: {
      "capabilities": [
        "connection-setup/identity-and-access"
      ],
      "implementation": "production",
      "boundary": "fixtures"
    },
  },
};
export default meta;
type Story = StoryObj;

export const WithAccounts: Story = { name: "Picker and connected accounts", render: () => <Host accounts={ACCOUNTS} /> };
export const Empty: Story = { name: "First run", render: () => <Host accounts={{ ...ACCOUNTS, connections: [] }} /> };
export const ClaudePage: Story = { name: "Agents → Claude", render: () => <Host accounts={ACCOUNTS} provider="claude" /> };
export const OpenAiPage: Story = { name: "Agents → OpenAI", render: () => <Host accounts={ACCOUNTS} provider="openai" /> };
export const OtherProvidersEmpty: Story = { name: "Agents → Other providers (empty)", render: () => <Host accounts={ACCOUNTS} provider="other" /> };

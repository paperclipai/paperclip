import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { SecretProposalView } from "@paperclipai/shared";
import { expect, userEvent, within } from "storybook/test";
import { Filter, Search } from "lucide-react";
import { SuggestedSecretsApprovalCard } from "@/components/task-chat/SuggestedSecretsApprovalCard";
import { ToastViewport } from "@/components/ToastViewport";
import { Button } from "@/components/ui/button";

const antigravityAgent = {
  id: "agent-antigravity",
  name: "Antigravity",
  icon: "sparkles",
};

const codexAgent = {
  id: "agent-codex",
  name: "Codex Coder",
  icon: "code",
};

const responsibleUserDotta = {
  id: "user-dotta",
  name: "Dotta",
  image: null,
};

const responsibleUserAlex = {
  id: "user-alex",
  name: "Alex Rivera",
  image: null,
};

const openRouterSecretProposal: SecretProposalView = {
  id: "proposal-openrouter-api-key",
  companyId: "company-storybook",
  kind: "secret",
  status: "pending",
  justification:
    "Requested by Dotta B after logging into the OpenRouter Paperclip workspace in the shared browser to issue a $1,000/month API key and save it as a company secret.",
  proposedName: "OPENROUTER_API_KEY",
  proposedKey: "openrouter_api_key",
  proposedDescription:
    "OpenRouter API key (Paperclip PAP company secret) from the Paperclip workspace with a $1,000/month credit limit (expires Jan 1, 2028).",
  valueFingerprintSha256: "3b4fa054731a9c0e8f21b4d5c6e7f8a9b0c1d2e3",
  valueLength: 73,
  secretId: null,
  secretName: null,
  secretProposalId: null,
  secretProposalName: null,
  targetType: null,
  target: null,
  configPath: null,
  proposedBy: antigravityAgent,
  responsibleUser: responsibleUserDotta,
  originIssue: {
    id: "issue-chat-antigravity",
    key: "PAP-16279",
    title: "Chat with Antigravity",
  },
  originRunId: "run-antigravity-1",
  expiresAt: "2099-12-31T23:59:59.000Z",
  createdAt: "2026-12-31T16:30:00.000Z",
  resolvedByUserId: null,
  resolvedAt: null,
  resolutionReason: null,
  createdSecretId: null,
  appliedBindingConfigPath: null,
  viewerCanApprove: true,
  approveBlockReason: null,
};

const xaiSecretProposal: SecretProposalView = {
  id: "proposal-xai-api-key",
  companyId: "company-storybook",
  kind: "secret",
  status: "pending",
  justification:
    "Needed to run live X/Grok research queries requested in this chat without asking you to paste the key again.",
  proposedName: "XAI_API_KEY",
  proposedKey: "XAI_API_KEY",
  proposedDescription: "xAI API key for Grok search and research workflows.",
  valueFingerprintSha256: "8f3c91a4b2d07e19c4a6b5f8e1d2c3a4b5c6d7e8",
  valueLength: 52,
  secretId: null,
  secretName: null,
  secretProposalId: null,
  secretProposalName: null,
  targetType: null,
  target: null,
  configPath: null,
  proposedBy: antigravityAgent,
  responsibleUser: responsibleUserDotta,
  originIssue: {
    id: "issue-chat-antigravity",
    key: "PAP-16279",
    title: "Chat with Antigravity",
  },
  originRunId: "run-antigravity-1",
  expiresAt: "2099-12-31T23:59:59.000Z",
  createdAt: "2026-12-31T16:30:00.000Z",
  resolvedByUserId: null,
  resolvedAt: null,
  resolutionReason: null,
  createdSecretId: null,
  appliedBindingConfigPath: null,
  viewerCanApprove: true,
  approveBlockReason: null,
};

const scrapeCreatorsSecretProposal: SecretProposalView = {
  ...xaiSecretProposal,
  id: "proposal-scrapecreators-api-key",
  proposedName: "SCRAPECREATORS_API_KEY",
  proposedKey: "SCRAPECREATORS_API_KEY",
  proposedDescription: "ScrapeCreators API key for social profile enrichment.",
  justification:
    "Used alongside XAI_API_KEY to fetch creator metrics referenced in this conversation.",
  valueFingerprintSha256: "3d7e5a92f1c40b8a2e6d9f1a3b5c7d8e9f0a1b2c",
  valueLength: 38,
};

const bindingSecretProposal: SecretProposalView = {
  ...xaiSecretProposal,
  id: "proposal-binding-xai",
  kind: "binding",
  proposedName: null,
  proposedKey: null,
  proposedDescription: null,
  valueFingerprintSha256: null,
  valueLength: null,
  secretProposalId: xaiSecretProposal.id,
  secretProposalName: "XAI_API_KEY",
  targetType: "agent",
  target: antigravityAgent,
  configPath: "env.XAI_API_KEY",
  justification:
    "Expose XAI_API_KEY as an environment variable in Antigravity runs.",
};

function InteractiveCardDemo({
  initialProposals,
  showCompanySecretsLink = true,
  showProvenance = false,
}: {
  initialProposals: SecretProposalView[];
  showCompanySecretsLink?: boolean;
  showProvenance?: boolean;
}) {
  const [proposals, setProposals] = useState<SecretProposalView[]>(initialProposals);
  const [approvingIds, setApprovingIds] = useState<string[]>([]);
  const [rejectingIds, setRejectingIds] = useState<string[]>([]);

  const handleApprove = async (proposal: SecretProposalView) => {
    setApprovingIds((prev) => [...prev, proposal.id]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    setProposals((prev) =>
      prev.map((item) =>
        item.id === proposal.id
          ? {
              ...item,
              status: "approved",
              resolvedAt: "2026-12-31T16:32:00.000Z",
              createdSecretId: item.kind === "secret" ? "secret-created-1" : null,
              appliedBindingConfigPath: item.kind === "binding" ? item.configPath : null,
            }
          : item,
      ),
    );
    setApprovingIds((prev) => prev.filter((id) => id !== proposal.id));
  };

  const handleReject = async (proposal: SecretProposalView, reason: string) => {
    setRejectingIds((prev) => [...prev, proposal.id]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    setProposals((prev) =>
      prev.map((item) =>
        item.id === proposal.id
          ? {
              ...item,
              status: "rejected",
              resolutionReason: reason,
              resolvedAt: "2026-12-31T16:32:00.000Z",
            }
          : item,
      ),
    );
    setRejectingIds((prev) => prev.filter((id) => id !== proposal.id));
  };

  const handleApproveAll = async (items: SecretProposalView[]) => {
    for (const item of items) {
      await handleApprove(item);
    }
  };

  return (
    <div className="mx-auto max-w-2xl">
      <SuggestedSecretsApprovalCard
        proposals={proposals}
        companyPrefix="PAP"
        approvingIds={approvingIds}
        rejectingIds={rejectingIds}
        onApprove={handleApprove}
        onReject={handleReject}
        onApproveAll={handleApproveAll}
        showCompanySecretsLink={showCompanySecretsLink}
        showProvenance={showProvenance}
      />
      <ToastViewport />
    </div>
  );
}

const meta = {
  id: "feature-suggested-secrets-inline-card",
  title: "Apps, channels, and extensions/Secrets and proposals/Inline suggested secrets card",
  component: SuggestedSecretsApprovalCard,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["secrets/proposals"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Inline task/chat approval card for agent-suggested company secrets and bindings across single, multiple, loading, approved, rejected, permission-denied, and error states.",
    },
  },
} satisfies Meta<typeof SuggestedSecretsApprovalCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PendingSingleSecret: Story = {
  args: {
    proposals: [openRouterSecretProposal],
    companyPrefix: "PAP",
  },
  render: () => <InteractiveCardDemo initialProposals={[openRouterSecretProposal]} />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText("OPENROUTER_API_KEY")).toBeInTheDocument();
    await expect(
      c.getByRole("button", { name: /^Approve$/i }),
    ).toBeInTheDocument();
    await expect(
      c.getByRole("button", { name: /^Reject$/i }),
    ).toBeInTheDocument();
  },
};

export const PendingMultipleSecrets: Story = {
  args: {
    proposals: [xaiSecretProposal, scrapeCreatorsSecretProposal, bindingSecretProposal],
    companyPrefix: "PAP",
  },
  render: () => (
    <InteractiveCardDemo
      initialProposals={[
        xaiSecretProposal,
        scrapeCreatorsSecretProposal,
        bindingSecretProposal,
      ]}
    />
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(
      c.getByText("3 suggested secrets"),
    ).toBeInTheDocument();
    await expect(
      c.getByRole("button", { name: /Approve all \(3\)/i }),
    ).toBeInTheDocument();
    await userEvent.click(
      within(c.getByTestId("suggested-secret-item-proposal-xai-api-key")).getByRole(
        "button",
        { name: /^Approve$/i },
      ),
    );
    await expect(
      await c.findByText(/Saved to/i),
    ).toBeInTheDocument();
  },
};

export const ApprovingSubmitting: Story = {
  args: {
    proposals: [xaiSecretProposal, scrapeCreatorsSecretProposal],
    companyPrefix: "PAP",
    approvingIds: [xaiSecretProposal.id],
    onApprove: () => undefined,
    onReject: () => undefined,
  },
  render: (args) => (
    <div className="mx-auto max-w-2xl">
      <SuggestedSecretsApprovalCard {...args} />
    </div>
  ),
};

export const Approved: Story = {
  args: {
    proposals: [
      {
        ...xaiSecretProposal,
        status: "approved",
        resolvedAt: "2026-12-31T16:32:00.000Z",
        createdSecretId: "secret-xai-1",
      },
      {
        ...scrapeCreatorsSecretProposal,
        status: "approved",
        resolvedAt: "2026-12-31T16:32:05.000Z",
        createdSecretId: "secret-scrape-1",
      },
    ],
    companyPrefix: "PAP",
  },
  render: (args) => (
    <div className="mx-auto max-w-2xl">
      <SuggestedSecretsApprovalCard {...args} />
    </div>
  ),
};

export const Rejected: Story = {
  args: {
    proposals: [
      {
        ...xaiSecretProposal,
        status: "rejected",
        resolvedAt: "2026-12-31T16:33:00.000Z",
        resolutionReason: "Use the shared team xAI connection instead of a standalone key.",
      },
    ],
    companyPrefix: "PAP",
  },
  render: (args) => (
    <div className="mx-auto max-w-2xl">
      <SuggestedSecretsApprovalCard {...args} />
    </div>
  ),
};

export const PermissionDenied: Story = {
  args: {
    proposals: [
      {
        ...xaiSecretProposal,
        viewerCanApprove: false,
        approveBlockReason:
          "Only a company owner or admin can approve suggested company secrets.",
      },
    ],
    companyPrefix: "PAP",
    onApprove: () => undefined,
    onReject: () => undefined,
  },
  render: (args) => (
    <div className="mx-auto max-w-2xl">
      <SuggestedSecretsApprovalCard {...args} />
    </div>
  ),
};

export const ApprovalError: Story = {
  args: {
    proposals: [xaiSecretProposal],
    companyPrefix: "PAP",
    errorsById: {
      [xaiSecretProposal.id]:
        "A company secret named XAI_API_KEY already exists. Rename or rotate the existing secret in Company Secrets.",
    },
    onApprove: () => undefined,
    onReject: () => undefined,
  },
  render: (args) => (
    <div className="mx-auto max-w-2xl">
      <SuggestedSecretsApprovalCard {...args} />
    </div>
  ),
};

export const InContextTaskChatFeed: Story = {
  args: {
    proposals: [xaiSecretProposal, scrapeCreatorsSecretProposal],
    companyPrefix: "PAP",
  },
  render: () => (
    <div className="mx-auto max-w-3xl rounded-xl border border-border bg-background p-5 shadow-sm">
      <div className="mb-4 flex items-center justify-between border-b border-border/70 pb-3">
        <div>
          <div className="text-sm font-semibold text-foreground">
            Chat with Antigravity
          </div>
          <div className="text-xs text-muted-foreground">
            Standing agent conversation · inline secret approvals
          </div>
        </div>
      </div>

      <div className="space-y-4">
        <div className="ml-auto max-w-md rounded-2xl rounded-br-sm bg-(--liveness-blue) px-4 py-2.5 text-sm text-white">
          Set up the xAI and ScrapeCreators API keys so you can run the creator research workflow.
        </div>

        <div className="space-y-3">
          <div className="text-xs font-medium text-muted-foreground">
            Antigravity · just now
          </div>
          <p className="text-sm leading-relaxed text-foreground">
            I&apos;ve submitted both credentials as pending company secrets so they can be stored securely without exposing their values in chat. You can approve or reject them directly below.
          </p>
          <InteractiveCardDemo
            initialProposals={[xaiSecretProposal, scrapeCreatorsSecretProposal]}
          />
        </div>

        <div className="rounded-2xl border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
          Reply to Antigravity…
        </div>
      </div>
    </div>
  ),
};

const deployTokenProposal: SecretProposalView = {
  ...xaiSecretProposal,
  id: "proposal-vercel-token",
  proposedName: "VERCEL_DEPLOY_TOKEN",
  proposedKey: "VERCEL_DEPLOY_TOKEN",
  proposedDescription: "Deploy token for preview environments.",
  justification: "Required to publish staging preview deployments from CI runs.",
  proposedBy: codexAgent,
  responsibleUser: responsibleUserAlex,
  originIssue: {
    id: "issue-deploy-preview",
    key: "PAP-16301",
    title: "Automate preview deployments",
  },
  valueFingerprintSha256: "7a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
  valueLength: 48,
};

export const CompanySecretsPageSection: Story = {
  args: {
    proposals: [xaiSecretProposal, deployTokenProposal],
    companyPrefix: "PAP",
    showCompanySecretsLink: false,
  },
  render: () => (
    <div className="mx-auto max-w-4xl space-y-5 rounded-xl border border-border bg-background p-6">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold text-foreground">Secrets</h2>
        <p className="text-sm text-muted-foreground">
          API keys and tokens your agents use while they work.
        </p>
      </div>

      {/* Single-row tabs on the left, search + filter controls on the right */}
      <div
        role="toolbar"
        aria-label="Secrets controls"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2.5"
      >
        <div className="inline-flex items-center gap-1">
          <span className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-foreground">
            Secrets
          </span>
          <span className="rounded-md px-3 py-1.5 text-sm text-muted-foreground">
            My secrets
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-muted-foreground">
            Proposals
            <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full border border-warning/30 bg-warning-surface px-1 text-(length:--text-nano) font-medium text-warning">
              2
            </span>
          </span>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Search secrets">
            <Search className="size-4" />
          </Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Filter secrets">
            <Filter className="size-4" />
          </Button>
        </div>
      </div>

      <InteractiveCardDemo
        initialProposals={[xaiSecretProposal, deployTokenProposal]}
        showCompanySecretsLink={false}
        showProvenance
      />

      <div className="rounded-lg border border-border/70 bg-card/50 p-4 text-xs text-muted-foreground">
        Existing company secrets table appears directly below…
      </div>
    </div>
  ),
};

const xaiSecretWithSelfAccessProposal: SecretProposalView = {
  ...xaiSecretProposal,
  id: "proposal-xai-api-key-self-access",
  selfEnvVarName: "XAI_API_KEY",
};

export const SingleSecretWithSelfAccess: Story = {
  args: {
    proposals: [xaiSecretWithSelfAccessProposal],
    companyPrefix: "PAP",
  },
  render: () => (
    <div className="mx-auto max-w-2xl">
      <InteractiveCardDemo initialProposals={[xaiSecretWithSelfAccessProposal]} />
    </div>
  ),
};

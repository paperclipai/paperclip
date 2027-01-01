import type { Meta, StoryObj } from "@storybook/react-vite";
import type { Approval } from "@paperclipai/shared";
import { ToolActionApprovalCard } from "@/components/ToolActionApprovalCard";
import {
  groupInboxItemsWithToolActionBatches,
  ToolActionApprovalBatchCard,
  ToolActionApprovalInboxRow,
} from "@/components/ToolActionApprovalInbox";

const now = new Date("2027-01-01T19:00:00.000Z");

function makeApproval(
  id: string,
  payload: Record<string, unknown>,
  status: Approval["status"] = "pending",
): Approval {
  return {
    id,
    companyId: "company-1",
    type: "request_board_approval",
    requestedByAgentId: "agent-1",
    requestedByUserId: null,
    status,
    payload,
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

const reversiblePlainApproval = makeApproval("2488e767-1969-4f03-864d-358d5605c419", {
  source: "tool_gateway",
  appDisplayName: "Plain",
  appKey: "plain",
  actionDisplayName: "Mark thread as done",
  targetLabel: "Cannot connect Slack OAuth workspace",
  targetSecondary: "maya@acme.io · th_01J9…4K",
  targetUrl: "https://app.plain.com/workspace/t/th_01J9ABCDEF123456784K",
  riskTier: "reversible",
  impactSummary: "Mark thread as done · Reversible change",
  rationale: "Resolved customer's OAuth redirect mismatch; user confirmed Slack bot is live.",
  parameters: [
    { label: "Thread", value: "Cannot connect Slack OAuth workspace", rawKey: "subject" },
    { label: "Customer", value: "maya@acme.io", rawKey: "customerEmail" },
    { label: "Status", value: "Done", rawKey: "status" },
  ],
  issueIdentifier: "PAP-16211",
  issueTitle: "Triage Plain support queue",
  tool: "mcp.app-gallery-plain-abfd81a1-8f7b-4717-868c-9da4c3db458c-183a6088:markthreadasdone",
  invocationId: "inv-plain-1",
  argumentsHash: "sha256:9f82b1c4d0e7",
});

const externalBufferApproval = makeApproval("4a91d2b0-551c-42e0-9c7b-8c1a9f2d3e01", {
  source: "tool_gateway",
  appDisplayName: "Buffer",
  appKey: "buffer",
  actionDisplayName: "Publish post",
  targetLabel: "@paperclipai (X / Twitter)",
  targetSecondary: "Immediate publish",
  riskTier: "external_public",
  impactSummary: "Publish post · Sends or publishes externally",
  rationale: "Release announcement approved in editorial calendar for v2027.1 launch.",
  contentPreview: {
    label: "Outbound Post",
    value:
      "Tool-action approvals in Paperclip now show exact previews, structured parameters, and batch triage — no more guessing what an agent is about to execute.",
  },
  parameters: [
    { label: "Channel", value: "@paperclipai (X / Twitter)", rawKey: "channel" },
    { label: "Schedule", value: "Publish immediately", rawKey: "schedule" },
    { label: "Audience", value: "Public", rawKey: "visibility" },
  ],
  issueIdentifier: "PAP-16591",
  issueTitle: "Publish launch update",
  tool: "mcp.app-gallery-buffer-1234:publish_post",
  invocationId: "inv-buffer-1",
  argumentsHash: "sha256:41f0c8e2a9b3",
});

const destructiveCloudflareApproval = makeApproval("9e21b4f1-7c2d-4a91-8b4e-1a2b3c4d5e6f", {
  source: "tool_gateway",
  appDisplayName: "Cloudflare",
  appKey: "cloudflare",
  actionDisplayName: "Update DNS record",
  targetLabel: "api.paperclip.app (A record)",
  targetSecondary: "paperclip.app zone",
  riskTier: "destructive",
  impactSummary: "Update DNS record · Permanent or hard-to-reverse change",
  rationale: "Cut over primary API ingress IP to new us-east cluster.",
  diffFields: [
    { label: "IPv4 Content", rawKey: "content", before: "198.51.100.14", after: "203.0.113.42" },
    { label: "Proxied", rawKey: "proxied", before: "false", after: "true" },
    { label: "TTL", rawKey: "ttl", before: "3600", after: "1 (Auto)" },
  ],
  parameters: [
    { label: "Zone", value: "paperclip.app", rawKey: "zone" },
    { label: "Record", value: "api.paperclip.app", rawKey: "domain" },
    { label: "Type", value: "A", rawKey: "type" },
    { label: "Proxied", value: "true", rawKey: "proxied" },
  ],
  issueIdentifier: "PAP-16402",
  issueTitle: "Migrate API ingress to us-east",
  tool: "mcp.app-gallery-cloudflare-9999:update_dns_record",
  invocationId: "inv-cf-1",
  argumentsHash: "sha256:7d3e1c9a0f5b",
});

function ToolActionApprovalsGallery() {
  return (
    <div className="max-w-3xl space-y-5">
      <ToolActionApprovalCard
        approval={reversiblePlainApproval}
        requesterAgent={{ id: "agent-1", name: "Plain Support" }}
        onApprove={() => {}}
        onReject={() => {}}
        onRequestRevision={() => {}}
      />
      <ToolActionApprovalCard
        approval={externalBufferApproval}
        requesterAgent={{ id: "agent-2", name: "Social Agent" }}
        onApprove={() => {}}
        onReject={() => {}}
      />
      <ToolActionApprovalCard
        approval={destructiveCloudflareApproval}
        requesterAgent={{ id: "agent-3", name: "Infra Bot" }}
        onApprove={() => {}}
        onReject={() => {}}
      />
    </div>
  );
}

const meta = {
  id: "questions-and-approvals-tool-action-approvals",
  title: "Tasks and conversations/Questions and approvals/Tool-action approvals",
  component: ToolActionApprovalsGallery,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["questions-and-approvals/tool-review"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Redesigned tool-action approval cards: Direction A (Compact Scannable Card across 3 risk tiers), Direction B (Split Summary + Payload/Diff Inspector), and Direction C (Batch-Grouped Inbox & risk-gated rows).",
    },
  },
} satisfies Meta<typeof ToolActionApprovalsGallery>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CompactRiskTiers: Story = {};

export const SplitOutboundPreview: Story = {
  render: () => (
    <div className="max-w-5xl">
      <ToolActionApprovalCard
        approval={externalBufferApproval}
        requesterAgent={{ id: "agent-2", name: "Social Agent" }}
        onApprove={() => {}}
        onReject={() => {}}
        onRequestRevision={() => {}}
        allowSplitInspector
      />
    </div>
  ),
};

export const SplitConfigDiff: Story = {
  render: () => (
    <div className="max-w-5xl">
      <ToolActionApprovalCard
        approval={destructiveCloudflareApproval}
        requesterAgent={{ id: "agent-3", name: "Infra Bot" }}
        onApprove={() => {}}
        onReject={() => {}}
        onRequestRevision={() => {}}
        allowSplitInspector
      />
    </div>
  ),
};

export const InboxBatchAndSingleRows: Story = {
  render: () => {
    const plainBatchApprovals = [
      makeApproval("b-1", {
        ...reversiblePlainApproval.payload,
        targetLabel: "Cannot connect Slack OAuth workspace",
        targetSecondary: "maya@acme.io",
        rationale: "Resolved redirect mismatch; user confirmed bot is live.",
      }),
      makeApproval("b-2", {
        ...reversiblePlainApproval.payload,
        targetLabel: "Invoice PDF missing VAT number",
        targetSecondary: "finance@nordic.co",
        rationale: "Regenerated invoice with updated EU VAT ID and sent copy.",
      }),
      makeApproval("b-3", {
        ...reversiblePlainApproval.payload,
        targetLabel: "Webhook retries stuck after 502",
        targetSecondary: "dev@brightlabs.io",
        rationale: "Endpoint recovered; verified 200 OK delivery.",
      }),
    ];

    const grouped = groupInboxItemsWithToolActionBatches(
      plainBatchApprovals.map((approval, i) => ({
        kind: "approval" as const,
        timestamp: now.getTime() - i * 60_000,
        approval,
      })),
    );
    const batch = grouped[0]!;

    return (
      <div className="max-w-4xl divide-y divide-border rounded-lg border border-border bg-background">
        {batch.kind === "tool_action_batch" && (
          <ToolActionApprovalBatchCard
            batch={batch}
            requesterName="Plain Support"
            onApproveApproval={async () => {}}
            onRejectApproval={async () => {}}
          />
        )}
        <ToolActionApprovalInboxRow
          approval={externalBufferApproval}
          requesterName="Social Agent"
          onApprove={() => {}}
          onReject={() => {}}
          isPending={false}
        />
        <ToolActionApprovalInboxRow
          approval={destructiveCloudflareApproval}
          requesterName="Infra Bot"
          onApprove={() => {}}
          onReject={() => {}}
          isPending={false}
        />
      </div>
    );
  },
};

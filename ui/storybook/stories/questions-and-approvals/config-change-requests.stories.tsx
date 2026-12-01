import { useMemo, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Approval, AttentionItem, ConfigChangeApprovalPayload } from "@paperclipai/shared";
import { ApprovalResolver } from "@/components/AttentionQueueRow";
import { needsYouCardLabel } from "@/components/coordinator/NeedsYouCardKit";
import { queryKeys } from "@/lib/queryKeys";

// A config change request in the owner's Inbox: an agent proposed one exact
// change, and the card shows the plain summary, the before/after diff and the
// agent's reason, with Approve / Reject. Approving runs on the server.
const companyId = "company-storybook";
const AT = "2026-12-01T15:00:00.000Z";

const SKILLS: ConfigChangeApprovalPayload = {
  configChangeVersion: 1,
  kind: "agent_skills",
  title: "Add 2 skills to Product Lead",
  summary: "Product Lead's skills: adds design-review, linear-triage.",
  reason: "I review designs and triage Linear every week, and keep re-deriving both checklists by hand. Today I had to file VETO-412 asking you to add them.",
  change: { kind: "agent_skills", agentId: "8f0b3a52-5d43-4a4b-9a43-0d3f8e4c2b11", mode: "add", skills: ["design-review", "linear-triage"] },
  target: { agentId: "8f0b3a52-5d43-4a4b-9a43-0d3f8e4c2b11", agentName: "Product Lead", label: "Product Lead: skills" },
  before: { desiredSkills: ["paperclip", "product-lead", "writing"] },
  beforeHash: "fixture",
  diff: { label: "Skills", before: "- paperclip\n- product-lead\n- writing", after: "- design-review\n- linear-triage\n- paperclip\n- product-lead\n- writing" },
  issueId: "issue-412",
  requestedByAgentId: "8f0b3a52-5d43-4a4b-9a43-0d3f8e4c2b11",
  outcome: null,
};

const INSTRUCTIONS_BEFORE = [
  "# Product Lead",
  "",
  "You own the product roadmap for Veto.",
  "",
  "## Working rules",
  "- Write specs as Paperclip documents.",
  "- Keep tasks small.",
  "- Reserve changes to agents, skills and tools for Sebastian.",
  "- Report status every Friday.",
].join("\n");
const INSTRUCTIONS_AFTER = [
  "# Product Lead",
  "",
  "You own the product roadmap for Veto.",
  "",
  "## Working rules",
  "- Write specs as Paperclip documents.",
  "- Keep tasks small.",
  "- When a change to agents, skills or tools would help, propose it as a config change request.",
  "- Report status every Friday.",
].join("\n");

const INSTRUCTIONS: ConfigChangeApprovalPayload = {
  ...SKILLS,
  kind: "agent_instructions_file",
  title: "Edit AGENTS.md for Product Lead",
  summary: "Replaces Product Lead's instructions file AGENTS.md with the text below.",
  reason: "My instructions still tell me to leave these changes to you, which is why I keep filing tickets for them.",
  change: { kind: "agent_instructions_file", agentId: SKILLS.change.kind === "agent_skills" ? SKILLS.change.agentId : "", path: "AGENTS.md", content: INSTRUCTIONS_AFTER },
  target: { ...SKILLS.target, label: "Product Lead: AGENTS.md" },
  before: { path: "AGENTS.md", exists: true, content: INSTRUCTIONS_BEFORE },
  diff: { label: "AGENTS.md", before: INSTRUCTIONS_BEFORE, after: INSTRUCTIONS_AFTER },
};

function approval(id: string, payload: ConfigChangeApprovalPayload): Approval {
  return {
    id, companyId, type: "config_change", requestedByAgentId: payload.requestedByAgentId, requestedByUserId: null,
    status: "pending", payload: payload as unknown as Record<string, unknown>, decisionNote: null, decidedByUserId: null,
    decidedAt: null, createdAt: new Date(AT), updatedAt: new Date(AT),
  };
}

function attentionItem(id: string, payload: ConfigChangeApprovalPayload): AttentionItem {
  return {
    id: `attention-${id}`,
    companyId,
    sourceKind: "approval",
    subject: { kind: "approval", id, companyId, title: payload.title, identifier: null, status: "pending",
      href: `/VETO/approvals/${id}`, metadata: { type: "config_change", requestedByAgentId: payload.requestedByAgentId, issueId: payload.issueId } },
    whyNow: "Product Lead asked for this change.",
    decisionVerbs: [],
    inlineResolvable: true,
    entryRule: "approvals.status = 'pending'",
    exitRule: "",
    dedupKey: `approval:${id}`,
    dismissalKey: `attention:approval:${id}`,
    dismissal: null,
    severity: "medium",
    rank: 0,
    activityAt: AT,
    createdAt: AT,
    updatedAt: AT,
    relatedIssue: { kind: "issue", id: "issue-412", companyId, title: "Set up design review", identifier: "VETO-412", status: "in_review", href: "/VETO/issues/VETO-412", metadata: {} },
    audience: { kind: "user", userId: "user-seb", reason: "requester" },
    stale: null,
    required: true,
    changeFingerprint: `fixture.${id}`, closeModes: ["archive", "snooze"], obligationKey: null, obligationLeadId: null,
    project: null,
    workspace: null,
    expiresAt: null,
    ruleKey: null,
    originAgentName: "Product Lead",
    queues: [],
    shelf: false,
    retentionDays: 30,
    keep: false,
    archivedAt: null,
    retentionVersion: 1,
    decideBy: null,
    decideByAttribution: null,
    snoozedUntil: null,
    detail: { kind: "approval", approvalType: "config_change", summaryExcerpt: payload.summary, images: [] },
    trainingExampleId: null,
  };
}

function Fixture({ id, payload, children }: { id: string; payload: ConfigChangeApprovalPayload; children: (item: AttentionItem) => ReactNode }) {
  const client = useMemo(() => {
    const result = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    result.setQueryData(queryKeys.approvals.detail(id), approval(id, payload));
    return result;
  }, [id, payload]);
  return <QueryClientProvider client={client}>{children(attentionItem(id, payload))}</QueryClientProvider>;
}

/** The Needs You card, as the coordinator's Inbox column renders it. */
function NeedsYouCard({ id, payload }: { id: string; payload: ConfigChangeApprovalPayload }) {
  return (
    <Fixture id={id} payload={payload}>
      {(item) => (
        <article className="flex w-full max-w-[640px] flex-col gap-3 rounded-lg border border-border bg-card p-4 shadow-sm">
          <p className="text-xs font-medium text-muted-foreground">{needsYouCardLabel(item)}</p>
          <h3 className="text-base font-semibold leading-6 text-foreground">{payload.title}</h3>
          <ApprovalResolver item={item} companyId={companyId} presentation="card" toggle={<a className="text-xs text-muted-foreground" href="#">VETO-412</a>} onViewDetails={() => {}} />
        </article>
      )}
    </Fixture>
  );
}

/** The opened Inbox thread's action card, with a decision note. */
function InboxPanel({ id, payload }: { id: string; payload: ConfigChangeApprovalPayload }) {
  return (
    <Fixture id={id} payload={payload}>
      {(item) => (
        <div className="flex w-full max-w-[640px] flex-col gap-3 rounded-lg border border-border bg-card p-4">
          <h3 className="text-base font-semibold leading-6 text-foreground">{payload.title}</h3>
          <ApprovalResolver item={item} companyId={companyId} toggle={null} presentation="panel" />
        </div>
      )}
    </Fixture>
  );
}

const meta = {
  id: "questions-and-approvals-config-change-requests",
  title: "Tasks and conversations/Questions and approvals/Config change requests",
  parameters: {
    layout: "padded",
    paperclip: {
      "capabilities": [
        "questions-and-approvals/governance"
      ],
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Mounts the shipped ApprovalResolver for a config_change approval with a seeded approval query. Approve and Reject call the real approval endpoints, which the fixture does not serve."
    },
  },
} satisfies Meta;
export default meta;

type Story = StoryObj;

/** Skills: the Needs You card an owner sees when an agent asks for skills. */
export const SkillsCard: Story = {
  render: () => <NeedsYouCard id="approval-skills" payload={SKILLS} />,
};

/** Instructions file: changed lines with context, unchanged runs folded. */
export const InstructionsCard: Story = {
  render: () => <NeedsYouCard id="approval-instructions" payload={INSTRUCTIONS} />,
};

/** The Inbox thread's action card: the same body, a note box, Reject / Approve. */
export const InboxThreadAction: Story = {
  render: () => <InboxPanel id="approval-inbox" payload={INSTRUCTIONS} />,
};

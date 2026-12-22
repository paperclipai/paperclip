import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { RequestDecisionViewInteraction } from "@paperclipai/shared";
import { DecisionViewCard } from "@/components/decision-view/DecisionViewCard";
import { lintDecisionView } from "../../support/decision-view-eval-lab/design-lint";
import gym01 from "../../support/decision-view-eval-lab/gym-runs/run-01/01-sales-retention.json";
import gym02 from "../../support/decision-view-eval-lab/gym-runs/run-01/02-eng-infra.json";
import gym03 from "../../support/decision-view-eval-lab/gym-runs/run-01/03-founder-comms.json";
import gym04 from "../../support/decision-view-eval-lab/gym-runs/run-01/04-product-beta.json";
import gym05 from "../../support/decision-view-eval-lab/gym-runs/run-01/05-vendor-ops.json";
import gym06 from "../../support/decision-view-eval-lab/gym-runs/run-01/06-incident-status.json";
import gym07 from "../../support/decision-view-eval-lab/gym-runs/run-02/07-launch-blog.json";
import gym08 from "../../support/decision-view-eval-lab/gym-runs/run-02/08-image-gallery.json";
import gym09 from "../../support/decision-view-eval-lab/gym-runs/run-02/09-aeo-seo-plan.json";
import gym10 from "../../support/decision-view-eval-lab/gym-runs/run-02/10-messaging-brief.json";
import gym11 from "../../support/decision-view-eval-lab/gym-runs/run-02/11-community-release.json";
import gym12 from "../../support/decision-view-eval-lab/gym-runs/run-02/12-outreach-emails.json";

interface GymRunFixture {
  id: string;
  domain: string;
  scenarioTitle: string;
  agentContext: string;
  payload: {
    title?: string;
    prompt: string;
    submitLabel?: string;
    cancelLabel?: string;
    defaultHeight?: number;
    html: string;
    data?: Record<string, unknown>;
    media?: Record<string, string>;
  };
}

const GYM_RUN_01: GymRunFixture[] = [
  gym01 as unknown as GymRunFixture,
  gym02 as unknown as GymRunFixture,
  gym03 as unknown as GymRunFixture,
  gym04 as unknown as GymRunFixture,
  gym05 as unknown as GymRunFixture,
  gym06 as unknown as GymRunFixture,
];

const GYM_RUN_02: GymRunFixture[] = [
  gym07 as unknown as GymRunFixture,
  gym08 as unknown as GymRunFixture,
  gym09 as unknown as GymRunFixture,
  gym10 as unknown as GymRunFixture,
  gym11 as unknown as GymRunFixture,
  gym12 as unknown as GymRunFixture,
];

const BASE_INTERACTION = {
  companyId: "company-agent-gym",
  issueId: "issue-agent-gym-run-01",
  kind: "request_decision_view" as const,
  status: "pending" as const,
  continuationPolicy: "wake_assignee" as const,
  resolverPolicy: "human_only" as const,
  requestedResolverPolicy: "human_only" as const,
  effectiveResolverPolicy: "human_only" as const,
  resolverPolicyProvenance: "explicit" as const,
  effectiveResolverPolicySource: "requested" as const,
  legacyResolverPolicyAliases: { requested: null, effective: null },
  createdByAgentId: "agent-blind-gym",
  createdAt: "2026-12-18T15:10:00.000Z",
  updatedAt: "2026-12-18T15:10:00.000Z",
};

function toInteraction(item: GymRunFixture): RequestDecisionViewInteraction {
  return {
    ...BASE_INTERACTION,
    id: `dv-gym-${item.id}`,
    title: item.payload.title || item.scenarioTitle,
    payload: {
      version: 1,
      prompt: item.payload.prompt,
      html: item.payload.html,
      data: item.payload.data,
      media: item.payload.media,
      submitLabel: item.payload.submitLabel,
      cancelLabel: item.payload.cancelLabel,
      defaultHeight: item.payload.defaultHeight ?? 380,
      requireDraft: true,
    },
    result: null,
  };
}

function GymRunCard({
  item,
  maxWidth = 760,
  compact = false,
}: {
  item: GymRunFixture;
  maxWidth?: number;
  compact?: boolean;
}) {
  const [interaction, setInteraction] = useState<RequestDecisionViewInteraction>(() =>
    toInteraction(item),
  );
  const [lastPayload, setLastPayload] = useState<string | null>(null);
  const lint = lintDecisionView({ html: item.payload.html, data: item.payload.data });

  return (
    <div
      className={compact ? "flex min-w-0 flex-col gap-2.5" : "mx-auto flex w-full flex-col gap-3 p-5"}
      style={compact ? undefined : { maxWidth }}
      data-testid={`gym-stage-${item.id}`}
    >
      <div className="space-y-0.5 px-0.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            {item.domain} · {item.scenarioTitle}
          </span>
          <span
            className={
              lint.pass
                ? "rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
                : "rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] font-medium text-destructive"
            }
          >
            {lint.pass ? `lint ${lint.score}/100` : `lint ${lint.score}/100 (${lint.errors} err, ${lint.warnings} warn)`}
          </span>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{item.agentContext}</p>
      </div>

      <DecisionViewCard
        interaction={interaction}
        onSubmitDecision={async (current, decision) => {
          setLastPayload(JSON.stringify(decision.value, null, 2));
          setInteraction({
            ...current,
            status: "answered",
            result: {
              version: 1,
              outcome: "submitted",
              summary: decision.summary,
              value: decision.value,
            },
          });
        }}
        onCancelDecision={async (current) => {
          setInteraction({
            ...current,
            status: "cancelled",
            result: {
              version: 1,
              outcome: "skipped",
              reason: "Cancelled in Agent Gym",
            },
          });
        }}
      />

      {lint.findings.length > 0 ? (
        <div className="px-1 text-[11px] text-muted-foreground/80">
          {lint.findings.map((f) => `[${f.severity}] ${f.ruleId}`).join(" · ")}
        </div>
      ) : null}

      {lastPayload ? (
        <div className="rounded-md border border-border bg-muted/30 p-3 text-xs">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="font-medium text-foreground">Submitted structured payload</span>
            <button
              type="button"
              className="text-muted-foreground underline hover:text-foreground"
              onClick={() => {
                setLastPayload(null);
                setInteraction(toInteraction(item));
              }}
            >
              Reset
            </button>
          </div>
          <pre className="max-h-40 overflow-auto font-mono text-[11px] text-muted-foreground">
            {lastPayload}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

const meta: Meta = {
  id: "questions-and-approvals-decision-view-agent-gym",
  title: "Tasks and conversations/Questions and approvals/Decision View Agent Gym",
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: [
        "questions-and-approvals/questions",
        "questions-and-approvals/confirmations",
      ],
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Unedited raw outputs from 6 blind agent test-drives (run-01) that only read decision-view-design-guide.md + paperclipRequestDecisionView tool description.",
    },
  },
};

export default meta;
type Story = StoryObj;

export const GymGallery: Story = {
  name: "Gym Gallery (run-01 · 6 Blind Agents)",
  render: () => (
    <div
      className="mx-auto flex w-full max-w-[1520px] flex-col gap-6 p-6"
      data-testid="gym-gallery-stage"
    >
      <div className="border-b border-border/60 pb-3">
        <h2 className="text-base font-semibold tracking-tight text-foreground">
          Decision View Agent Gym — run-01 (6 unedited blind agent outputs)
        </h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Each surface below was authored blind by a fresh agent seeing only{" "}
          <code>decision-view-design-guide.md</code> and the{" "}
          <code>paperclipRequestDecisionView</code> tool description — zero Storybook examples, zero manual edits.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-8 xl:grid-cols-2">
        {GYM_RUN_01.map((item) => (
          <GymRunCard key={item.id} item={item} compact />
        ))}
      </div>
    </div>
  ),
};

export const Gym01SalesRetention: Story = {
  name: "01 · Sales & Retention — VantaGrid Renewal",
  render: () => <GymRunCard item={GYM_RUN_01[0]!} />,
};

export const Gym02EngInfra: Story = {
  name: "02 · Engineering & Infra — Postgres Backfill",
  render: () => <GymRunCard item={GYM_RUN_01[1]!} />,
};

export const Gym03FounderComms: Story = {
  name: "03 · Founder & Comms — April Investor Update",
  render: () => <GymRunCard item={GYM_RUN_01[2]!} />,
};

export const Gym04ProductBeta: Story = {
  name: "04 · Product & Beta — Routines v2 Cohort 1",
  render: () => <GymRunCard item={GYM_RUN_01[3]!} />,
};

export const Gym05VendorOps: Story = {
  name: "05 · Vendor & Ops — Q3 Observability Selection",
  render: () => <GymRunCard item={GYM_RUN_01[4]!} />,
};

export const Gym06IncidentStatus: Story = {
  name: "06 · Incident & Status — INC-247 Postmortem",
  render: () => <GymRunCard item={GYM_RUN_01[5]!} />,
};

export const GymGalleryRun02: Story = {
  name: "Gym Gallery (run-02 · 6 Marketing & GTM Blind Agents)",
  render: () => (
    <div
      className="mx-auto flex w-full max-w-[1520px] flex-col gap-6 p-6"
      data-testid="gym-gallery-run02-stage"
    >
      <div className="border-b border-border/60 pb-3">
        <h2 className="text-base font-semibold tracking-tight text-foreground">
          Decision View Agent Gym — run-02 (6 unedited blind GTM / Marketing / Comms outputs)
        </h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Tested after adding inside-iframe padding, host-level <code>.pv-prose</code> auto-grow, and the{" "}
          <code>~560px</code> inline height budget guideline — zero manual edits.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-8 xl:grid-cols-2">
        {GYM_RUN_02.map((item) => (
          <GymRunCard key={item.id} item={item} compact />
        ))}
      </div>
    </div>
  ),
};

export const Gym07LaunchBlog: Story = {
  name: "07 · Launch Blog — Paperclip Records",
  render: () => <GymRunCard item={GYM_RUN_02[0]!} />,
};

export const Gym08ImageGallery: Story = {
  name: "08 · Image Gallery — Live Agent Workspaces",
  render: () => <GymRunCard item={GYM_RUN_02[1]!} />,
};

export const Gym09AeoSeoPlan: Story = {
  name: "09 · AEO & SEO — Answer-Share Recovery",
  render: () => <GymRunCard item={GYM_RUN_02[2]!} />,
};

export const Gym10MessagingBrief: Story = {
  name: "10 · Messaging Brief — Scheduled Routines",
  render: () => <GymRunCard item={GYM_RUN_02[3]!} />,
};

export const Gym11CommunityRelease: Story = {
  name: "11 · Release Comms — v2026.418.0 Blast",
  render: () => <GymRunCard item={GYM_RUN_02[4]!} />,
};

export const Gym12OutreachEmails: Story = {
  name: "12 · Outreach Emails — Cloud Cohort Check-Ins",
  render: () => <GymRunCard item={GYM_RUN_02[5]!} />,
};

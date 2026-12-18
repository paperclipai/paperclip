import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { RequestDecisionViewInteraction } from "@paperclipai/shared";
import { DecisionViewCard } from "@/components/decision-view/DecisionViewCard";
import {
  ALL_DECISION_VIEW_ARCHETYPES,
  BEFORE_UNGUIDED_BASELINE,
  type DecisionViewArchetype,
} from "../../support/decision-view-eval-lab";
import { lintDecisionView } from "../../support/decision-view-eval-lab/design-lint";

const BASE_INTERACTION = {
  companyId: "company-eval-lab",
  issueId: "issue-eval-lab",
  kind: "request_decision_view" as const,
  status: "pending" as const,
  continuationPolicy: "wake_assignee" as const,
  resolverPolicy: "human_only" as const,
  requestedResolverPolicy: "human_only" as const,
  effectiveResolverPolicy: "human_only" as const,
  resolverPolicyProvenance: "explicit" as const,
  effectiveResolverPolicySource: "requested" as const,
  legacyResolverPolicyAliases: { requested: null, effective: null },
  createdByAgentId: "agent-design-kit",
  createdAt: "2026-12-18T14:00:00.000Z",
  updatedAt: "2026-12-18T14:00:00.000Z",
};

function toInteraction(a: DecisionViewArchetype): RequestDecisionViewInteraction {
  return {
    ...BASE_INTERACTION,
    id: `dv-${a.id}`,
    title: a.title,
    payload: {
      version: 1,
      prompt: a.prompt,
      html: a.html,
      data: a.data,
      media: a.media,
      submitLabel: a.submitLabel,
      defaultHeight: a.defaultHeight,
      requireDraft: true,
    },
    result: null,
  };
}

function ArchetypeStage({
  archetype,
  maxWidth = 720,
}: {
  archetype: DecisionViewArchetype;
  maxWidth?: number;
}) {
  const [interaction, setInteraction] = useState<RequestDecisionViewInteraction>(() =>
    toInteraction(archetype),
  );
  const [lastPayload, setLastPayload] = useState<string | null>(null);
  const lint = lintDecisionView({ html: archetype.html, data: archetype.data });

  return (
    <div
      className="mx-auto flex w-full flex-col gap-3 p-4"
      style={{ maxWidth }}
      data-testid={`archetype-stage-${archetype.id}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex items-center gap-2">
          <span className="font-mono font-medium text-foreground">
            {archetype.shortName}
          </span>
          <span>·</span>
          <span>{archetype.category}</span>
        </div>
        <span
          className={
            lint.pass
              ? "rounded px-1.5 py-0.5 font-mono text-[11px] bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
              : "rounded px-1.5 py-0.5 font-mono text-[11px] bg-destructive/15 text-destructive"
          }
        >
          {lint.pass ? "LINT PASS" : "LINT FAIL"} · {lint.score}/100
        </span>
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
              reason: "Cancelled in Storybook lab",
            },
          });
        }}
      />

      {lastPayload ? (
        <div className="rounded-md border border-border bg-muted/30 p-3 text-xs">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="font-medium text-foreground">Submitted structured payload</span>
            <button
              type="button"
              className="text-muted-foreground underline hover:text-foreground"
              onClick={() => {
                setLastPayload(null);
                setInteraction(toInteraction(archetype));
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
  id: "questions-and-approvals-decision-view-eval-lab",
  title: "Tasks and conversations/Questions and approvals/Decision View Eval Lab",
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
        "12-archetype Decision View Design Kit & Eval Lab comparing unguided PAP-11720 output against Paperclip's pre-injected .pv-* micro-kit and 5 Hard Rules.",
    },
  },
};

export default meta;
type Story = StoryObj;

export const BeforeVsAfter: Story = {
  render: () => {
    const after = ALL_DECISION_VIEW_ARCHETYPES[0]!;
    const beforeLint = lintDecisionView({
      html: BEFORE_UNGUIDED_BASELINE.html,
      data: BEFORE_UNGUIDED_BASELINE.data,
    });
    const afterLint = lintDecisionView({
      html: after.html,
      data: after.data,
    });

    return (
      <div
        className="mx-auto grid w-full max-w-[1440px] grid-cols-1 gap-6 p-5 lg:grid-cols-2"
        data-testid="before-vs-after-stage"
      >
        <div className="flex min-w-0 flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-foreground">
                Before — Unguided agent (PAP-11720 style)
              </div>
              <div className="text-xs text-muted-foreground">
                Double header, nested boxes, ALL-CAPS labels, raw textarea/range, hardcoded hexes, duplicate Submit
              </div>
            </div>
            <span className="shrink-0 rounded bg-destructive/15 px-2 py-0.5 font-mono text-xs text-destructive">
              FAIL · {beforeLint.score}/100 ({beforeLint.errors} err)
            </span>
          </div>
          <DecisionViewCard
            interaction={toInteraction(BEFORE_UNGUIDED_BASELINE)}
            onSubmitDecision={() => {}}
            onCancelDecision={() => {}}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-foreground">
                After — Paperclip .pv-* Micro-Kit + 5 Hard Rules
              </div>
              <div className="text-xs text-muted-foreground">
                Zero duplicate chrome, channel-native tweet cards, borderless .pv-prose, live /280 mono meter, dual-theme tokens
              </div>
            </div>
            <span className="shrink-0 rounded bg-emerald-500/15 px-2 py-0.5 font-mono text-xs text-emerald-600 dark:text-emerald-400">
              PASS · {afterLint.score}/100
            </span>
          </div>
          <DecisionViewCard
            interaction={toInteraction(after)}
            onSubmitDecision={() => {}}
            onCancelDecision={() => {}}
          />
        </div>
      </div>
    );
  },
};

export const Archetype01LaunchCopyReview: Story = {
  name: "01 · Multi-Channel Launch Copy Review",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[0]!} />,
};

export const Archetype02VisualDirectionPicker: Story = {
  name: "02 · Visual / Creative Direction Picker",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[1]!} />,
};

export const Archetype03BeforeAfterDiff: Story = {
  name: "03 · Code / Copy Before-After Diff",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[2]!} />,
};

export const Archetype04ReleaseScopeRollout: Story = {
  name: "04 · Release Scope & Canary Rollout",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[3]!} />,
};

export const Archetype05OutboundEmailApproval: Story = {
  name: "05 · Outbound Customer Email Approval",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[4]!} />,
};

export const Archetype06BudgetAllocation: Story = {
  name: "06 · Budget / Resource Allocation Tradeoff",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[5]!} />,
};

export const Archetype07HiringDebrief: Story = {
  name: "07 · Hiring / Candidate Debrief",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[6]!} />,
};

export const Archetype08BugTriageBatch: Story = {
  name: "08 · Incident / Bug Triage Batch",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[7]!} />,
};

export const Archetype09LaunchSchedule: Story = {
  name: "09 · Launch / Meeting Sequence & Timing",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[8]!} />,
};

export const Archetype10ArchitectureComparison: Story = {
  name: "10 · Architecture / Pricing Option Matrix",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[9]!} />,
};

export const Archetype11InboxBatchCleanup: Story = {
  name: "11 · Batch Cleanup / PR & Inbox Gardening",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[10]!} />,
};

export const Archetype12SpecSectionSignoff: Story = {
  name: "12 · Spec / Plan Section-by-Section Sign-Off",
  render: () => <ArchetypeStage archetype={ALL_DECISION_VIEW_ARCHETYPES[11]!} />,
};

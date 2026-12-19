import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor } from "storybook/test";
import { Bot, Clock, Plus } from "lucide-react";
import type { TaskChatItem } from "@/components/task-chat/task-chat-model";
import { OnboardingWizard } from "@/components/OnboardingWizard";
import { CloudTrialBlockedBanner } from "@/components/CloudTrialBlockedBanner";
import { CloudTrialExhaustedModal } from "@/components/CloudTrialExhaustedModal";
import { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { TaskChatComposerDock } from "@/components/task-chat/TaskChatComposerDock";
import { TaskChatThreadView } from "@/components/task-chat/TaskChatThreadView";
import { TaskChatPresentationProvider } from "@/components/task-chat/presentation-mode";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useCompanyListQuery } from "@/api/companies-query";
import { useDialog } from "@/context/DialogContext";
import type { CloudTrialInferenceStatusCompat } from "@/lib/cloud-trial-gate";
import { prepareFixtureApi } from "../../support/capability-gaps/api";
import {
  ONBOARDING_ARC_ENTRY_STEP,
  STORYBOOK_COMPANY_ID,
  clearOnboardingDraft,
  seedOnboardingDraft,
} from "../../fixtures/onboardingDraft";

const COMPANY_ID = STORYBOOK_COMPANY_ID;
const AGENT_ID = "11111111-1111-4111-8111-111111111111";

const activeFreeInferenceStatus: CloudTrialInferenceStatusCompat = {
  enabled: true,
  onboardingVariant: "free_inference_1",
  provider: "openrouter",
  status: "active",
  gateReason: null,
  llmBlocked: false,
  heldIssueIds: [],
  heldIssues: [],
  limitUsdCents: 100,
  spentUsdCents: 8,
  remainingUsdCents: 92,
  defaultModel: "openrouter/openai/gpt-6-luna",
  canMigrate: true,
  trialAgentIds: [AGENT_ID],
  trialAgents: [
    {
      id: AGENT_ID,
      name: "Nova",
      role: "ceo",
      title: "Chief of Staff",
    },
  ],
  blockedRun: null,
};

const agentHeldSubtaskStatus: CloudTrialInferenceStatusCompat = {
  ...activeFreeInferenceStatus,
  gateReason: "work_requires_model",
  llmBlocked: true,
  heldIssueIds: ["issue-held-1"],
  heldIssues: [
    {
      id: "issue-held-1",
      identifier: "PAP-12",
      title: "Draft Q3 launch memo",
      assigneeAgentId: AGENT_ID,
      heldAt: "2026-12-01T12:00:00Z",
    },
  ],
};

const manualTaskHeldStatus: CloudTrialInferenceStatusCompat = {
  ...activeFreeInferenceStatus,
  gateReason: "work_requires_model",
  llmBlocked: true,
  heldIssueIds: ["issue-held-2"],
  heldIssues: [
    {
      id: "issue-held-2",
      identifier: "PAP-13",
      title: "Audit competitor pricing page",
      assigneeAgentId: AGENT_ID,
      heldAt: "2026-12-01T12:05:00Z",
    },
  ],
};

const quotaExhaustedStatus: CloudTrialInferenceStatusCompat = {
  ...activeFreeInferenceStatus,
  status: "exhausted",
  reason: "openrouter_http_402",
  gateReason: "exhausted",
  llmBlocked: true,
  spentUsdCents: 100,
  remainingUsdCents: 0,
  blockedRun: {
    runId: "22222222-2222-4222-8222-222222222222",
    agentId: AGENT_ID,
    issueId: "33333333-3333-4333-8333-333333333333",
    failedAt: "2026-12-01T12:15:00Z",
  },
};

function installFreeInferenceFixtures(status: CloudTrialInferenceStatusCompat) {
  return prepareFixtureApi([
    {
      path: "/api/auth/get-session",
      read: () => ({
        session: { id: "sess-sb", userId: "user-storybook" },
        user: { id: "user-storybook", email: "founder@example.com", name: "Founder" },
        onboardingVariant: "free_inference_1",
      }),
    },
    {
      path: `/api/companies/${COMPANY_ID}/cloud-inference/status`,
      read: () => status,
    },
    {
      path: `/api/companies/${COMPANY_ID}/cloud-inference/telemetry`,
      method: "POST",
      read: () => new Response(null, { status: 204 }),
    },
    {
      path: `/api/companies/${COMPANY_ID}/cloud-inference/migrate`,
      method: "POST",
      read: () => ({
        migratedCount: 1,
        agents: [
          {
            agentId: AGENT_ID,
            name: "Nova",
            adapterType: "paperclip_runner",
            runnerProvider: "claude",
            model: "claude-sonnet-4-6",
          },
        ],
        resumedRunIds: ["99999999-9999-4999-8999-999999999999"],
        resumedIssueId: status.heldIssueIds?.[0] ?? "issue-held-1",
        resumedIssueIds: status.heldIssueIds ?? ["issue-held-1"],
      }),
    },
    {
      path: `/api/companies/${COMPANY_ID}/ai-connections`,
      read: () => ({
        canManageConnections: true,
        accounts: [],
      }),
    },
    {
      path: `/api/companies/${COMPANY_ID}/ai-connections`,
      method: "POST",
      read: () => ({
        connectionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        grantId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      }),
    },
    {
      path: `/api/companies/${COMPANY_ID}/agents`,
      read: () => [
        {
          id: AGENT_ID,
          companyId: COMPANY_ID,
          name: "Nova",
          role: "ceo",
          title: "Chief of Staff",
          status: "idle",
          adapterType: "paperclip_runner",
          adapterConfig: { provider: "opencode", model: "openrouter/openai/gpt-6-luna" },
          runtimeConfig: { cloudTrialInference: true },
        },
      ],
    },
    {
      path: `/api/companies/${COMPANY_ID}/agent-hires`,
      method: "POST",
      read: () => ({
        agent: {
          id: AGENT_ID,
          companyId: COMPANY_ID,
          name: "Nova",
          role: "general",
          title: null,
          status: "idle",
          adapterType: "paperclip_runner",
          adapterConfig: { provider: "opencode", model: "openrouter/openai/gpt-6-luna" },
          runtimeConfig: { cloudTrialInference: true },
        },
        approval: null,
      }),
    },
    {
      path: `/api/companies/${COMPANY_ID}/agent-chats/${AGENT_ID}`,
      method: "POST",
      read: () => ({
        id: "chat-issue-1",
        companyId: COMPANY_ID,
        identifier: "PAP-1",
        title: "Chat with Nova",
        originKind: "onboarding_chat",
        conversationAgentId: AGENT_ID,
      }),
    },
    {
      path: `/api/companies/${COMPANY_ID}/environments`,
      read: () => [
        {
          id: "env-managed-1",
          companyId: COMPANY_ID,
          name: "Paperclip Computer",
          driver: "local",
          status: "active",
        },
      ],
    },
    {
      path: `/api/companies/${COMPANY_ID}/environments/capabilities`,
      read: () => ({ drivers: {} }),
    },
    {
      path: "/api/instance/settings",
      read: () => ({
        id: "inst-1",
        defaultEnvironmentId: "env-managed-1",
        general: { executionMode: "any" },
        experimental: { enableCloudTrialInference: true, enableManagedSandboxOnly: false },
      }),
    },
    {
      path: "/api/instance/settings/experimental",
      read: () => ({
        enableCloudTrialInference: true,
        enableManagedSandboxOnly: false,
      }),
    },
    {
      path: "/api/instance/settings/general",
      read: () => ({
        executionMode: "any",
      }),
    },
  ]);
}

function FreeInferenceWizardHarness() {
  const [seeded] = useState(() => {
    seedOnboardingDraft();
    return true;
  });

  useEffect(() => clearOnboardingDraft, []);

  const companies = useCompanyListQuery();
  const ready = companies.isSuccess && companies.data !== undefined;
  const { openOnboarding } = useDialog();

  useEffect(() => {
    if (!seeded || !ready) return;
    openOnboarding({
      initialStep: ONBOARDING_ARC_ENTRY_STEP,
      companyId: COMPANY_ID,
    });
  }, [seeded, ready, openOnboarding]);

  if (!ready) return null;
  return <OnboardingWizard />;
}

const firstChatItems: TaskChatItem[] = [
  {
    id: "welcome-1",
    kind: "message",
    author: "agent",
    authorName: "Nova",
    timestamp: "Just now",
    text: "Hi! I’m Nova, your Chief of Staff. What would you like to tackle first? We can brainstorm strategy, outline a launch plan, or break work down into tasks.",
  },
  {
    id: "human-1",
    kind: "message",
    author: "human",
    authorName: "Founder",
    isCurrentUser: true,
    timestamp: "Just now",
    text: "Let’s plan our Q3 launch memo — can you spin up a task to draft it?",
  },
  {
    id: "agent-2",
    kind: "message",
    author: "agent",
    authorName: "Nova",
    timestamp: "Just now",
    text: "I’ve created **PAP-12 · Draft Q3 launch memo** and queued it up for execution.",
  },
];

function FirstChatShell({
  status,
  initialModalOpen = false,
  initialModalPhase = "connect",
  showHeldSubtaskCard = false,
  showManualTaskTrigger = false,
}: {
  status: CloudTrialInferenceStatusCompat;
  initialModalOpen?: boolean;
  initialModalPhase?: "connect" | "migrating" | "done" | "error";
  showHeldSubtaskCard?: boolean;
  showManualTaskTrigger?: boolean;
}) {
  const [modalOpen, setModalOpen] = useState(initialModalOpen);
  const [activeStatus, setActiveStatus] = useState<CloudTrialInferenceStatusCompat>(status);
  const isBlocked = Boolean(activeStatus.llmBlocked);

  return (
    <TaskChatPresentationProvider mode="streamlined">
      <div className="mx-auto flex min-h-(--sz-520px) w-full max-w-3xl flex-col justify-between rounded-2xl border border-border bg-background shadow-sm">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-full border border-border bg-muted/50">
              <Bot className="size-4 text-foreground" />
            </div>
            <div>
              <p className="text-sm font-semibold text-foreground">Nova</p>
              <p className="text-xs text-muted-foreground">Chief of Staff · Starter inference</p>
            </div>
          </div>
          {showManualTaskTrigger && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setActiveStatus(manualTaskHeldStatus);
                setModalOpen(true);
              }}
            >
              <Plus className="mr-1.5 size-3.5" />
              New task
            </Button>
          )}
        </div>

        <div className="flex-1 px-5 py-4 space-y-4">
          <TaskChatThreadView
            scroll={false}
            items={showHeldSubtaskCard ? firstChatItems : firstChatItems.slice(0, 1)}
          />

          {showHeldSubtaskCard && activeStatus.heldIssues && activeStatus.heldIssues.length > 0 && (
            <div className="rounded-xl border border-border bg-card px-4 py-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <Clock className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground">
                      {activeStatus.heldIssues[0]?.identifier}
                    </span>
                    <span className="truncate text-sm font-medium text-foreground">
                      {activeStatus.heldIssues[0]?.title}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Held until a model provider is connected
                  </p>
                </div>
              </div>
              <Badge variant="secondary" className="shrink-0">
                Waiting for model
              </Badge>
            </div>
          )}
        </div>

        <div className="border-t border-border px-5 py-4">
          <TaskChatComposerDock mobile={false} streamlined>
            {isBlocked && (
              <CloudTrialBlockedBanner
                gateReason={activeStatus.gateReason ?? "exhausted"}
                heldIssues={activeStatus.heldIssues}
                canMigrate={activeStatus.canMigrate}
                onConnect={() => setModalOpen(true)}
                className="mb-2"
              />
            )}
            <TaskChatComposer
              workMode="standard"
              onAdd={async () => {}}
              disabled={isBlocked}
              disabledReason={isBlocked ? "Connect a model provider to send messages." : undefined}
              conversationMode
            />
          </TaskChatComposerDock>
        </div>
      </div>

      <CloudTrialExhaustedModal
        open={modalOpen}
        companyId={COMPANY_ID}
        status={activeStatus}
        required={false}
        initialPhase={initialModalPhase}
        initialResult={
          initialModalPhase === "done"
            ? {
                migratedCount: 1,
                agents: [
                  {
                    agentId: AGENT_ID,
                    name: "Nova",
                    adapterType: "paperclip_runner",
                    runnerProvider: "claude",
                    model: "claude-sonnet-4-6",
                  },
                ],
                resumedRunIds: ["99999999-9999-4999-8999-999999999999"],
                resumedIssueId: "issue-held-1",
                resumedIssueIds: ["issue-held-1"],
              }
            : null
        }
        onOpenChange={setModalOpen}
        onMigrated={() => {
          setActiveStatus({
            ...activeStatus,
            status: "migrated",
            gateReason: null,
            llmBlocked: false,
            heldIssueIds: [],
            heldIssues: [],
            trialAgentIds: [],
            trialAgents: [],
          });
        }}
      />
    </TaskChatPresentationProvider>
  );
}

const meta = {
  id: "onboarding-free-inference-flow",
  title:
    "Getting started and access/Onboarding and first work/Onboarding/Free inference onboarding flow",
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["onboarding/adapter", "onboarding/first-task"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Full end-to-end free_inference_1 onboarding flow: skipping Step 4 straight into first chat, dual-trigger connect-model modal (agent held subtask, manual task creation, $1 quota exhaustion), dismissible modal with LLM-blocked composer CTA, and post-connect auto-resume confirmation.",
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** 1. `free_inference_1` onboarding skips Step 4 ("Connect a model") completely. */
export const Step1OnboardingSkipsConnectModel: Story = {
  beforeEach: () =>
    installFreeInferenceFixtures({
      ...activeFreeInferenceStatus,
      status: "not_issued",
    }).cleanup,
  render: () => <FreeInferenceWizardHarness />,
  play: async () => {
    await waitFor(
      () => {
        expect(screen.getByRole("heading", { name: "Create your first agent" })).toBeInTheDocument();
      },
      { timeout: 10_000 },
    );
    expect(screen.getByRole("button", { name: /Start chatting/i })).toBeEnabled();
    expect(screen.queryByRole("heading", { name: "Connect a model" })).not.toBeInTheDocument();
  },
};

/** 2. Active first chat on free inference right after onboarding. */
export const Step2ActiveFirstChatOnFreeInference: Story = {
  beforeEach: () => installFreeInferenceFixtures(activeFreeInferenceStatus).cleanup,
  render: () => <FirstChatShell status={activeFreeInferenceStatus} />,
  play: async () => {
    await waitFor(() => {
      expect(screen.getByText(/Hi! I’m Nova, your Chief of Staff/i)).toBeInTheDocument();
    });
    expect(screen.queryByTestId("cloud-trial-blocked-banner")).not.toBeInTheDocument();
  },
};

/** 3. Agent creates a held subtask → connect-model modal pops with `work_requires_model` copy. */
export const Step3AgentCreatesHeldSubtaskModal: Story = {
  beforeEach: () => installFreeInferenceFixtures(agentHeldSubtaskStatus).cleanup,
  render: () => (
    <FirstChatShell
      status={agentHeldSubtaskStatus}
      initialModalOpen
      showHeldSubtaskCard
    />
  ),
  play: async () => {
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Connect a model to run tasks" }),
      ).toBeInTheDocument();
    });
    expect(screen.getAllByText("PAP-12").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Draft Q3 launch memo").length).toBeGreaterThan(0);
  },
};

/** 4. User creates a manual task/subtask → held task + connect-model modal pops. */
export const Step4ManualTaskCreationTriggersModal: Story = {
  beforeEach: () => installFreeInferenceFixtures(manualTaskHeldStatus).cleanup,
  render: () => (
    <FirstChatShell
      status={manualTaskHeldStatus}
      initialModalOpen
      showHeldSubtaskCard
      showManualTaskTrigger
    />
  ),
  play: async () => {
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Connect a model to run tasks" }),
      ).toBeInTheDocument();
    });
    expect(screen.getAllByText("PAP-13").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Audit competitor pricing page").length).toBeGreaterThan(0);
  },
};

/** 5. User dismisses modal → chat composer & LLM actions blocked with "Connect a model" CTA. */
export const Step5DismissedModalComposerBlocked: Story = {
  beforeEach: () => installFreeInferenceFixtures(agentHeldSubtaskStatus).cleanup,
  render: () => (
    <FirstChatShell
      status={agentHeldSubtaskStatus}
      initialModalOpen={false}
      showHeldSubtaskCard
    />
  ),
  play: async () => {
    await waitFor(() => {
      expect(screen.getByTestId("cloud-trial-blocked-banner")).toBeInTheDocument();
    });
    expect(
      screen.getByText("Connect a model to run tasks and keep chatting"),
    ).toBeInTheDocument();
    const cta = screen.getByRole("button", { name: /Connect a model/i });
    expect(cta).toBeEnabled();
    await userEvent.click(cta);
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Connect a model to run tasks" }),
      ).toBeInTheDocument();
    });
    const closeBtn = screen.getByRole("button", { name: /Close/i });
    await userEvent.click(closeBtn);
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "Connect a model to run tasks" }),
      ).not.toBeInTheDocument();
    });
  },
};

/** 6. $1 quota exhausted → connect-model modal with `exhausted` copy. */
export const Step6QuotaExhaustedModal: Story = {
  beforeEach: () => installFreeInferenceFixtures(quotaExhaustedStatus).cleanup,
  render: () => (
    <FirstChatShell
      status={quotaExhaustedStatus}
      initialModalOpen
    />
  ),
  play: async () => {
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Connect a model to keep going" }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText(/\$1/)).not.toBeInTheDocument();
  },
};

/** 7. Model connected & migrated → confirmation screen & held subtask auto-resumed. */
export const Step7ModelConnectedAndResumed: Story = {
  beforeEach: () => installFreeInferenceFixtures(agentHeldSubtaskStatus).cleanup,
  render: () => (
    <FirstChatShell
      status={agentHeldSubtaskStatus}
      initialModalOpen
      initialModalPhase="done"
      showHeldSubtaskCard
    />
  ),
  play: async () => {
    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Model provider connected" }),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByText(/Your held task has been automatically started/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Continue to workspace/i }),
    ).toBeEnabled();
  },
};

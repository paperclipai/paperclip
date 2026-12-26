import type { ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { RoutineTemplateOfferCard } from "@/components/routines/RoutineTemplateOfferCard";
import {
  ALREADY_INSTALLED_INTERACTION,
  CODIE_PR_INTERACTION,
  getTemplateBySlug,
  MAYER_OPEN_LOOPS_INTERACTION,
  SENTRY_MISSING_CONN_INTERACTION,
  TEMPLATE_AGENTS,
  TEMPLATE_PROJECTS,
} from "../../../prototypes/installable-routines/fixtures";

function Frame({ narrow = false, children }: { narrow?: boolean; children: ReactNode }) {
  return (
    <div className={narrow ? "mx-auto flex w-full max-w-sm flex-col gap-4" : "mx-auto flex w-full max-w-2xl flex-col gap-4"}>
      {children}
    </div>
  );
}

const meta = {
  id: "design-proposals-installable-routines-01-task-offer-card",
  title: "Design proposals/Installable routines/01 Task offer card",
  component: RoutineTemplateOfferCard,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["routines/definition", "tasks/discussion"],
      home: "design-proposals",
      status: "proposed",
      implementation: "production",
      boundary: "fixtures",
      exception: "Production RoutineTemplateOfferCard states for the inline routine template recommendation card rendered in tasks and agent chats.",
      notes: "Covers every state of the production RoutineTemplateOfferCard using Paperclip semantic tokens, ChatRecordCardShell, MarkdownBody, and AgentAvatar.",
    },
  },
} satisfies Meta<typeof RoutineTemplateOfferCard>;

export default meta;
type Story = StoryObj<typeof meta>;

const SHARED_ARGS = {
  agents: TEMPLATE_AGENTS,
  projects: TEMPLATE_PROJECTS,
  onConnectService: () => {},
  onOpenRoutine: () => {},
};

/** Mayer recommending a Paperclip-native routine — zero external apps required, ready in one click. */
export const MayerOpenLoopsReady: Story = {
  name: "Ready to install (Mayer · Open loops)",
  args: {
    ...SHARED_ARGS,
    interaction: MAYER_OPEN_LOOPS_INTERACTION,
    recommendingAgent: TEMPLATE_AGENTS[1],
    connections: [],
  },
  render: (args) => (
    <Frame>
      <RoutineTemplateOfferCard {...args} />
    </Frame>
  ),
};

/** Codie recommending Hourly PR follow-up with the full Markdown instructions expanded inline. */
export const CodiePrExpanded: Story = {
  name: "Instructions expanded (Codie · PR follow-up)",
  args: {
    ...SHARED_ARGS,
    interaction: CODIE_PR_INTERACTION,
    recommendingAgent: TEMPLATE_AGENTS[0],
    connections: getTemplateBySlug("hourly-pr-followup").connections,
    defaultInspectOpen: true,
  },
  render: (args) => (
    <Frame>
      <RoutineTemplateOfferCard {...args} />
    </Frame>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = await canvas.findByTestId("routine-template-offer-card");
    await expect(card).toHaveTextContent("Hourly PR follow-up");
    await expect(card).toHaveTextContent("cryppadotta");
    await expect(card).toHaveTextContent("Installs as your own editable copy");
  },
};

/** Inline customization without leaving the task thread: tweak name, agent, schedule, project, or setup fields. */
export const InlineCustomizeOpen: Story = {
  name: "Customize inline before install",
  args: {
    ...SHARED_ARGS,
    interaction: CODIE_PR_INTERACTION,
    recommendingAgent: TEMPLATE_AGENTS[0],
    connections: getTemplateBySlug("hourly-pr-followup").connections,
    defaultCustomizeOpen: true,
  },
  render: (args) => (
    <Frame>
      <RoutineTemplateOfferCard {...args} />
    </Frame>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByTestId("routine-template-offer-customize")).toBeTruthy();
  },
};

/** Missing connection prerequisite: offers inline Connect Sentry or Install paused. */
export const MissingConnectionPrerequisite: Story = {
  name: "Missing connection (Sentry)",
  args: {
    ...SHARED_ARGS,
    interaction: SENTRY_MISSING_CONN_INTERACTION,
    recommendingAgent: TEMPLATE_AGENTS[2],
    connections: getTemplateBySlug("sentry-triage-repair").connections,
  },
  render: (args) => (
    <Frame>
      <RoutineTemplateOfferCard {...args} />
    </Frame>
  ),
};

/** Duplicate guard when the user already has a routine from this template. */
export const AlreadyInstalledGuard: Story = {
  name: "Already installed guard",
  args: {
    ...SHARED_ARGS,
    interaction: ALREADY_INSTALLED_INTERACTION,
    recommendingAgent: TEMPLATE_AGENTS[1],
    connections: [],
    installedRoutines: getTemplateBySlug("morning-open-loops").installedRoutines,
  },
  render: (args) => (
    <Frame>
      <RoutineTemplateOfferCard {...args} />
    </Frame>
  ),
};

/** Settled states (installed receipt, declined with undo) and inline error retry. */
export const SettledAndErrorStates: Story = {
  name: "Settled & error states",
  args: {
    ...SHARED_ARGS,
    interaction: CODIE_PR_INTERACTION,
  },
  render: () => (
    <Frame>
      <RoutineTemplateOfferCard
        {...SHARED_ARGS}
        interaction={{
          ...CODIE_PR_INTERACTION,
          status: "accepted",
          result: {
            version: 1,
            decision: "accepted",
            routineId: "routine-pr-followup",
            routineTitle: "Hourly PR follow-up",
            cadenceLabel: "Every hour",
            startPaused: false,
          },
        }}
      />
      <RoutineTemplateOfferCard
        {...SHARED_ARGS}
        interaction={{
          ...MAYER_OPEN_LOOPS_INTERACTION,
          status: "rejected",
          result: {
            version: 1,
            decision: "declined",
          },
        }}
      />
      <RoutineTemplateOfferCard
        {...SHARED_ARGS}
        interaction={CODIE_PR_INTERACTION}
        recommendingAgent={TEMPLATE_AGENTS[0]}
        connections={getTemplateBySlug("hourly-pr-followup").connections}
        initialError="Could not reach the routines service. Your settings are still here — try again."
      />
    </Frame>
  ),
};

/** Narrow mobile width (390px) verifying clean stacking and touch-friendly controls. */
export const MobileViewport: Story = {
  name: "Mobile (390px)",
  args: {
    ...SHARED_ARGS,
    interaction: CODIE_PR_INTERACTION,
    recommendingAgent: TEMPLATE_AGENTS[0],
    connections: getTemplateBySlug("hourly-pr-followup").connections,
    defaultInspectOpen: true,
  },
  render: (args) => (
    <Frame narrow>
      <RoutineTemplateOfferCard {...args} />
    </Frame>
  ),
};

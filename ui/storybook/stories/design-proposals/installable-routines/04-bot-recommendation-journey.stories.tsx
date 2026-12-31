import type { ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { AgentAvatar } from "@/components/AgentAvatar";
import { DesignPageShell } from "../../../support/DesignPageShell";
import { DesignSidebar } from "@/components/DesignSidebar";
import { RoutineTemplateOfferCard } from "@/components/routines/RoutineTemplateOfferCard";
import { cn } from "@/lib/utils";
import { DesignProposalAccess } from "../../../support/design-proposals/DesignProposalAccess";
import { recentTasks } from "../../../support/design-proposals/task-page-data";
import {
  CODIE_PR_INTERACTION,
  getAgentById,
  getTemplateBySlug,
  MAYER_OPEN_LOOPS_INTERACTION,
  TEMPLATE_AGENTS,
  TEMPLATE_PROJECTS,
} from "../../../prototypes/installable-routines/fixtures";

/** Follows DESIGN.md Ownership Rule: solid --liveness-blue bubble with white text for the viewer. */
function PaperclipViewerBubble({ children }: { children: ReactNode }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-lg rounded-2xl rounded-br-sm bg-(--liveness-blue) px-3.5 py-2.5 text-sm leading-relaxed text-white">
        {children}
      </div>
    </div>
  );
}

function PaperclipAgentTurn({
  agentId,
  timestamp,
  prose,
  children,
}: {
  agentId: string;
  timestamp: string;
  prose: ReactNode;
  children?: ReactNode;
}) {
  const agent = getAgentById(agentId);
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <AgentAvatar agent={agent} name={agent.name} size={24} />
        <span className="text-sm font-semibold text-foreground">{agent.name}</span>
        <span className="font-mono text-xs text-muted-foreground">{timestamp}</span>
      </div>
      <div className="space-y-2 text-sm leading-relaxed text-foreground">{prose}</div>
      {children ? <div className="flex flex-col gap-3">{children}</div> : null}
    </div>
  );
}

function ThreadSurface({
  title,
  identifier,
  narrow = false,
  children,
}: {
  title: string;
  identifier: string;
  narrow?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "mx-auto flex w-full flex-col bg-background text-foreground",
        narrow ? "max-w-sm border-x border-border" : "max-w-3xl",
      )}
    >
      <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="font-mono">{identifier}</span>
            <span>·</span>
            <span>Conversation</span>
          </div>
          <h1 className="truncate text-sm font-semibold text-foreground">{title}</h1>
        </div>
      </header>
      <div className="flex flex-col gap-5 px-4 py-5">{children}</div>
    </div>
  );
}

function BotRecommendationJourneyHost({
  scenario = "codie",
  narrow = false,
  defaultInspectOpen = false,
}: {
  scenario?: "codie" | "mayer";
  narrow?: boolean;
  defaultInspectOpen?: boolean;
}) {
  const thread =
    scenario === "codie" ? (
      <ThreadSurface
        title="Stay on top of my open pull requests"
        identifier="ACME-108"
        narrow={narrow}
      >
        <PaperclipViewerBubble>
          I keep losing track of PRs after agents open them — CI flakes or review comments sit
          around until I manually nudge them. Is there a routine I can turn on for this?
        </PaperclipViewerBubble>

        <PaperclipAgentTurn
          agentId={TEMPLATE_AGENTS[0]!.id}
          timestamp="9:12 AM"
          prose={
            <p>
              Yes — Paperclip has an <strong>Hourly PR follow-up</strong> template built for this.
              I pre-filled your GitHub handle (
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">cryppadotta</code>)
              and scoped it to Paperclip Core. You can inspect the exact prompt below, tweak
              anything before installing, or edit it anytime after.
            </p>
          }
        >
          <RoutineTemplateOfferCard
            interaction={CODIE_PR_INTERACTION}
            recommendingAgent={TEMPLATE_AGENTS[0]}
            agents={TEMPLATE_AGENTS}
            projects={TEMPLATE_PROJECTS}
            connections={getTemplateBySlug("hourly-pr-followup").connections}
            defaultInspectOpen={defaultInspectOpen}
            onConnectService={() => {}}
            onOpenRoutine={() => {}}
          />
        </PaperclipAgentTurn>
      </ThreadSurface>
    ) : (
      <ThreadSurface title="Mayer" identifier="Agent chat" narrow={narrow}>
        <PaperclipViewerBubble>
          Every morning I spend 20 minutes opening tabs to figure out which approvals, blocked
          tasks, and failed routines actually need me. Can you send me a short morning list?
        </PaperclipViewerBubble>

        <PaperclipAgentTurn
          agentId={TEMPLATE_AGENTS[1]!.id}
          timestamp="8:04 AM"
          prose={
            <p>
              Paperclip includes a <strong>Morning open-loops briefing</strong> template that runs
              weekdays at 7:30 AM and drops a 45-second prioritized list right here in our chat.
              No external apps needed — inspect the instructions below if you want to turn it on.
            </p>
          }
        >
          <RoutineTemplateOfferCard
            interaction={MAYER_OPEN_LOOPS_INTERACTION}
            recommendingAgent={TEMPLATE_AGENTS[1]}
            agents={TEMPLATE_AGENTS}
            projects={TEMPLATE_PROJECTS}
            connections={[]}
            defaultInspectOpen={defaultInspectOpen}
            onConnectService={() => {}}
            onOpenRoutine={() => {}}
          />
        </PaperclipAgentTurn>
      </ThreadSurface>
    );

  if (narrow) {
    return <div className="min-h-screen bg-background py-4">{thread}</div>;
  }

  return (
    <DesignProposalAccess>
      <DesignPageShell
        title={scenario === "codie" ? "ACME-108" : "Chat · Mayer"}
        sidebarStorageKey="paperclip.design-proposal.installable-routines.chat-sidebar"
        sidebar={
          <DesignSidebar
            recentTasks={recentTasks.map((item) => item.issue)}
            onNewTask={() => {}}
          />
        }
      >
        {thread}
      </DesignPageShell>
    </DesignProposalAccess>
  );
}

const meta = {
  id: "design-proposals-installable-routines-04-bot-recommendation-journey",
  title: "Design proposals/Installable routines/04 Bot recommendation journey",
  component: BotRecommendationJourneyHost,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/ACME/issues/ACME-108"],
    paperclip: {
      capabilities: ["routines/definition", "tasks/discussion"],
      home: "design-proposals",
      status: "proposed",
      implementation: "production",
      boundary: "fixtures",
      exception: "End-to-end task & chat journeys rendering the production RoutineTemplateOfferCard inside Paperclip's app shell.",
      notes: "Interactive journeys for Codie (Hourly PR follow-up) and Mayer (Morning open-loops briefing) inside Paperclip's app shell.",
    },
  },
} satisfies Meta<typeof BotRecommendationJourneyHost>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Codie recommends Hourly PR follow-up in a task thread — ready to inspect, customize, and install. */
export const CodiePrRecommendation: Story = {
  name: "Codie · PR follow-up in task thread",
  args: { scenario: "codie", defaultInspectOpen: true },
};

/** Mayer recommends Morning open-loops briefing in agent chat. */
export const MayerOpenLoopsRecommendation: Story = {
  name: "Mayer · Open loops in agent chat",
  args: { scenario: "mayer", defaultInspectOpen: false },
  parameters: {
    initialEntries: ["/PAP/chats/mayer"],
  },
};

/** Narrow mobile task thread (390px) with Codie's recommendation card. */
export const MobileTaskRecommendation: Story = {
  name: "Mobile · Task thread (390px)",
  args: { scenario: "codie", narrow: true, defaultInspectOpen: false },
};

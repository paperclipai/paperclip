import { useRef, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { IssueQueuedCommentEntry, IssueQueuedCommentQueue } from "@paperclipai/shared";
import { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { TaskChatQueuedMessages } from "@/components/task-chat/TaskChatQueuedMessages";
import { QUEUED_MESSAGE_AUTO_STEER_DELAY_MS } from "@/components/task-chat/queued-message-auto-steer";
import { Button } from "@/components/ui/button";
import { composerAgentAppearance, composerAgents } from "../../prototypes/composer-model-picker/fixtures";

const agentMap = new Map(composerAgents.map((agent) => [agent.id, {
  id: agent.id,
  name: agent.name,
  appearance: composerAgentAppearance(agent.id),
}]));

const userProfileMap = new Map([
  ["storybook-user", { label: "Alex Rivera", image: null }],
  ["storybook-teammate", { label: "Dana Park", image: null }],
]);

function queuedEntry(
  body: string,
  id: string,
  position: number,
  overrides: Partial<IssueQueuedCommentEntry["comment"]> = {},
): IssueQueuedCommentEntry {
  const authorAgentId = overrides.authorAgentId ?? null;
  const authorUserId = authorAgentId ? null : (overrides.authorUserId ?? "storybook-user");
  return {
    comment: {
      id,
      companyId: "storybook",
      issueId: "composer-queue-story",
      authorType: authorAgentId ? "agent" : "user",
      authorAgentId,
      authorUserId,
      body,
      presentation: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    },
    position,
    canEdit: !authorAgentId && authorUserId === "storybook-user",
    canDiscard: true,
  };
}

const initialEntries = [
  queuedEntry("Check the mobile layout after this pass.", "queued-1", 0),
  queuedEntry("Then update the accessibility notes.", "queued-2", 1),
];

const mixedSenderEntries = [
  queuedEntry("GitHub confirms PR #24216 merged into master.", "queued-agent", 0, {
    authorType: "agent",
    authorAgentId: composerAgents[0]?.id ?? "codex",
  }),
  queuedEntry("Please also verify dark mode spacing.", "queued-teammate", 1, {
    authorUserId: "storybook-teammate",
  }),
  queuedEntry("My own follow-up stays without an avatar.", "queued-own", 2),
];

type QueueStoryProps = {
  protocol: IssueQueuedCommentQueue["protocol"];
  steeringDisposition: IssueQueuedCommentQueue["steeringDisposition"];
  initialEdit: boolean;
  mobile: boolean;
  /** Production delay before an eligible queued message is steered automatically. */
  autoSteer: boolean;
  screenshotSubmission: boolean;
  mixedSenders: boolean;
};

function QueuedComposer({ protocol, steeringDisposition, initialEdit, mobile, autoSteer, screenshotSubmission, mixedSenders }: QueueStoryProps) {
  const [entries, setEntries] = useState(
    screenshotSubmission ? [] : mixedSenders ? mixedSenderEntries : initialEntries,
  );
  const [pendingSave, setPendingSave] = useState<{ resolve: () => void; reject: () => void } | null>(null);
  const uploadIndex = useRef(0);
  const [editingId, setEditingId] = useState<string | null>(initialEdit ? "queued-1" : null);
  const [sent, setSent] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [running, setRunning] = useState(true);
  const queue: IssueQueuedCommentQueue = {
    issueId: "composer-queue-story",
    queueId: "queue-story",
    state: "deferred",
    targetRunId: running ? "active-run" : null,
    revision: "story-revision",
    protocol,
    steeringDisposition,
    entries,
  };

  function remove(id: string) {
    setEntries((current) => current.filter((entry) => entry.comment.id !== id)
      .map((entry, position) => ({ ...entry, position })));
  }

  return (
    <main className={`flex min-h-screen flex-col bg-background text-foreground ${mobile ? "p-4" : "p-6"}`}>
      <div className={`mx-auto flex w-full flex-1 flex-col ${mobile ? "max-w-sm" : "max-w-3xl"}`}>
        <header className="border-b border-border pb-4">
          <p className="text-xs text-muted-foreground">PAP-204 · Codie is working</p>
          <h1 className="mt-1 text-base font-semibold">Steering and queued messages</h1>
          {pendingSave ? <div className="mt-2 flex gap-2">
            <Button size="sm" onClick={() => { pendingSave.resolve(); setPendingSave(null); }}>Complete save</Button>
            <Button size="sm" variant="secondary" onClick={() => { pendingSave.reject(); setPendingSave(null); }}>Reject save</Button>
          </div> : null}
        </header>
        <div className="flex-1 space-y-3 py-6 text-sm">
          <p className="rounded-lg bg-card px-4 py-3">I’m updating the composer and checking the responsive layout.</p>
          {sent.map((body, index) => <p key={index} className="ml-auto max-w-fit rounded-lg bg-secondary px-4 py-3">{body}</p>)}
          {notice ? <p role="status" className="text-muted-foreground">{notice}</p> : null}
        </div>
        <div className="relative isolate flex flex-col">
          {entries.length ? <TaskChatQueuedMessages
            queue={queue}
            currentUserId="storybook-user"
            agentMap={agentMap}
            userProfileMap={userProfileMap}
            onEdit={setEditingId}
            onReorder={async (ids) => setEntries((current) => ids.map((id, position) => ({
              ...current.find((entry) => entry.comment.id === id)!, position,
            })))}
            onSteer={async (id) => { remove(id); setNotice("Message steered into the active turn."); }}
            onInterrupt={async () => { setRunning(false); setNotice("The active turn was interrupted."); }}
            onDiscard={async (id) => { remove(id); setNotice("Queued message discarded."); }}
            editingCommentId={editingId}
            autoSteerDelayMs={autoSteer ? QUEUED_MESSAGE_AUTO_STEER_DELAY_MS : null}
          /> : null}
          <div className="relative z-10" data-testid="queued-composer">
            <TaskChatComposer
              onAdd={async (body) => {
                if (running) {
                  const id = `queued-${Date.now()}`;
                  setEntries((current) => [...current, queuedEntry(body, id, current.length)]);
                  setNotice("Message queued for the next turn.");
                  if (screenshotSubmission) {
                    try {
                      await new Promise<void>((resolve, reject) => setPendingSave({ resolve, reject: () => reject(new Error("Save rejected")) }));
                    } catch (error) {
                      remove(id);
                      setNotice("Save rejected. The draft is restored.");
                      throw error;
                    }
                  }
                } else {
                  setSent((current) => [...current, body]);
                }
              }}
              workMode="standard"
              draftKey={screenshotSubmission ? "storybook-screenshot-submit" : undefined}
              onAttachImage={screenshotSubmission ? async (file) => {
                const id = `00000000-0000-4000-8000-00000000000${uploadIndex.current++ % 7}`;
                return {
                  id, companyId: "storybook", issueId: queue.issueId, issueCommentId: null,
                  assetId: id, provider: "storybook", objectKey: file.name, contentType: file.type,
                  byteSize: file.size, sha256: "0".repeat(64), originalFilename: file.name,
                  createdByAgentId: null, createdByUserId: "storybook-user", createdAt: new Date(), updatedAt: new Date(),
                  contentPath: `/api/attachments/${id}/content`,
                };
              } : undefined}
              onStop={running ? async () => setRunning(false) : undefined}
              queuedEdit={editingId ? {
                commentId: editingId,
                body: entries.find((entry) => entry.comment.id === editingId)?.comment.body ?? "",
              } : null}
              onSaveQueuedEdit={async (id, body) => {
                setEntries((current) => current.map((entry) => entry.comment.id === id
                  ? { ...entry, comment: { ...entry.comment, body, updatedAt: new Date() } }
                  : entry));
                setEditingId(null);
              }}
              onCancelQueuedEdit={() => setEditingId(null)}
              enableReassign
              reassignOptions={composerAgents.map((agent) => ({ id: `agent:${agent.id}`, label: agent.name }))}
              currentAssigneeValue="agent:codex"
              agentMap={agentMap}
              mobile={mobile}
            />
          </div>
        </div>
      </div>
    </main>
  );
}

const meta = {
  id: "composer-steering-and-queued-messages",
  title: "Tasks and conversations/Steering and queued messages/Composer/Steering and queued messages",
  component: QueuedComposer,
  parameters: {
    layout: "fullscreen",
    docs: { description: { component: "The production queued-message strip sits above the production composer. Steer, edit, reorder, discard, and legacy interrupt can be tried locally." } },
    paperclip: {
      "capabilities": [
        "steering/queue",
        "steering/edit-order-discard",
        "steering/steer",
        "steering/interrupt"
      ],
      "status": "current",
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Production composer and queue. ScreenshotSubmission uses static attachment receipts and controls the simulated pending, accepted or rejected save. No backend or provider runs."
    },
  },
  args: { protocol: "paperclip_runner_v1", steeringDisposition: "available", initialEdit: false, mobile: false, autoSteer: false, screenshotSubmission: false, mixedSenders: false },
} satisfies Meta<typeof QueuedComposer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const QueuedWhileRunning: Story = {};
export const QueuedByOthers: Story = {
  args: { protocol: "legacy", steeringDisposition: "unsupported", mixedSenders: true },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(page.queryByTestId("task-chat-queued-sender-queued-own")).not.toBeInTheDocument();
    const agentAvatar = page.getByTestId("task-chat-queued-sender-queued-agent");
    await expect(agentAvatar).toBeVisible();
    await expect(page.getByTestId("task-chat-queued-sender-queued-teammate")).toBeVisible();
    await userEvent.hover(agentAvatar);
    await expect(await page.findByRole("tooltip")).toHaveTextContent(composerAgents[0]?.name ?? "Codex");
  },
};
/** Production composer and queue; the buttons control only the simulated save response. */
export const ScreenshotSubmission: Story = { args: { screenshotSubmission: true } };
export const SteerIntoActiveTurn: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByTestId("task-chat-queued-steer-queued-1"));
    await expect(page.queryByText("Check the mobile layout after this pass.")).not.toBeInTheDocument();
    await expect(page.getByText("Message steered into the active turn.")).toBeVisible();
  },
};
export const EditQueuedMessage: Story = { args: { initialEdit: true } };
export const LegacyInterrupt: Story = { args: { protocol: "legacy" } };
export const SteeringUnavailable: Story = { args: { steeringDisposition: "unsupported" } };
export const MobileQueue: Story = {
  args: { mobile: true },
  globals: { viewport: { value: "mobile", isRotated: false } },
};
/** Codex and Pi: a queued follow-up counts down, then joins the live turn unless edited or cancelled. */
export const AutoSteerCountdown: Story = {
  args: { autoSteer: true },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(page.getByTestId("task-chat-queued-auto-steer-queued-2")).toHaveTextContent(/Sending in \ds/);
    await userEvent.click(page.getByTestId("task-chat-queued-auto-steer-cancel-queued-2"));
    await expect(page.getByTestId("task-chat-queued-steer-queued-2")).toBeVisible();
  },
};
export const AutoSteerCountdownMobile: Story = {
  args: { autoSteer: true, mobile: true },
  globals: { viewport: { value: "mobile", isRotated: false } },
};

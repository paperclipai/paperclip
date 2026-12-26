import { useId, useMemo, useState, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import {
  ArrowLeft,
  Database,
  ListChecks,
  Maximize2,
  Pencil,
  UserCheck,
} from "lucide-react";
import { DesignPageShell } from "../../support/DesignPageShell";
import { DesignSidebar } from "@/components/DesignSidebar";
import { Button } from "@/components/ui/button";
import { FlyoutAppearanceProvider } from "@/components/ui/flyout-appearance";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SelectPopover } from "@/components/ui/select";
import { DesignProposalAccess } from "../../support/design-proposals/DesignProposalAccess";
import { recentTasks } from "../../support/design-proposals/task-page-data";
import {
  extractReferencedSkillSlugs,
  reusableRequirementsCatalog,
  type PrimaryAgentChatMessage,
  type RequirementStrength,
  type ReusableRequirementItem,
} from "../../support/design-proposals/workflow-coordination/coordination-data";
import {
  AskPrimaryAgentInput,
  PrimaryAgentChatBanner,
  PrimaryAgentChatDrawer,
  ProductionMarkdownEditorSection,
  SkillNameChip,
  VisualRuleCard,
} from "../../support/design-proposals/workflow-coordination/coordination-shared";

function Field({ label, children, action }: { label: string; children: ReactNode; action?: ReactNode }) {
  const headingId = useId();
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-labelledby={headingId}>
      <div className="flex items-center justify-between gap-2">
        <h2 id={headingId} className="text-sm text-muted-foreground">
          {label}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

const KIND_LABELS: Record<ReusableRequirementItem["kind"], string> = {
  existence: "Existence check",
  state: "Stage & relation readiness",
  quantity: "Quantity threshold",
  quality: "Review & sign-off",
  temporal: "Timing window",
};

export function RequirementQuickPopover({
  requirement,
  trigger,
  defaultOpen = false,
  onUpdate,
  onOpenFullPage,
  onOpenDatabase,
  onSendToPrimaryChat,
}: {
  requirement: ReusableRequirementItem;
  trigger: ReactNode;
  defaultOpen?: boolean;
  onUpdate: (patch: Partial<ReusableRequirementItem>) => void;
  onOpenFullPage: () => void;
  onOpenDatabase?: (databaseId: string) => void;
  onSendToPrimaryChat: (message: PrimaryAgentChatMessage) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [title, setTitle] = useState(requirement.title);
  const [strength, setStrength] = useState<RequirementStrength>(requirement.strength);
  const [editingGuidance, setEditingGuidance] = useState(false);
  const [guidanceDraft, setGuidanceDraft] = useState(requirement.guidanceMarkdown);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setTitle(requirement.title);
          setStrength(requirement.strength);
          setGuidanceDraft(requirement.guidanceMarkdown);
          setEditingGuidance(false);
        }
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        collisionPadding={16}
        style={{ maxHeight: "min(640px, calc(100dvh - 32px))" }}
        className="flex w-104 max-w-(--sz-calc-4) flex-col gap-0 overflow-hidden p-0"
      >
        <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/60 px-4 pt-3.5 pb-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="font-mono text-xs text-muted-foreground">{requirement.key}</span>
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              aria-label="Requirement title"
              className="h-8 text-base font-medium md:text-sm"
            />
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Open requirement page"
            title="Open full requirement page"
            onClick={() => {
              setOpen(false);
              onOpenFullPage();
            }}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-3.5">
          <div className="flex items-center justify-between gap-3 rounded-md bg-muted/40 px-2.5 py-2 text-xs">
            <span className="shrink-0 text-muted-foreground">On database</span>
            {onOpenDatabase ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpenDatabase(requirement.databaseId);
                }}
                className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline"
              >
                <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{requirement.databaseName}</span>
                <span className="truncate font-mono text-muted-foreground">({requirement.databasePath})</span>
              </button>
            ) : (
              <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{requirement.databaseName}</span>
                <span className="truncate font-mono text-muted-foreground">({requirement.databasePath})</span>
              </span>
            )}
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">Policy level</span>
            <SelectPopover
              aria-label="Requirement policy level"
              value={strength}
              onValueChange={(val) => setStrength(val as RequirementStrength)}
              options={[
                { value: "required", label: "Required" },
                { value: "expected", label: "Expected (skippable with reason)" },
                { value: "optional", label: "Optional" },
              ]}
              className="h-7 w-auto px-2.5 py-1 text-xs"
            />
          </div>

          <VisualRuleCard rule={requirement.structuredRule}>
            <AskPrimaryAgentInput
              compact
              placeholder="Ask Maia to change stages, relations, or conditions…"
              ariaLabel="Ask Primary Agent to change requirement condition"
              target={{
                targetBadge: `requirement:${requirement.id} · db:${requirement.databasePath}`,
                contextLines: [
                  `target_type: requirement`,
                  `requirement_id: ${requirement.id} (key: ${requirement.key})`,
                  `database: ${requirement.databasePath} (id: ${requirement.databaseId})`,
                  ...(requirement.ownerResponsibilityId
                    ? [`responsibility: ${requirement.ownerResponsibilityTitle} (id: ${requirement.ownerResponsibilityId})`]
                    : []),
                  `current_rule: ${requirement.humanRuleSummary}`,
                ],
              }}
              onSendToPrimaryChat={(msg) => {
                onSendToPrimaryChat(msg);
                setOpen(false);
              }}
            />
          </VisualRuleCard>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">Guidance</span>
              {!editingGuidance ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  onClick={() => setEditingGuidance(true)}
                >
                  <Pencil className="h-3 w-3" />
                  Edit Markdown
                </Button>
              ) : null}
            </div>

            <ProductionMarkdownEditorSection
              value={guidanceDraft}
              ariaLabel="Requirement guidance Markdown"
              saveLabel="Apply guidance"
              editing={editingGuidance}
              onEditingChange={setEditingGuidance}
              minHeightClass="min-h-28"
              onSave={(next) => setGuidanceDraft(next)}
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 px-4 py-2.5">
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!title.trim()}
            onClick={() => {
              onUpdate({
                title: title.trim(),
                strength,
                guidanceMarkdown: guidanceDraft,
              });
              setOpen(false);
            }}
          >
            Save
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function RequirementPageBody({
  requirement,
  defaultEditingGuidance = false,
  backLabel,
  onBack,
  onOpenDatabase,
  onUpdate,
  onSendToPrimaryChat,
}: {
  requirement: ReusableRequirementItem;
  defaultEditingGuidance?: boolean;
  backLabel?: string;
  onBack?: () => void;
  onOpenDatabase?: (databaseId: string) => void;
  onUpdate: (patch: Partial<ReusableRequirementItem>) => void;
  onSendToPrimaryChat: (message: PrimaryAgentChatMessage) => void;
}) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(requirement.title);
  const [editingGuidance, setEditingGuidance] = useState(defaultEditingGuidance);

  const extractedSkills = useMemo(
    () => extractReferencedSkillSlugs(requirement.guidanceMarkdown),
    [requirement.guidanceMarkdown],
  );

  return (
    <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-x-12 gap-y-10 px-4 py-8 md:px-8 lg:grid-cols-5">
      <div className="flex min-w-0 flex-col gap-6 lg:col-span-2">
        <div className="flex min-w-0 flex-col gap-1.5">
          {onBack ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="-ml-2 w-fit text-muted-foreground"
              onClick={onBack}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>{backLabel ?? "Back"}</span>
            </Button>
          ) : null}

          <div className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
            <ListChecks className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{requirement.key}</span>
          </div>

          {editingTitle ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (titleDraft.trim()) onUpdate({ title: titleDraft.trim() });
                setEditingTitle(false);
              }}
            >
              <Input
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
                aria-label="Requirement title"
                autoFocus
                className="text-base font-semibold md:text-lg"
              />
              <Button type="button" variant="ghost" size="sm" onClick={() => setEditingTitle(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm">
                Save
              </Button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => {
                setTitleDraft(requirement.title);
                setEditingTitle(true);
              }}
              className="-mx-1.5 flex w-fit max-w-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xl font-semibold hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="text-balance">{requirement.title}</span>
              <Pencil className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-60" aria-hidden="true" />
            </button>
          )}
        </div>

        <Field label="On database">
          <div className="flex flex-col gap-1 py-0.5">
            {onOpenDatabase ? (
              <button
                type="button"
                onClick={() => onOpenDatabase(requirement.databaseId)}
                className="flex w-fit items-center gap-2 text-sm font-medium hover:underline"
              >
                <Database className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span>{requirement.databaseName}</span>
                <span className="font-mono text-xs text-muted-foreground">{requirement.databasePath}</span>
              </button>
            ) : (
              <div className="flex items-center gap-2 text-sm font-medium">
                <Database className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span>{requirement.databaseName}</span>
                <span className="font-mono text-xs text-muted-foreground">{requirement.databasePath}</span>
              </div>
            )}
            <span className="text-xs text-muted-foreground">{requirement.attachmentModeLabel}</span>
          </div>
        </Field>

        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">Policy level</span>
          <SelectPopover
            aria-label="Requirement policy level"
            value={requirement.strength}
            onValueChange={(val) => onUpdate({ strength: val as RequirementStrength })}
            options={[
              { value: "required", label: "Required" },
              { value: "expected", label: "Expected (skippable with reason)" },
              { value: "optional", label: "Optional" },
            ]}
            className="h-8 w-auto px-3 py-1 text-sm"
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">Check kind</span>
          <span className="text-sm font-medium">{KIND_LABELS[requirement.kind]}</span>
        </div>

        {requirement.reviewerLabel ? (
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-muted-foreground">Reviewer</span>
            <span className="inline-flex items-center gap-1.5 text-sm font-medium">
              <UserCheck className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              <span>{requirement.reviewerLabel}</span>
            </span>
          </div>
        ) : null}

        {requirement.ownerResponsibilityTitle ? (
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-muted-foreground">Responsibility</span>
            <span className="text-sm font-medium">{requirement.ownerResponsibilityTitle}</span>
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">Coverage</span>
          <span className="text-sm tabular-nums text-muted-foreground">
            {requirement.metRecordCount} of {requirement.activeRecordCount} active records met
          </span>
        </div>

        {extractedSkills.length > 0 ? (
          <Field label="Skills">
            <div className="flex flex-wrap gap-1.5">
              {extractedSkills.map((slug) => (
                <SkillNameChip key={slug} slug={slug} />
              ))}
            </div>
          </Field>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-col gap-8 lg:col-span-3">
        <AskPrimaryAgentInput
          placeholder="Ask Maia to update this requirement’s rule, policy level, reviewer, or guidance…"
          ariaLabel="Ask Primary Agent to update this requirement"
          target={{
            targetBadge: `requirement:${requirement.id} · db:${requirement.databasePath}`,
            contextLines: [
              `target_type: requirement`,
              `requirement_id: ${requirement.id} (key: ${requirement.key})`,
              `title: "${requirement.title}"`,
              `database: ${requirement.databasePath} (id: ${requirement.databaseId})`,
              ...(requirement.ownerResponsibilityId
                ? [`responsibility: ${requirement.ownerResponsibilityTitle} (id: ${requirement.ownerResponsibilityId})`]
                : []),
              `policy_level: ${requirement.strength}`,
              `current_enforced_rule: ${requirement.humanRuleSummary}`,
            ],
          }}
          onSendToPrimaryChat={onSendToPrimaryChat}
        />

        <VisualRuleCard rule={requirement.structuredRule} title="Enforced rule" />

        <Field
          label="Guidance"
          action={
            editingGuidance ? null : (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                onClick={() => setEditingGuidance(true)}
              >
                <Pencil className="h-3 w-3" />
                Edit guidance
              </Button>
            )
          }
        >
          <ProductionMarkdownEditorSection
            value={requirement.guidanceMarkdown}
            ariaLabel="Requirement guidance Markdown body"
            saveLabel="Save guidance"
            editing={editingGuidance}
            onEditingChange={setEditingGuidance}
            onSave={(nextMarkdown) => onUpdate({ guidanceMarkdown: nextMarkdown })}
          />
        </Field>
      </div>
    </div>
  );
}

export interface RequirementPagePreviewProps {
  requirementId?: keyof typeof reusableRequirementsCatalog;
  defaultEditingGuidance?: boolean;
  shell?: boolean;
}

export function RequirementPagePreview({
  requirementId = "req-visuals-approved",
  defaultEditingGuidance = false,
  shell = true,
}: RequirementPagePreviewProps) {
  const [requirement, setRequirement] = useState<ReusableRequirementItem>(() =>
    structuredClone(
      reusableRequirementsCatalog[requirementId] ?? reusableRequirementsCatalog["req-visuals-approved"]!,
    ),
  );
  const [chatMessages, setChatMessages] = useState<PrimaryAgentChatMessage[]>([]);
  const [chatOpen, setChatOpen] = useState(false);

  const handleSendToPrimary = (msg: PrimaryAgentChatMessage) => {
    setChatMessages((current) => [...current, msg]);
  };

  const body = (
    <div className="flex flex-col">
      {chatMessages.length > 0 ? (
        <div className="mx-auto w-full max-w-6xl px-4 pt-6 md:px-8">
          <PrimaryAgentChatBanner
            latestMessage={chatMessages[chatMessages.length - 1] ?? null}
            onOpenChat={() => setChatOpen(true)}
            onDismiss={() => setChatMessages([])}
          />
        </div>
      ) : null}
      <RequirementPageBody
        requirement={requirement}
        defaultEditingGuidance={defaultEditingGuidance}
        onUpdate={(patch) => setRequirement((current) => ({ ...current, ...patch }))}
        onSendToPrimaryChat={handleSendToPrimary}
      />
      <PrimaryAgentChatDrawer
        open={chatOpen}
        onOpenChange={setChatOpen}
        messages={chatMessages}
        onSendFollowUp={(text) =>
          handleSendToPrimary({
            id: `chat-followup-${Date.now()}`,
            sentAt: "Just now",
            targetBadge: `requirement:${requirement.id}`,
            contextHeader: `target_type: requirement\nrequirement_id: ${requirement.id}\ndatabase: ${requirement.databasePath}`,
            userRequest: text,
            agentReply: "Updated the requirement condition and re-evaluated matching records.",
          })
        }
      />
    </div>
  );

  return (
    <DesignProposalAccess>
      {shell ? (
        <DesignPageShell
          title="Requirements"
          sidebar={<DesignSidebar recentTasks={recentTasks.map((item) => item.issue)} onNewTask={() => {}} />}
        >
          <FlyoutAppearanceProvider appearance="default">{body}</FlyoutAppearanceProvider>
        </DesignPageShell>
      ) : (
        <div className="min-h-dvh bg-background text-foreground">{body}</div>
      )}
    </DesignProposalAccess>
  );
}

const meta = {
  id: "design-requirement-page",
  title: "Design proposals/Pages/Requirements/Requirement page",
  component: RequirementPagePreview,
  excludeStories: ["RequirementPagePreview", "RequirementPageBody", "RequirementQuickPopover"],
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/requirements/req-visuals-approved"],
    docs: {
      description: {
        component:
          "Full-page Requirement view reached by hitting the full-screen icon on any Requirement popover (from a Responsibility, Database, or Record checklist). Left rail shows the requirement key, inline-editable title, dedicated On database row (name + path + attachment rule), policy level, check kind, reviewer, responsibility, coverage, and skills extracted from guidance. Right column pairs a structured visual Enforced Rule card (highlighting Records, Stages, Relations, and Fields with zero raw CEL) and Primary Agent (Maia) chat prompt with full MarkdownEditor guidance.",
      },
    },
    paperclip: {
      capabilities: [
        "records/record-documents-and-tasks",
        "records/schema-and-relations",
        "steering/approval-queue",
      ],
      home: "design-proposals",
      status: "proposed",
      exception:
        "Requested dedicated full-page Requirement editor view and Storybook suite before production implementation.",
      implementation: "prototype",
      boundary: "fixtures",
      notes:
        "Reuses DesignPageShell, DesignSidebar, MarkdownEditor, MarkdownBody, StatusGlyph, AgentAvatar, SelectPopover, Input, and Sheet. Enforced rules render as structured Record/Stage/Relation/Field visual tokens with zero raw CEL, guidance edits use Paperclip's production MarkdownEditor, and rule-edit prompts send exact requirement/database/responsibility IDs to Primary Agent chat.",
    },
  },
} satisfies Meta<typeof RequirementPagePreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const VisualAssetFanInRule: Story = {
  args: { requirementId: "req-visuals-approved" },
};

export const HumanReviewMarkdownInvalidation: Story = {
  args: { requirementId: "req-messaging-signoff" },
};

export const ExpectedDocumentationSkipRule: Story = {
  args: { requirementId: "req-launch-docs" },
};

export const AgentFactCheckSharedDatabase: Story = {
  args: { requirementId: "req-aeo-fact-check" },
};

export const EditingGuidanceInMarkdownEditor: Story = {
  args: {
    requirementId: "req-visuals-approved",
    defaultEditingGuidance: true,
  },
};

export const Light: Story = {
  args: { requirementId: "req-visuals-approved" },
  globals: { theme: "light" },
};

export const Phone: Story = {
  args: { requirementId: "req-messaging-signoff", shell: false },
  globals: { viewport: { value: "mobile1", isRotated: false } },
};

export const SendRuleChangeToPrimaryAgentJourney: Story = {
  args: { requirementId: "req-visuals-approved" },
  play: async ({ canvasElement, step }) => {
    const canvas = within(canvasElement);

    await step("Dedicated On database row and visual rule tokens render with zero raw CEL", async () => {
      await expect(await canvas.findByText("On database")).toBeVisible();
      await expect(canvas.getByText("marketing/deliverables")).toBeVisible();
      await expect(canvasElement.textContent).not.toContain("r.props.");
      await expect(canvasElement.textContent).not.toContain("rows.all(");
    });

    await step("Editing guidance mounts Paperclip's production MarkdownEditor", async () => {
      await userEvent.click(canvas.getByRole("button", { name: /Edit guidance/i }));
      const editor = await canvas.findByRole("textbox", {
        name: "Requirement guidance Markdown body",
      });
      await expect(editor).toBeVisible();
      await expect(canvasElement.querySelector(".paperclip-mdxeditor")).not.toBeNull();
      await userEvent.click(canvas.getByRole("button", { name: "Cancel" }));
    });

    await step("Asking Maia to adjust the requirement sends the request cleanly without exposing context clutter", async () => {
      await expect(canvasElement.textContent).not.toContain("Sends to Maia");
      const promptInput = canvas.getByRole("textbox", {
        name: "Ask Primary Agent to update this requirement",
      });
      await userEvent.type(promptInput, "Also allow SVG architecture diagrams in addition to PNG and MP4");
      await userEvent.click(canvas.getByRole("button", { name: /Send to Maia/i }));

      const receipt = await canvas.findByTestId("primary-agent-chat-receipt");
      await expect(receipt).toHaveTextContent("Sent to Maia:");
    });
  },
};

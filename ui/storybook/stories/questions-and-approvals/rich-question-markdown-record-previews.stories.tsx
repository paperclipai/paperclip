import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import type {
  PaperclipQuestionResponse,
  PaperclipQuestionSet,
} from "@paperclipai/adapter-utils";
import type { CompanyRecordDetail } from "@paperclipai/shared";
import { useOptionalCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { RecordLinkPreviewCard } from "@/components/MarkdownRecordLink";
import { QuestionForm, QuestionResponseSummary } from "@/components/task-chat/QuestionForm";
import { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { Button } from "@/components/ui/button";

const HERO_CARD_IMAGE = "/feed-images/records-wave1-hero.svg";
const SOCIAL_CLIP_IMAGE = "/feed-images/records-wave1-social.svg";

const nowIso = new Date(Date.now() - 25 * 60_000).toISOString();

const seededRecords: CompanyRecordDetail[] = [
  {
    id: "rec-wave1-blog",
    companyId: "company-storybook",
    databaseId: "db-deliverables",
    databasePath: "marketing/deliverables",
    title: "Wave 1 Launch Blog — Paperclip Records",
    properties: {
      status: "Review",
      channel: "Blog",
      wave: "Wave 1",
    },
    rawValues: {},
    recordKey: "wave1-launch-blog",
    naturalKeyHash: null,
    documentId: "doc-wave1-blog",
    body: "# Paperclip Records\n\nKeep durable business objects — campaigns, deliverables, candidates, and incidents — in structured trackers right next to your agent tasks. Every link renders a live hover preview with status, key properties, and page excerpts.",
    document: null,
    externalRef: null,
    generation: 4,
    position: 1,
    linkedIssues: [],
    attachments: [
      {
        id: "att-blog-hero",
        assetId: "asset-blog-hero",
        columnId: null,
        filename: "records-hero-16x9.png",
        contentType: "image/png",
        byteSize: 184_200,
        mediaKind: "image",
        contentPath: HERO_CARD_IMAGE,
        createdAt: nowIso,
      },
    ],
    createdByUserId: null,
    createdByAgentId: null,
    updatedByUserId: null,
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  },
  {
    id: "rec-wave1-thread",
    companyId: "company-storybook",
    databaseId: "db-deliverables",
    databasePath: "marketing/deliverables",
    title: "Wave 1 @paperclip X Launch Thread (6 posts)",
    properties: {
      status: "Review",
      channel: "X / Twitter",
      wave: "Wave 1",
    },
    rawValues: {},
    recordKey: "wave1-x-thread",
    naturalKeyHash: null,
    documentId: "doc-wave1-thread",
    body: "## Post 1\n\nAgents shouldn't lose track of campaigns, PRs, or customer requests in chat scrollback. Paperclip Records gives your AI company structured trackers with Row = Page Markdown docs and bidirectional relations.",
    document: null,
    externalRef: null,
    generation: 3,
    position: 2,
    linkedIssues: [],
    attachments: [],
    createdByUserId: null,
    createdByAgentId: null,
    updatedByUserId: null,
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  },
  {
    id: "rec-messaging-brief",
    companyId: "company-storybook",
    databaseId: "db-campaigns",
    databasePath: "marketing/campaigns",
    title: "Paperclip Records — Locked Messaging Brief",
    properties: {
      status: "Approved",
      tier: "Tier 1",
      owner_decision: "Locked",
    },
    rawValues: {},
    recordKey: "paperclip-records-brief",
    naturalKeyHash: null,
    documentId: "doc-brief",
    body: "Core promise: structured company trackers that agents and humans share as a single source of truth. Avoid generic database jargon; lead with concrete workflows.",
    document: null,
    externalRef: null,
    generation: 2,
    position: 1,
    linkedIssues: [],
    attachments: [],
    createdByUserId: null,
    createdByAgentId: null,
    updatedByUserId: null,
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  },
  {
    id: "rec-hero-asset",
    companyId: "company-storybook",
    databaseId: "db-assets",
    databasePath: "marketing/assets",
    title: "Hero Announcement Card (1920×1080)",
    properties: {
      status: "Approved",
      type: "Hero Header",
      wave: "Wave 1",
    },
    rawValues: {},
    recordKey: "records-hero-card",
    naturalKeyHash: null,
    documentId: "doc-hero",
    body: "Final approved 16:9 editorial hero graphic for launch blog and docs.",
    document: null,
    externalRef: null,
    generation: 1,
    position: 1,
    linkedIssues: [],
    attachments: [
      {
        id: "att-social-clip",
        assetId: "asset-social-clip",
        columnId: null,
        filename: "social-preview-card.png",
        contentType: "image/png",
        byteSize: 96_400,
        mediaKind: "image",
        contentPath: SOCIAL_CLIP_IMAGE,
        createdAt: nowIso,
      },
    ],
    createdByUserId: null,
    createdByAgentId: null,
    updatedByUserId: null,
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  },
];

const wave1CopyReviewQuestionSet: PaperclipQuestionSet = {
  schema: "paperclip.question_set.v1",
  title: "Wave 1 Copy & Visual Review",
  submitLabel: "Submit decision",
  description: [
    "All Wave 1 drafts are ready in Paperclip Records for PAP-10529 — hover any link to preview before deciding:",
    "- [Wave 1 Launch Blog](/PAP/records/item/rec-wave1-blog) · [X Launch Thread](/PAP/records/marketing/deliverables?record=rec-wave1-thread) · [Locked Messaging Brief](/PAP/records/item/rec-messaging-brief)",
    "",
    `![Wave 1 Hero Card](${HERO_CARD_IMAGE})`,
  ].join("\n"),
  questions: [
    {
      id: "wave1-approval",
      header: "Launch readiness",
      prompt: "Ready to lock **Wave 1 copy** and queue publication?",
      helpText:
        "Compare the [Launch Blog](/PAP/records/item/rec-wave1-blog) and [Hero Card asset](/PAP/records/item/rec-hero-asset) against the [Messaging Brief](/PAP/records/item/rec-messaging-brief). Clicking a link or thumbnail previews it without selecting an option.",
      answerMode: "single_select",
      required: true,
      options: [
        {
          id: "approve-all",
          label: "Approve [Launch Blog](/PAP/records/item/rec-wave1-blog) & [X Thread](/PAP/records/item/rec-wave1-thread) (`Wave 1`)",
          description:
            "Moves both deliverables to **Approved** and prepares scheduled publications using the approved hero visual.",
          recommended: true,
        },
        {
          id: "approve-blog-revise-thread",
          label: "Approve blog only — tighten [X Launch Thread](/PAP/records/item/rec-wave1-thread)",
          description:
            "Locks the blog draft and reopens the social thread for one more pass on Post 1's hook.",
        },
        {
          id: "swap-visual",
          label: "Hold — swap hero visual to [Social Preview Card](/PAP/records/item/rec-hero-asset)",
          description: `Preview of alternate card:\n\n![Alternate social preview](${SOCIAL_CLIP_IMAGE})`,
        },
      ],
      customAnswer: {
        enabled: true,
        label: "Other — leave specific copy notes",
        placeholder: "Call out any lines or links to revise…",
      },
    },
  ],
};

function SeedRecordsCache({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const company = useOptionalCompany();
  const companyId = company?.selectedCompanyId ?? "company-storybook";

  useEffect(() => {
    for (const record of seededRecords) {
      queryClient.setQueryData(queryKeys.records.detail(companyId, record.id), record);
      queryClient.setQueryData(
        queryKeys.records.detail("company-storybook", record.id),
        record,
      );
    }
  }, [companyId, queryClient]);

  return <>{children}</>;
}

function Wave1CopyReviewStory() {
  const [response, setResponse] = useState<PaperclipQuestionResponse | null>(null);
  const [open, setOpen] = useState(true);
  const [reset, setReset] = useState(0);

  return (
    <SeedRecordsCache>
      <div className="mx-auto max-w-2xl space-y-4 pb-44">
        {response ? (
          <div role="status" className="space-y-3 rounded-md border border-border bg-card p-4">
            <p className="text-sm font-medium">Decision recorded</p>
            <QuestionResponseSummary
              questionSet={wave1CopyReviewQuestionSet}
              response={response}
            />
          </div>
        ) : null}
        <TaskChatComposer
          onAdd={() => {}}
          workMode="standard"
          takeover={
            open
              ? {
                  id: `wave1-review-${reset}`,
                  label: wave1CopyReviewQuestionSet.title!,
                  pendingCount: 1,
                  inlineSkip: true,
                  content: (
                    <QuestionForm
                      key={reset}
                      id="wave1-copy-review"
                      questionSet={wave1CopyReviewQuestionSet}
                      onSubmit={(next) => {
                        setResponse(next);
                        setOpen(false);
                      }}
                    />
                  ),
                  onDismiss: () => setOpen(false),
                  onSkip: () => setOpen(false),
                }
              : null
          }
        />
        {!open ? (
          <Button
            variant="outline"
            onClick={() => {
              setResponse(null);
              setReset((value) => value + 1);
              setOpen(true);
            }}
          >
            Reopen Wave 1 review card
          </Button>
        ) : null}
      </div>
    </SeedRecordsCache>
  );
}

function RecordLinkPreviewStatesGallery() {
  return (
    <div className="mx-auto grid max-w-4xl grid-cols-1 gap-6 md:grid-cols-2">
      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Deliverable record (status + chips + body excerpt + thumbnail)
        </p>
        <div className="link-preview-card">
          <RecordLinkPreviewCard record={seededRecords[0]} />
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Visual asset record (thumbnail + metadata)
        </p>
        <div className="link-preview-card">
          <RecordLinkPreviewCard record={seededRecords[3]} />
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Loading state (lazy hover fetch)
        </p>
        <div className="link-preview-card">
          <RecordLinkPreviewCard loading databasePath="marketing/deliverables" />
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Unavailable / restricted (403/404 fail-closed)
        </p>
        <div className="link-preview-card">
          <RecordLinkPreviewCard unavailable databasePath="private/finance" />
        </div>
      </div>
    </div>
  );
}

const meta = {
  id: "rich-question-markdown-record-previews",
  title: "Tasks and conversations/Questions and approvals/Composer/Rich Markdown and Record previews",
  component: Wave1CopyReviewStory,
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Question cards with rich Markdown links, inline image thumbnails, issue refs, and Paperclip Record hover preview cards.",
      },
    },
    paperclip: {
      capabilities: ["questions-and-approvals/questions"],
      implementation: "production",
      boundary: "fixtures",
    },
  },
} satisfies Meta<typeof Wave1CopyReviewStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Wave1CopyReviewQuestion: Story = {};

export const RecordLinkPreviewStates: Story = {
  render: () => <RecordLinkPreviewStatesGallery />,
};

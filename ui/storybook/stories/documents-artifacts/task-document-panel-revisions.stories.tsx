import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { ActivityEvent, DocumentRevision, IssueDocument } from "@paperclipai/shared";
import { TaskDocumentPanel } from "@/components/task-side-panel/TaskDocumentPanel";
import { ArtifactRow, subjectFromDocumentSummary } from "@/components/artifacts/v1";
import { buildDocumentThreadEntries } from "@/components/task-chat/document-revision-items";
import { storybookIssues } from "../../fixtures/paperclipData";
import { prepareFixtureApi } from "../../support/capability-gaps/api";

const issue = storybookIssues[0];

const rev1: DocumentRevision = {
  id: "rev-teams-1",
  companyId: issue.companyId,
  documentId: "doc-teams-1",
  issueId: issue.id,
  key: "teams-design-v1",
  revisionNumber: 1,
  title: "Teams Feature — Design Specification (v1 — Initial)",
  format: "markdown",
  body: [
    "# Teams Feature — Design Specification (v1 — Initial)",
    "",
    "Initial architectural exploration for team-scoped security boundaries across projects, connectors, and low-trust pods.",
    "",
    "## Open Design Questions",
    "- Should `low_trust_review` agents be restricted to a single team?",
    "- How should company owners request break-glass visibility?",
    "- Which UI surfaces belong in the private Paperclip Cloud plugin?",
  ].join("\n"),
  changeSummary: "Initial architecture exploration",
  createdByAgentId: "agent-architect",
  createdByUserId: null,
  createdAt: new Date("2026-12-23T16:09:03.000Z"),
};

const rev2: DocumentRevision = {
  id: "rev-teams-2",
  companyId: issue.companyId,
  documentId: "doc-teams-1",
  issueId: issue.id,
  key: "teams-design-v1",
  revisionNumber: 2,
  title: "Teams Feature — Architectural Design Specification (v2 — Aligned)",
  format: "markdown",
  body: [
    "# Teams Feature — Architectural Design Specification (v2 — Aligned)",
    "",
    "Aligned architecture locking single-team containment for `low_trust_review` agents, audited break-glass reads, and the Core ↔ Cloud plugin boundary.",
    "",
    "## Locked Decisions",
    "1. **Teams vs. Containment:** Orthogonal granting and quarantine factors.",
    "2. **Single-Team Rule:** Quarantined agents belong to at most one team.",
    "3. **Plugin Boundary:** Core enforces all policies; Cloud plugin owns configuration UI.",
  ].join("\n"),
  changeSummary: "Locked architecture decisions after design review",
  createdByAgentId: "agent-architect",
  createdByUserId: null,
  createdAt: new Date("2026-12-23T16:43:52.000Z"),
};

const currentDoc: IssueDocument = {
  id: "doc-teams-1",
  companyId: issue.companyId,
  issueId: issue.id,
  key: "teams-design-v1",
  title: rev2.title,
  format: "markdown",
  body: rev2.body,
  latestRevisionId: rev2.id,
  latestRevisionNumber: 2,
  createdByAgentId: "agent-architect",
  createdByUserId: null,
  updatedByAgentId: "agent-architect",
  updatedByUserId: null,
  lockedAt: null,
  lockedByAgentId: null,
  lockedByUserId: null,
  sourceTrust: null,
  createdAt: rev1.createdAt,
  updatedAt: rev2.createdAt,
};

const agentMap = new Map([
  ["agent-architect", { id: "agent-architect", name: "Architect", icon: "sparkles" }],
]);

const meta = {
  id: "feature-task-document-panel-revisions",
  title:
    "Tasks and conversations/Documents, attachments, and work products/Task document panel revisions",
  component: TaskDocumentPanel,
  args: {
    companyId: issue.companyId,
    issueId: issue.id,
    documentKey: "teams-design-v1",
    agentMap,
  },
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["documents-artifacts/documents"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "TaskDocumentPanel revision history dropdown, historical revision preview/restore banner, and per-revision chat thread cards.",
    },
  },
  beforeEach: () => {
    let doc = { ...currentDoc };
    const revisions = [rev2, rev1];
    return prepareFixtureApi([
      {
        path: `/api/issues/${issue.id}/documents/${doc.key}`,
        method: "GET",
        read: () => doc,
      },
      {
        path: `/api/issues/${issue.id}/documents/${doc.key}`,
        method: "PUT",
        read: ({ body }: { body?: unknown }) => {
          const payload = (typeof body === "object" && body !== null ? body : {}) as {
            title?: string | null;
            body?: string;
            format?: string;
          };
          const nextRevNum = doc.latestRevisionNumber + 1;
          const nextRevId = `rev-teams-${nextRevNum}`;
          doc = {
            ...doc,
            title: payload.title !== undefined ? payload.title : doc.title,
            body: typeof payload.body === "string" ? payload.body : doc.body,
            format: payload.format === "markdown" ? payload.format : doc.format,
            latestRevisionId: nextRevId,
            latestRevisionNumber: nextRevNum,
            updatedAt: new Date(),
          };
          revisions.unshift({
            ...rev2,
            id: nextRevId,
            revisionNumber: nextRevNum,
            title: doc.title,
            body: doc.body,
            createdAt: doc.updatedAt,
          });
          return doc;
        },
      },
      {
        path: `/api/issues/${issue.id}/documents/${doc.key}/revisions`,
        read: () => revisions,
      },
      {
        path: `/api/issues/${issue.id}/documents/${doc.key}/revisions/${rev1.id}`,
        read: () => ({
          ...rev1,
          latestRevisionId: doc.latestRevisionId,
          latestRevisionNumber: doc.latestRevisionNumber,
          isLatest: false,
        }),
      },
      {
        path: `/api/issues/${issue.id}/documents/${doc.key}/revisions/${rev1.id}/restore`,
        method: "POST",
        read: () => {
          doc = {
            ...doc,
            title: rev1.title,
            body: rev1.body,
            latestRevisionId: "rev-teams-3",
            latestRevisionNumber: 3,
          };
          return doc;
        },
      },
      {
        path: `/api/issues/${issue.id}/documents/${doc.key}/annotations`,
        read: () => [],
      },
    ]).cleanup;
  },
} satisfies Meta<typeof TaskDocumentPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ViewingMode: Story = {
  decorators: [
    (Story) => (
      <div className="mx-auto max-w-2xl rounded-lg border border-border bg-background p-6">
        <Story />
      </div>
    ),
  ],
};

export const ModeDropdownOpen: Story = {
  decorators: [
    (Story) => (
      <div className="mx-auto max-w-2xl rounded-lg border border-border bg-background p-6">
        <Story />
      </div>
    ),
  ],
  play: async ({ canvasElement }) => {
    const trigger = await within(canvasElement).findByTestId("document-mode-trigger");
    await userEvent.click(trigger);
    await expect(await within(document.body).findByTestId("document-mode-option-editing")).toBeTruthy();
  },
};

export const EditingMode: Story = {
  decorators: [
    (Story) => (
      <div className="mx-auto max-w-2xl rounded-lg border border-border bg-background p-6">
        <Story />
      </div>
    ),
  ],
  play: async ({ canvasElement }) => {
    const trigger = await within(canvasElement).findByTestId("document-mode-trigger");
    await userEvent.click(trigger);
    const editingOption = await within(document.body).findByTestId("document-mode-option-editing");
    await userEvent.click(editingOption);
    await expect(trigger.getAttribute("data-mode")).toBe("editing");
  },
};

export const HeaderRevisionMenuOpen: Story = {
  decorators: [
    (Story) => (
      <div className="mx-auto max-w-2xl rounded-lg border border-border bg-background p-6">
        <Story />
      </div>
    ),
  ],
  play: async ({ canvasElement }) => {
    const trigger = await within(canvasElement).findByTestId("document-revision-trigger");
    await userEvent.click(trigger);
    await expect(await within(document.body).findByText("Revision history")).toBeTruthy();
  },
};

export const HistoricalRevisionPreview: Story = {
  args: {
    revisionNumber: 1,
  },
  decorators: [
    (Story) => (
      <div className="mx-auto max-w-2xl rounded-lg border border-border bg-background p-6">
        <Story />
      </div>
    ),
  ],
  play: async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByTestId("document-historical-preview-banner"),
    ).toBeTruthy();
  },
};

export const ChatThreadRevisionCards: Story = {
  render: () => {
    const events: ActivityEvent[] = [
      {
        id: "evt-1",
        companyId: issue.companyId,
        actorType: "agent",
        actorId: "agent-architect",
        action: "issue.document_created",
        entityType: "issue",
        entityId: issue.id,
        agentId: "agent-architect",
        runId: "run-1",
        details: {
          key: "teams-design-v1",
          documentId: currentDoc.id,
          title: rev1.title,
          revisionId: rev1.id,
          revisionNumber: 1,
        },
        createdAt: rev1.createdAt,
      },
      {
        id: "evt-2",
        companyId: issue.companyId,
        actorType: "agent",
        actorId: "agent-architect",
        action: "issue.document_updated",
        entityType: "issue",
        entityId: issue.id,
        agentId: "agent-architect",
        runId: "run-2",
        details: {
          key: "teams-design-v1",
          documentId: currentDoc.id,
          title: rev2.title,
          revisionId: rev2.id,
          revisionNumber: 2,
        },
        createdAt: rev2.createdAt,
      },
    ];
    const entries = buildDocumentThreadEntries([currentDoc], events);
    return (
      <div className="mx-auto max-w-xl space-y-6 rounded-lg border border-border bg-background p-6">
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">
            Turn 1 — Agent wrote initial design specification
          </p>
          <ArtifactRow
            subject={{
              ...subjectFromDocumentSummary(entries[0]!.item.document!),
              sizeLabel: `Rev ${entries[0]!.item.document!.latestRevisionNumber}`,
            }}
            href={entries[0]!.item.href ?? undefined}
          />
          <p className="font-mono text-xs text-muted-foreground">
            Link target: {entries[0]!.item.href}
          </p>
        </div>
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">
            Turn 2 — Agent revised the same document key
          </p>
          <ArtifactRow
            subject={{
              ...subjectFromDocumentSummary(entries[1]!.item.document!),
              sizeLabel: `Rev ${entries[1]!.item.document!.latestRevisionNumber}`,
            }}
            href={entries[1]!.item.href ?? undefined}
          />
          <p className="font-mono text-xs text-muted-foreground">
            Link target: {entries[1]!.item.href}
          </p>
        </div>
      </div>
    );
  },
};

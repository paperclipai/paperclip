import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ReactNode } from "react";
import { Box, X } from "lucide-react";
import type { CompanyArtifact, IssueDocument } from "@paperclipai/shared";
import { ChatArtifactsPanel, type ChatArtifactsPanelFixture } from "@/components/chat/ChatArtifactsPanel";
import capBlack from "../../support/artifact-directions/assets/cap-shot-black.svg";
import capForest from "../../support/artifact-directions/assets/cap-shot-forest.svg";
import contactSheet from "../../support/artifact-directions/assets/contact-sheet-interface-craft.svg";

const SAMPLE_DOC_BODY = `# Launch Rollout Plan

## Goals

- Unify the chat right-panel **Artifacts** tab with the company \`/artifacts\` library experience.
- Keep all browsing, filtering, task-stack drill-down, and document reading inline inside the tab with clickable breadcrumbs.
- Never hijack the screen with a modal gallery overlay when opening a document.

## Rollout Checklist

1. **Shared V1 components**: Reuse \`ArtifactsToolbar\`, \`ArtifactsV1Filters\`, \`ArtifactLayoutToggle\`, \`ArtifactTileGrid\`, \`ArtifactStackTile\`, \`ArtifactSingleTile\`, and \`ArtifactsListView\`.
2. **Panel-responsive grid**: Scale tile columns cleanly via \`data-artifact-surface="panel"\` across narrow (\`420px\`) and wide (\`760px\`) right panels.
3. **Inline viewers**: Render documents via \`TaskDocumentPanel\`, text/code via \`TextAttachmentPreview\`, and media/PRs/files cleanly in-tab.

> Breadcrumb navigation lets operators jump from **Artifacts › PAP-16080 › Launch Rollout Plan** back to the task stack or root browser in one click.
`;

const SAMPLE_PLAN_DOC: IssueDocument = {
  id: "doc-plan-1",
  companyId: "company-demo",
  issueId: "issue-16080",
  key: "plan",
  title: "Launch Rollout Plan",
  format: "markdown",
  body: SAMPLE_DOC_BODY,
  latestRevisionId: "rev-3",
  latestRevisionNumber: 3,
  createdByAgentId: "agent-codex",
  createdByUserId: null,
  updatedByAgentId: "agent-codex",
  updatedByUserId: null,
  lockedAt: null,
  lockedByAgentId: null,
  lockedByUserId: null,
  createdAt: new Date("2026-12-30T10:00:00.000Z"),
  updatedAt: new Date("2026-12-31T15:30:00.000Z"),
};

const SAMPLE_SPEC_DOC: IssueDocument = {
  id: "doc-spec-2",
  companyId: "company-demo",
  issueId: "issue-16154",
  key: "spec",
  title: "Right-Panel UX Spec",
  format: "markdown",
  body: "# Right-Panel UX Spec\n\nResponsive column counts and inline breadcrumb navigation for the chat right panel.",
  latestRevisionId: "rev-1",
  latestRevisionNumber: 1,
  createdByAgentId: "agent-codex",
  createdByUserId: null,
  updatedByAgentId: "agent-codex",
  updatedByUserId: null,
  lockedAt: null,
  lockedByAgentId: null,
  lockedByUserId: null,
  createdAt: new Date("2026-12-31T09:00:00.000Z"),
  updatedAt: new Date("2026-12-31T14:20:00.000Z"),
};

const ARTIFACT_DOC_PLAN: CompanyArtifact = {
  id: "doc-plan-1",
  source: "document",
  mediaKind: "document",
  title: "Launch Rollout Plan",
  previewText:
    "Unify the chat right-panel Artifacts tab with the company /artifacts library experience. Keep all browsing, filtering, task-stack drill-down, and document reading inline inside the tab.",
  contentType: "text/markdown",
  contentPath: null,
  openPath: null,
  downloadPath: null,
  issue: { id: "issue-16080", identifier: "PAP-16080", title: "Launch readiness & brand deck" },
  project: { id: "proj-1", name: "Paperclip App" },
  createdByAgent: { id: "agent-codex", name: "Codex" },
  updatedAt: "2026-12-31T15:30:00.000Z",
  href: "/issues/PAP-16080#document-plan",
};

const ARTIFACT_IMG_FOREST: CompanyArtifact = {
  id: "img-forest",
  source: "attachment",
  mediaKind: "image",
  title: "cap-forest-hero.jpg",
  previewText: null,
  contentType: "image/jpeg",
  contentPath: capForest,
  openPath: capForest,
  downloadPath: capForest,
  issue: { id: "issue-16080", identifier: "PAP-16080", title: "Launch readiness & brand deck" },
  project: { id: "proj-1", name: "Paperclip App" },
  createdByAgent: { id: "agent-codex", name: "Codex" },
  updatedAt: "2026-12-31T15:10:00.000Z",
  href: "/issues/PAP-16080#attachment-img-forest",
};

const ARTIFACT_IMG_CONTACT: CompanyArtifact = {
  id: "img-contact",
  source: "attachment",
  mediaKind: "image",
  title: "contact-sheet-interface-craft.png",
  previewText: null,
  contentType: "image/png",
  contentPath: contactSheet,
  openPath: contactSheet,
  downloadPath: contactSheet,
  issue: { id: "issue-16080", identifier: "PAP-16080", title: "Launch readiness & brand deck" },
  project: { id: "proj-1", name: "Paperclip App" },
  createdByAgent: { id: "agent-codex", name: "Codex" },
  updatedAt: "2026-12-31T14:45:00.000Z",
  href: "/issues/PAP-16080#attachment-img-contact",
};

const ARTIFACT_PR: CompanyArtifact = {
  id: "pr-412",
  source: "work_product",
  mediaKind: "pull_request",
  title: "PR #412: Redesign chat right-panel Artifacts tab",
  status: "open",
  url: "https://github.com/paperclipai/paperclip/pull/412",
  previewText:
    "Reuses /artifacts V1 components inside the chat right-panel Artifacts tab with container-aware tile sizing and inline breadcrumb navigation.",
  contentType: null,
  contentPath: null,
  openPath: "https://github.com/paperclipai/paperclip/pull/412",
  downloadPath: null,
  issue: { id: "issue-16154", identifier: "PAP-16154", title: "Redesign chat Artifacts tab" },
  project: { id: "proj-1", name: "Paperclip App" },
  createdByAgent: { id: "agent-codex", name: "Codex" },
  updatedAt: "2026-12-31T16:05:00.000Z",
  href: "/issues/PAP-16154#work-product-pr-412",
};

const ARTIFACT_DOC_SPEC: CompanyArtifact = {
  id: "doc-spec-2",
  source: "document",
  mediaKind: "document",
  title: "Right-Panel UX Spec",
  previewText: "Responsive column counts and inline breadcrumb navigation for the chat right panel.",
  contentType: "text/markdown",
  contentPath: null,
  openPath: null,
  downloadPath: null,
  issue: { id: "issue-16154", identifier: "PAP-16154", title: "Redesign chat Artifacts tab" },
  project: { id: "proj-1", name: "Paperclip App" },
  createdByAgent: { id: "agent-codex", name: "Codex" },
  updatedAt: "2026-12-31T14:20:00.000Z",
  href: "/issues/PAP-16154#document-spec",
};

const ARTIFACT_IMG_BLACK: CompanyArtifact = {
  id: "img-black",
  source: "attachment",
  mediaKind: "image",
  title: "cap-black-portrait.jpg",
  previewText: null,
  contentType: "image/jpeg",
  contentPath: capBlack,
  openPath: capBlack,
  downloadPath: capBlack,
  issue: { id: "issue-16110", identifier: "PAP-16110", title: "Storefront studio photography" },
  project: { id: "proj-1", name: "Paperclip App" },
  createdByAgent: { id: "agent-codex", name: "Codex" },
  updatedAt: "2026-12-31T12:15:00.000Z",
  href: "/issues/PAP-16110#attachment-img-black",
};

const ARTIFACT_PDF: CompanyArtifact = {
  id: "file-deck-pdf",
  source: "attachment",
  mediaKind: "file",
  title: "acmehats-brand-deck.pdf",
  previewText: null,
  contentType: "application/pdf",
  contentPath: null,
  openPath: "/files/acmehats-brand-deck.pdf",
  downloadPath: "/files/acmehats-brand-deck.pdf?download=1",
  issue: { id: "issue-16080", identifier: "PAP-16080", title: "Launch readiness & brand deck" },
  project: { id: "proj-1", name: "Paperclip App" },
  createdByAgent: { id: "agent-codex", name: "Codex" },
  updatedAt: "2026-12-31T11:30:00.000Z",
  href: "/issues/PAP-16080#attachment-file-deck-pdf",
};

const ARTIFACT_PREVIEW: CompanyArtifact = {
  id: "preview-storybook",
  source: "work_product",
  mediaKind: "preview",
  title: "Storybook preview — PAP-16154",
  status: "active",
  url: "https://storybook.paperclip.ing/pap-16154",
  previewText: "Live Storybook deployment for visual review of the redesigned chat Artifacts tab.",
  contentType: null,
  contentPath: null,
  openPath: "https://storybook.paperclip.ing/pap-16154",
  downloadPath: null,
  issue: { id: "issue-16154", identifier: "PAP-16154", title: "Redesign chat Artifacts tab" },
  project: { id: "proj-1", name: "Paperclip App" },
  createdByAgent: { id: "agent-codex", name: "Codex" },
  updatedAt: "2026-12-31T16:15:00.000Z",
  href: "/issues/PAP-16154#work-product-preview-storybook",
};

const ALL_ARTIFACTS: CompanyArtifact[] = [
  ARTIFACT_PREVIEW,
  ARTIFACT_PR,
  ARTIFACT_DOC_PLAN,
  ARTIFACT_IMG_FOREST,
  ARTIFACT_IMG_CONTACT,
  ARTIFACT_DOC_SPEC,
  ARTIFACT_IMG_BLACK,
  ARTIFACT_PDF,
];

const BASE_FIXTURE: ChatArtifactsPanelFixture = {
  artifacts: ALL_ARTIFACTS,
  documentsByKey: {
    plan: SAMPLE_PLAN_DOC,
    spec: SAMPLE_SPEC_DOC,
  },
};

function RightPanelFrame({
  width,
  height = 760,
  children,
}: {
  width: number;
  height?: number;
  children: ReactNode;
}) {
  return (
    <div className="min-h-screen bg-muted/30 p-6 text-foreground">
      <div
        className="mx-auto flex flex-col overflow-hidden rounded-xl border border-border bg-background shadow-sm"
        style={{ width, height }}
      >
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-3">
          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-foreground">
              <Box className="size-3.5 text-muted-foreground" aria-hidden />
              Artifacts
            </span>
          </div>
          <span className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground">
            <X className="size-3.5" aria-hidden />
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
      </div>
    </div>
  );
}

const meta = {
  id: "documents-artifacts-chat-artifacts-panel",
  title: "Tasks and conversations/Documents, attachments, and work products/Chat right-panel Artifacts tab",
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Redesigned chat right-panel Artifacts tab matching /artifacts with responsive panel tile sizing, filtering, layout toggles, task stack drill-down, and inline document/media/PR viewing with breadcrumbs.",
      },
    },
    paperclip: {
      capabilities: ["documents-artifacts/library", "documents-artifacts/work-products", "documents-artifacts/attachments"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Mounts the production ChatArtifactsPanel with deterministic fixture data across narrow and wide panel widths, list/filtered views, task stack drill-down, inline document/image/PR views, and empty state.",
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const DefaultNarrow: Story = {
  name: "Default grid (narrow panel)",
  render: () => (
    <RightPanelFrame width={440}>
      <ChatArtifactsPanel companyId="company-demo" agentId="agent-codex" fixture={BASE_FIXTURE} />
    </RightPanelFrame>
  ),
};

export const DefaultWide: Story = {
  name: "Default grid (wide panel)",
  render: () => (
    <RightPanelFrame width={760}>
      <ChatArtifactsPanel companyId="company-demo" agentId="agent-codex" fixture={BASE_FIXTURE} />
    </RightPanelFrame>
  ),
};

export const ListView: Story = {
  name: "List view",
  render: () => (
    <RightPanelFrame width={480}>
      <ChatArtifactsPanel
        companyId="company-demo"
        agentId="agent-codex"
        fixture={{ ...BASE_FIXTURE, initialLayout: "list" }}
      />
    </RightPanelFrame>
  ),
};

export const FilteredDocuments: Story = {
  name: "Filtered view (Documents, compact grid)",
  render: () => (
    <RightPanelFrame width={480}>
      <ChatArtifactsPanel
        companyId="company-demo"
        agentId="agent-codex"
        fixture={{ ...BASE_FIXTURE, initialView: "document", initialLayout: "compact" }}
      />
    </RightPanelFrame>
  ),
};

export const DrilledInTaskGroup: Story = {
  name: "Drilled-in task group with breadcrumbs",
  render: () => (
    <RightPanelFrame width={520}>
      <ChatArtifactsPanel
        companyId="company-demo"
        agentId="agent-codex"
        fixture={{
          ...BASE_FIXTURE,
          initialSelectedGroup: {
            issueId: "issue-16080",
            identifier: "PAP-16080",
            title: "Launch readiness & brand deck",
          },
        }}
      />
    </RightPanelFrame>
  ),
};

export const InlineDocumentDetail: Story = {
  name: "Inline document detail with breadcrumbs",
  render: () => (
    <RightPanelFrame width={560}>
      <ChatArtifactsPanel
        companyId="company-demo"
        agentId="agent-codex"
        onOpenDocumentInTab={() => {}}
        fixture={{
          ...BASE_FIXTURE,
          initialSelectedGroup: {
            issueId: "issue-16080",
            identifier: "PAP-16080",
            title: "Launch readiness & brand deck",
          },
          initialSelectedArtifact: ARTIFACT_DOC_PLAN,
        }}
      />
    </RightPanelFrame>
  ),
};

export const InlineImageDetail: Story = {
  name: "Inline image detail with breadcrumbs",
  render: () => (
    <RightPanelFrame width={520}>
      <ChatArtifactsPanel
        companyId="company-demo"
        agentId="agent-codex"
        fixture={{
          ...BASE_FIXTURE,
          initialSelectedGroup: {
            issueId: "issue-16080",
            identifier: "PAP-16080",
            title: "Launch readiness & brand deck",
          },
          initialSelectedArtifact: ARTIFACT_IMG_FOREST,
        }}
      />
    </RightPanelFrame>
  ),
};

export const InlinePullRequestDetail: Story = {
  name: "Inline pull request detail with breadcrumbs",
  render: () => (
    <RightPanelFrame width={520}>
      <ChatArtifactsPanel
        companyId="company-demo"
        agentId="agent-codex"
        fixture={{
          ...BASE_FIXTURE,
          initialSelectedGroup: {
            issueId: "issue-16154",
            identifier: "PAP-16154",
            title: "Redesign chat Artifacts tab",
          },
          initialSelectedArtifact: ARTIFACT_PR,
        }}
      />
    </RightPanelFrame>
  ),
};

export const EmptyState: Story = {
  name: "Empty state",
  render: () => (
    <RightPanelFrame width={440} height={600}>
      <ChatArtifactsPanel
        companyId="company-demo"
        agentId="agent-codex"
        fixture={{ artifacts: [] }}
      />
    </RightPanelFrame>
  ),
};

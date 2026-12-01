import type { Meta, StoryObj } from "@storybook/react-vite";
import type { LinearBridgeSyncSummary, LinearProjectLink, LinearProjectOption } from "@paperclipai/shared";
import {
  LinearIssueChip,
  LinearProjectSettingsPanel,
  LinearProjectStatusBar,
} from "@/components/LinearBridge";

// The Linear project bridge: a project linked by hand to one Linear project,
// its sync line on the project page, the link settings in Configuration, and
// the ORG id chip on a linked task. All data is invented.

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const LINK: LinearProjectLink = {
  projectId: "project-falcon",
  linearProjectId: "lin-project-falcon",
  linearProjectName: "Falcon",
  linearProjectUrl: "https://linear.app/acme/project/falcon-0a1b2c3d4e5f",
  linearTeamId: "lin-team-acme",
  linearTeamKey: "ACME",
  linkedAt: minutesAgo(60 * 24),
  lastSyncAt: minutesAgo(3),
  lastSyncStatus: "ok",
  lastSyncErrors: [],
  lastSyncSummary: null,
};

const SYNCED: LinearBridgeSyncSummary = {
  dryRun: false, create: 2, match: 0, update: 3, createInLinear: 1, conflicts: 1, commentsFromLinear: 4, commentsToLinear: 2,
  skipped: 0, unchanged: 31, errors: [], samples: { create: ["ACME-412", "ACME-413"], match: [], update: ["ACME-388"], createInLinear: ["VET-901"] },
};

const DRY_RUN: LinearBridgeSyncSummary = {
  dryRun: true, create: 27, match: 4, update: 0, createInLinear: 0, conflicts: 0, commentsFromLinear: 0, commentsToLinear: 0,
  skipped: 6, unchanged: 0, errors: [],
  samples: {
    create: ["ACME-301", "ACME-302", "ACME-305", "ACME-310", "ACME-311"],
    match: ["ACME-288 = VET-612", "ACME-290 = VET-640", "ACME-297 = VET-655", "ACME-299 = VET-701"],
    update: [],
    createInLinear: [],
  },
};

const OPTIONS: LinearProjectOption[] = [
  { id: "lin-project-falcon", name: "Falcon", url: LINK.linearProjectUrl, teams: [{ id: "lin-team-acme", key: "ACME", name: "Acme" }] },
  { id: "lin-project-harbor", name: "Harbor", url: null, teams: [{ id: "t-ops", key: "OPS", name: "Ops" }, { id: "t-acme", key: "ACME", name: "Acme" }] },
  { id: "lin-project-meadow", name: "Meadow", url: null, teams: [{ id: "t-acme", key: "ACME", name: "Acme" }] },
];

function ProjectPageHeader({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 p-6">
      <h1 className="text-2xl font-semibold text-foreground">Falcon</h1>
      {children}
      <div className="border-t border-border pt-4 text-sm text-muted-foreground">Tasks · Configuration · Budget</div>
    </div>
  );
}

function TaskHeader() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 p-6">
      <div className="flex items-baseline gap-2">
        <h2 className="text-xl font-semibold text-foreground">Checkout flow drops the promo code</h2>
        <span className="font-mono text-sm text-muted-foreground">VET-655</span>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">In review</span>
        <LinearIssueChip identifier="ACME-297" url="https://linear.app/acme/issue/ACME-297/checkout-flow-drops-the-promo-code" />
      </div>
    </div>
  );
}

const meta = {
  id: "projects-linear-project-bridge",
  title: "Projects and execution/Projects and repositories/Linear project bridge",
  component: LinearProjectSettingsPanel,
  tags: ["!autodocs"],
  parameters: {
    layout: "fullscreen",
    docs: { description: { component: "A Paperclip project linked by hand to one Linear project. Linear is the record: its issues become tasks here, and status, comments, title and description edits go back. Shows the sync line on the project page, the link settings with a dry run, and the ORG id chip on a linked task." } },
    paperclip: {
      "capabilities": [
        "projects/defaults",
        "projects/task-context"
      ],
      "status": "current",
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Production LinearBridge components with fixture props; no Linear or server calls."
    },
  },
  args: { link: null },
} satisfies Meta<typeof LinearProjectSettingsPanel>;
export default meta;
type Story = StoryObj<typeof meta>;

export const ProjectPageLinked: Story = {
  name: "01 · Project page · linked and synced",
  render: () => (
    <ProjectPageHeader>
      <LinearProjectStatusBar link={LINK} onSyncNow={() => {}} result={SYNCED} />
    </ProjectPageHeader>
  ),
};

export const ProjectPageSyncErrors: Story = {
  name: "02 · Project page · last sync had errors",
  render: () => (
    <ProjectPageHeader>
      <LinearProjectStatusBar
        link={{
          ...LINK,
          lastSyncAt: minutesAgo(4),
          lastSyncStatus: "partial",
          lastSyncErrors: [
            "ACME-318: Issue is blocked by unresolved blockers",
            "VET-902: Linear request failed: Entity not found",
            "ACME-320: Linear request failed: rate limited",
            "ACME-321: Linear request failed: rate limited",
          ],
        }}
        onSyncNow={() => {}}
      />
    </ProjectPageHeader>
  ),
};

export const SettingsNotLinked: Story = {
  name: "03 · Configuration · not linked",
  render: () => (
    <div className="max-w-4xl p-6">
      <LinearProjectSettingsPanel link={null} onLink={() => {}} onLoadOptions={() => {}} />
    </div>
  ),
};

export const SettingsPickFromLinear: Story = {
  name: "04 · Configuration · pick from Linear",
  render: () => (
    <div className="max-w-4xl p-6">
      <LinearProjectSettingsPanel link={null} options={OPTIONS} onLink={() => {}} />
    </div>
  ),
};

export const SettingsLinkedDryRun: Story = {
  name: "05 · Configuration · linked, dry run",
  render: () => (
    <div className="max-w-4xl p-6">
      <LinearProjectSettingsPanel
        link={{ ...LINK, lastSyncAt: null, lastSyncStatus: null }}
        dryRun={DRY_RUN}
        onDryRun={() => {}}
        onSyncNow={() => {}}
        onUnlink={() => {}}
      />
    </div>
  ),
};

export const SettingsNoKey: Story = {
  name: "06 · Configuration · Linear not connected",
  render: () => (
    <div className="max-w-4xl p-6">
      <LinearProjectSettingsPanel
        link={null}
        onLink={() => {}}
        onLoadOptions={() => {}}
        error="Linear isn't connected on this server. Add a Linear key in Settings → Notifications → Connected sources."
      />
    </div>
  ),
};

export const TaskChip: Story = {
  name: "07 · Task · ORG id chip",
  render: () => <TaskHeader />,
};

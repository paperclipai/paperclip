import type { Meta, StoryObj } from "@storybook/react-vite";
import { DesignPageShell } from "../../support/DesignPageShell";
import { DesignSidebar, type DesignSidebarRecentTask } from "@/components/DesignSidebar";
import { SidebarAccountMenu } from "@/components/SidebarAccountMenu";
import {
  CONNECT_APPS_LOGO_GROUPS,
  SidebarConnectApps,
} from "@/components/SidebarConnectApps";
import { DesignProposalAccess } from "../../support/design-proposals/DesignProposalAccess";
import { recentTasks } from "../../support/design-proposals/task-page-data";

const baseRecents = recentTasks.map((item) => item.issue);
const longRecents: DesignSidebarRecentTask[] = Array.from({ length: 30 }, (_, index) => ({
  ...baseRecents[index % baseRecents.length]!,
  id: `connect-apps-recent-${index}`,
  identifier: `PAP-${600 + index}`,
}));

function PinnedSidebarDemo({ narrow = false }: { narrow?: boolean }) {
  return (
    <DesignProposalAccess>
      <DesignPageShell
        title="Tasks"
        sidebarStorageKey={`paperclip.storybook.connect-apps.${narrow ? "narrow" : "default"}`}
        sidebar={
          <DesignSidebar
            recentTasks={longRecents}
            onNewTask={() => undefined}
          />
        }
      >
        <div className="max-w-xl space-y-3 text-sm text-muted-foreground">
          <h2 className="text-base font-semibold text-foreground">
            Connect apps pinned above profile
          </h2>
          <p>
            Scroll the 30 recent tasks in the sidebar on the left: the Connect apps button
            stays pinned directly above your profile row so it is always reachable without
            scrolling past recent tasks.
          </p>
          <p>
            Every 3.8 seconds, the three app marks rotate through curated trios with a calm
            left-to-right staggered scale-and-blur morph. Hovering or focusing pauses the
            rotation and gently fans the tiles apart.
          </p>
        </div>
      </DesignPageShell>
    </DesignProposalAccess>
  );
}

function LogoGroupsMatrix() {
  return (
    <DesignProposalAccess>
      <div className="min-h-screen bg-background p-8 text-foreground">
        <div className="mx-auto max-w-4xl space-y-8">
          <header className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Sidebar footer invitation
            </p>
            <h1 className="text-2xl font-semibold tracking-tight">
              Connect apps CTA — animated &amp; static states
            </h1>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Subtle, token-driven invitation placed above the sidebar profile row. Cycles
              through four curated app trios with a left-to-right staggered morph, honors
              reduced-motion preferences, and pauses on hover or keyboard focus.
            </p>
          </header>

          <section className="grid gap-6 md:grid-cols-2">
            <div className="space-y-3">
              <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Live animation (standard 240px width)
              </h2>
              <div className="w-60 overflow-hidden rounded-xl border border-border bg-border/50 dark:bg-muted">
                <div className="px-5 pt-4 pb-2 text-xs text-muted-foreground">
                  Recent tasks scroll above…
                </div>
                <SidebarConnectApps cycleIntervalMs={2400} />
                <SidebarAccountMenu deploymentMode="authenticated" />
              </div>
            </div>

            <div className="space-y-3">
              <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Minimum sidebar width (208px)
              </h2>
              <div className="w-52 overflow-hidden rounded-xl border border-border bg-border/50 dark:bg-muted">
                <div className="px-5 pt-4 pb-2 text-xs text-muted-foreground">
                  Narrow width check…
                </div>
                <SidebarConnectApps cycleIntervalMs={2400} />
                <SidebarAccountMenu deploymentMode="authenticated" />
              </div>
            </div>
          </section>

          <section className="space-y-3">
            <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              All four rotating app trios
            </h2>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {CONNECT_APPS_LOGO_GROUPS.map((group, groupIndex) => (
                <div
                  key={groupIndex}
                  className="flex flex-col justify-between overflow-hidden rounded-xl border border-border bg-border/50 pb-2 dark:bg-muted"
                >
                  <div className="truncate px-5 pt-3 pb-1 text-xs text-muted-foreground">
                    {group.map((item) => item.label).join(" · ")}
                  </div>
                  <SidebarConnectApps activeGroupIndex={groupIndex} />
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </DesignProposalAccess>
  );
}

const meta = {
  id: "feature-sidebar-connect-apps",
  title:
    "Oversight and operation/Navigation, profile, and announcements/Connect apps CTA",
  component: PinnedSidebarDemo,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/issues"],
    docs: {
      description: {
        component:
          "Pinned Connect apps invitation rendered directly above the sidebar profile row so it stays visible alongside long Recent Tasks lists. Rotates curated app marks with a staggered scale-blur-tilt wave and pauses on hover, focus, hidden tabs, or reduced motion.",
      },
    },
    paperclip: {
      capabilities: ["navigation-preferences/navigation"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Mounts the production SidebarConnectApps component directly above SidebarAccountMenu in both a 30-item scrolling sidebar and an isolated matrix of all four rotating app trios (240px and 208px widths). Navigation links target fixture routes and do not prove backend catalog authorization.",
    },
  },
} satisfies Meta<typeof PinnedSidebarDemo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PinnedAboveProfile: Story = {};

export const AllStatesAndTrios: Story = {
  render: () => <LogoGroupsMatrix />,
};

export const ActiveAppsRoute: Story = {
  parameters: {
    initialEntries: ["/PAP/apps"],
  },
  render: () => <LogoGroupsMatrix />,
};

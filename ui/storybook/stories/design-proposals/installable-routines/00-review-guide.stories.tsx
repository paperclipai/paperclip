import type { Meta, StoryObj } from "@storybook/react-vite";

const surfaces = [
  [
    "01-task-offer-card",
    "codie-pr-expanded",
    "Task offer card (components)",
    "Ready state, expanded Markdown instructions, inline customize, missing connection prerequisite, already-installed guard, accepted/declined/error receipts, and 390px mobile.",
  ],
  [
    "02-directory-components",
    "tile-grid",
    "Directory & Inspector (components)",
    "Reusable CatalogTile routine cards (ready, connected, installed, needs connection) and standalone Template Inspector with full instructions, raw Markdown toggle, and sample output.",
  ],
  [
    "03-directory-journey",
    "directory-in-app-shell",
    "Routines Directory journey",
    "Full Routines workspace inside DesignPageShell + DesignSidebar: My routines | Directory switch, category chips, search, open Inspector drawer, install into editable routine, plus first-use empty state starter shelf.",
  ],
  [
    "04-bot-recommendation-journey",
    "codie-pr-recommendation",
    "Bot recommendation journey",
    "Full task & agent chat conversations with Codie (Hourly PR follow-up) and Mayer (Daily morning open-loops briefing), from prompt to inspection, inline customization, and one-click install.",
  ],
] as const;

const storyHref = (groupId: string, story: string) =>
  `/?path=/story/design-proposals-installable-routines-${groupId}--${story}`;

function ReviewGuide() {
  return (
    <main className="min-h-screen bg-background p-6 text-foreground md:p-10">
      <div className="mx-auto max-w-5xl space-y-8">
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">Design proposal · Installable Routines</p>
          <h1 className="text-3xl font-semibold tracking-tight">
            Starting templates users can inspect, customize, and own
          </h1>
          <p className="max-w-3xl text-base text-muted-foreground">
            First-party routine templates live inside Routines as a Directory and are searchable by
            agents via native tools. Installing always creates an editable copy in the company&apos;s
            routines — never a locked black box.
          </p>
          <div className="flex flex-wrap gap-2 pt-1">
            <a
              className="inline-flex items-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
              href={storyHref("03-directory-journey", "directory-in-app-shell")}
              target="_top"
            >
              Open Directory journey
            </a>
            <a
              className="inline-flex items-center rounded-md border border-border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted/50"
              href={storyHref("04-bot-recommendation-journey", "codie-pr-recommendation")}
              target="_top"
            >
              Open Bot recommendation journey
            </a>
          </div>
        </div>

        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-left text-sm">
            <thead className="bg-muted/50">
              <tr>
                <th className="p-3 font-medium">Surface</th>
                <th className="p-3 font-medium">Review coverage</th>
              </tr>
            </thead>
            <tbody>
              {surfaces.map(([groupId, story, label, coverage]) => (
                <tr key={groupId} className="border-t border-border">
                  <td className="p-3 align-top">
                    <a
                      className="font-medium text-foreground underline underline-offset-4"
                      href={storyHref(groupId, story)}
                      target="_top"
                    >
                      {label}
                    </a>
                  </td>
                  <td className="p-3 text-muted-foreground">{coverage}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <section className="max-w-3xl space-y-3 text-sm text-muted-foreground">
          <h2 className="text-lg font-semibold text-foreground">What to try</h2>
          <ol className="list-decimal space-y-2 pl-5">
            <li>
              In <strong>Routines Directory journey</strong>, filter by category or click{" "}
              <strong>Ready now</strong>, click <strong>Hourly pull request follow-up</strong>, switch
              between <strong>Instructions</strong> and <strong>Sample output</strong>, then click{" "}
              <strong>Install routine</strong> and follow <strong>Open &amp; edit routine</strong> to
              see the new editable routine appear in <strong>My routines</strong>.
            </li>
            <li>
              In <strong>First-use empty state</strong>, see how a new user with zero routines gets a
              ready-made starter shelf right inside Routines without adding a new sidebar item.
            </li>
            <li>
              In <strong>Bot recommendation journey</strong>, expand{" "}
              <strong>Inspect routine instructions</strong> inside Codie&apos;s card, click{" "}
              <strong>Customize</strong> to tweak the agent or schedule inline, then click{" "}
              <strong>Install routine</strong> (or test <strong>No thanks</strong> +{" "}
              <strong>Undo</strong>).
            </li>
            <li>
              In <strong>Missing connection prerequisite</strong>, click{" "}
              <strong>Connect Sentry</strong> to watch the card transition from{" "}
              <strong>Install paused</strong> to ready-to-run <strong>Install routine</strong>.
            </li>
          </ol>
        </section>

        <section className="max-w-3xl space-y-2 text-sm text-muted-foreground">
          <h2 className="text-lg font-semibold text-foreground">Review boundary</h2>
          <p>
            Components reuse Paperclip&apos;s production DesignPageShell, DesignSidebar, CatalogTile,
            ToolbarSearch, ChatRecordCardShell, MarkdownBody, AgentAvatar, Sheet, and semantic
            design tokens. Installs and connection toggles operate on local story state only;
            catalog package authoring, server APIs, and agent tools follow design approval.
          </p>
        </section>
      </div>
    </main>
  );
}

const meta = {
  id: "design-proposals-installable-routines-00-review-guide",
  title: "Design proposals/Installable routines/00 Review guide",
  component: ReviewGuide,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["routines/definition", "routines/management", "tasks/discussion"],
      home: "design-proposals",
      status: "proposed",
      implementation: "guide",
      boundary: "static",
      exception: "Design review guide linking component coverage and full-page journeys for Installable Routines.",
      notes: "Review guide for Installable Routines design proposal covering the Routines Directory, Template Inspector, and inline task recommendation card.",
    },
  },
} satisfies Meta<typeof ReviewGuide>;

export default meta;
type Story = StoryObj<typeof meta>;

export const StartHere: Story = {};

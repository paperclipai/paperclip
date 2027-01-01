import type { Meta, StoryObj } from "@storybook/react-vite";
import type { InstallRoutineTemplateInput, InstallRoutineTemplateResult } from "@paperclipai/shared";
import {
  RoutineTemplateInspectorBody,
  RoutineTemplateTile,
} from "@/components/routines/RoutineTemplateDirectory";
import {
  getTemplateBySlug,
  ROUTINE_TEMPLATES,
  TEMPLATE_AGENTS,
  TEMPLATE_PROJECTS,
} from "../../../prototypes/installable-routines/fixtures";

function DirectoryComponentsHost() {
  return null;
}

async function mockInstall(
  slug: string,
  fallbackName: string,
  fallbackCadence: string,
  input: InstallRoutineTemplateInput,
): Promise<InstallRoutineTemplateResult> {
  return {
    routine: {
      id: `routine-${slug}`,
      title: input.title ?? fallbackName,
      status: input.startPaused ? "paused" : "active",
      originKind: "catalog_template",
      originId: `paperclipai/routines/${slug}`,
    },
    triggerId: `trigger-${slug}`,
    cadenceLabel: fallbackCadence,
    timezone: input.timezone ?? "America/Chicago",
    startPaused: Boolean(input.startPaused),
  };
}

const meta = {
  id: "design-proposals-installable-routines-02-directory-components",
  title: "Design proposals/Installable routines/02 Directory components",
  component: DirectoryComponentsHost,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["routines/definition", "routines/management"],
      home: "design-proposals",
      status: "proposed",
      implementation: "production",
      boundary: "fixtures",
      exception: "Production RoutineTemplateTile (reusing CatalogTile) and RoutineTemplateInspectorBody states for Installable Routines.",
      notes: "Shows production RoutineTemplateTile across Ready, Connected, Installed, and Needs connection states, plus RoutineTemplateInspectorBody with Markdown instructions, Raw Markdown, and Sample output.",
    },
  },
} satisfies Meta<typeof DirectoryComponentsHost>;

export default meta;
type Story = StoryObj<typeof meta>;

/** CatalogTile reuse across all readiness states: Installed, Connected (GitHub), Ready (Paperclip only), and Needs Sentry. */
export const TileGrid: Story = {
  name: "Directory tiles (CatalogTile reuse)",
  render: () => (
    <div className="mx-auto max-w-5xl">
      <div role="list" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {ROUTINE_TEMPLATES.map((template) => (
          <RoutineTemplateTile
            key={template.key}
            template={template}
            onOpen={() => {}}
            onQuickInstall={() => {}}
          />
        ))}
      </div>
    </div>
  ),
};

/** Template Inspector for Codie's Hourly pull request follow-up: setup fields pre-filled, GitHub connected, Markdown instructions + Sample output tab. */
export const InspectorPrFollowup: Story = {
  name: "Template Inspector · PR follow-up",
  render: () => {
    const template = getTemplateBySlug("hourly-pr-followup");
    return (
      <div className="mx-auto max-w-xl overflow-hidden rounded-xl border border-border shadow-sm">
        <RoutineTemplateInspectorBody
          template={template}
          agents={TEMPLATE_AGENTS}
          projects={TEMPLATE_PROJECTS}
          timezone="America/Chicago"
          onInstall={(input) =>
            mockInstall(template.slug, template.name, template.defaultCadenceLabel, input)
          }
          onCancel={() => {}}
          onOpenRoutine={() => {}}
          onConnectService={() => {}}
        />
      </div>
    );
  },
};

/** Template Inspector for Mayer's Morning open-loops briefing (already installed copy shown calmly, Sample output tab available). */
export const InspectorOpenLoopsInstalled: Story = {
  name: "Template Inspector · Open loops (installed)",
  render: () => {
    const template = getTemplateBySlug("morning-open-loops");
    return (
      <div className="mx-auto max-w-xl overflow-hidden rounded-xl border border-border shadow-sm">
        <RoutineTemplateInspectorBody
          template={template}
          agents={TEMPLATE_AGENTS}
          projects={TEMPLATE_PROJECTS}
          timezone="America/Chicago"
          onInstall={(input) =>
            mockInstall(template.slug, template.name, template.defaultCadenceLabel, input)
          }
          onCancel={() => {}}
          onOpenRoutine={() => {}}
          onConnectService={() => {}}
        />
      </div>
    );
  },
};

/** Template Inspector when a required connection (Sentry) is missing. */
export const InspectorMissingConnection: Story = {
  name: "Template Inspector · Missing Sentry",
  render: () => {
    const template = getTemplateBySlug("sentry-triage-repair");
    return (
      <div className="mx-auto max-w-xl overflow-hidden rounded-xl border border-border shadow-sm">
        <RoutineTemplateInspectorBody
          template={template}
          agents={TEMPLATE_AGENTS}
          projects={TEMPLATE_PROJECTS}
          timezone="America/Chicago"
          onInstall={(input) =>
            mockInstall(template.slug, template.name, template.defaultCadenceLabel, input)
          }
          onCancel={() => {}}
          onOpenRoutine={() => {}}
          onConnectService={() => {}}
        />
      </div>
    );
  },
};

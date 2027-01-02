import type { Meta, StoryObj } from "@storybook/react-vite";
import { BootstrapSetupUxLab } from "../../support/BootstrapSetupUxLab";
import { CrossIssueCollaborationUxLab } from "../../support/CrossIssueCollaborationUxLab";
import { IssueChatUxLab } from "../../support/IssueChatUxLab";
import { InviteUxLab } from "../../support/InviteUxLab";
import { RunTranscriptUxLab } from "../../support/RunTranscriptUxLab";
import { SystemNoticeUxLab } from "../../support/SystemNoticeUxLab";

function StoryFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="paperclip-story">
      <main className="paperclip-story__inner">{children}</main>
    </div>
  );
}

const meta = {
  id: "ux-labs-converted-test-pages",
  title: "Contributor surfaces/Developer previews and diagnostic labs/UX Labs/Converted Test Pages",
  parameters: {
    docs: {
      description: {
        component:
          "The former in-app UX test routes are represented here as Storybook stories so fixture-backed review surfaces stay out of production routing.",
      },
    },
    paperclip: {
      "capabilities": [
        "developer-labs/interaction-labs"
      ],
      "implementation": "production",
      "boundary": "fixtures"
    },
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const IssueChatReviewSurface: Story = {
  name: "Issue Chat Review Surface",
  render: () => (
    <StoryFrame>
      <IssueChatUxLab />
    </StoryFrame>
  ),
  parameters: {
    docs: {
      description: {
        story:
          "Exercises assistant-ui issue chat states: timeline events, live run stream, queued message, feedback controls, submitting bubble, empty state, and disabled composer.",
      },
    },
  },
};

export const RunTranscriptFixtures: Story = {
  name: "Run Transcript Fixtures",
  render: () => (
    <StoryFrame>
      <RunTranscriptUxLab />
    </StoryFrame>
  ),
  parameters: {
    docs: {
      description: {
        story:
          "Exercises run transcript presentation across the run detail page, issue live widget, and dashboard card density.",
      },
    },
  },
};

export const SystemNoticeTreatment: Story = {
  name: "System Notice Treatment",
  render: () => (
    <StoryFrame>
      <SystemNoticeUxLab />
    </StoryFrame>
  ),
  parameters: {
    docs: {
      description: {
        story:
          "Renders the first-class system notice (PAP-3525 plan): warning, danger, and neutral tones in collapsed and expanded states, an in-thread hierarchy comparison against user and agent bubbles, and a before/after replacement of the current nested user-bubble + warning-callout pattern.",
      },
    },
  },
};

export const InviteAndAccessFlow: Story = {
  name: "Invite And Access Flow",
  render: () => (
    <StoryFrame>
      <InviteUxLab />
    </StoryFrame>
  ),
  parameters: {
    docs: {
      description: {
        story:
          "Exercises invitation and access UX states with fixture-backed role choices, landing frames, history, and failure treatments.",
      },
    },
  },
};

export const BootstrapSetupStates: Story = {
  name: "Bootstrap Setup States",
  render: () => (
    <StoryFrame>
      <BootstrapSetupUxLab />
    </StoryFrame>
  ),
  parameters: {
    docs: {
      description: {
        story:
          "Exercises first-admin bootstrap setup states across signed-out private, signed-in private, claiming, error, success, and public invite-only modes.",
      },
    },
  },
};

export const CrossIssueCollaboration: Story = {
  name: "Cross Issue Collaboration",
  render: () => (
    <StoryFrame>
      <CrossIssueCollaborationUxLab />
    </StoryFrame>
  ),
  parameters: {
    docs: {
      description: {
        story:
          "Exercises cross-issue collaboration surfaces: attribution chips, field-edit audit receipts, and actionable write-denial copy.",
      },
    },
  },
};

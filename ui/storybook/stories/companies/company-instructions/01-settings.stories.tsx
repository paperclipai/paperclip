import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { CompanyInstructionsView } from "@/pages/CompanyInstructions";
import type { CompanyInstructions } from "@/api/companyInstructions";

const ADHD_RULES = [
  "The first line is the thing to do or answer, in bold.",
  "Steps are a numbered list of five or fewer, and the first one is small.",
  "No recap, no preamble, no closing offer.",
  "Work in progress says where it is in one clause.",
  "Time is given in units, or not at all.",
  "Errors give the cause, then the fix.",
];

export const fixture: CompanyInstructions = {
  companyId: "company-storybook",
  instructions: "# How we work\n\n- Run the typecheck, lint and tests before you open a pull request.\n- One pull request per task. Put the task key in the title.\n- Write comments in plain words: what you did, what you need, what you did not check.\n- Never push to main. Never force-push.",
  adhdMode: true,
  updatedAt: "2026-12-01T15:04:00.000Z",
  updatedByUserId: "user-storybook",
  maxChars: 20000,
  adhdRules: ADHD_RULES,
  layer: "",
  systemPrompt: {
    revision: "storybook",
    text: "You are an agent working inside Paperclip. Read the task, check it out before you work on it, and leave a comment when you stop.\n\nThe instructions that follow are your company's, then your own.",
  },
};

const meta = {
  parameters: {
    paperclip: {
      capabilities: ["companies/identity"],
      implementation: "production",
      boundary: "fixtures",
      notes: "Production Settings > Instructions view with fixture data and simulated save callbacks.",
    },
  },
  id: "company-instructions-01-settings",
  title: "Getting started and access/Companies and portability/Company instructions/01 Settings",
  excludeStories: ["fixture"],
  component: CompanyInstructionsView,
  decorators: [
    (Story) => (
      <main className="p-6">
        <Story />
      </main>
    ),
  ],
  args: { data: fixture, onSave: fn() },
} satisfies Meta<typeof CompanyInstructionsView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WithInstructions: Story = {};

export const Empty: Story = {
  args: { data: { ...fixture, instructions: "", adhdMode: false, updatedAt: null } },
};

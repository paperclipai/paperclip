import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { TaxonomyCatalog } from "../../prototypes/open-loops-briefing/TaxonomyCatalog";
import { VariantInlineStack } from "../../prototypes/open-loops-briefing/VariantInlineStack";
import { VariantFocusDeck } from "../../prototypes/open-loops-briefing/VariantFocusDeck";
import { VariantCommandTable } from "../../prototypes/open-loops-briefing/VariantCommandTable";
import { VariantDockedCopilot } from "../../prototypes/open-loops-briefing/VariantDockedCopilot";

const meta = {
  id: "design-proposals-open-loops-briefing",
  title: "Design proposals/Components/Morning open loops interactions",
  component: VariantInlineStack,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/chats/mayer"],
    docs: {
      description: {
        component:
          "Brainstorming design exploration for rich, agent-invoked interactive UI in Mayer's daily morning open-loops briefing. Categorizes seven real recurring request types from Mayer's history into typed agent tools and compares four distinct UX architectures inside Paperclip.",
      },
    },
    paperclip: {
      capabilities: ["routines/definition", "tasks/discussion"],
      home: "design-proposals",
      status: "proposed",
      implementation: "prototype",
      boundary: "fixtures",
      exception:
        "Design exploration proposing seven typed agent interaction tools and four UI layout variants for resolving multi-item morning open-loops briefings in context.",
      notes:
        "Built on Paperclip semantic tokens, ChatRecordCardShell, ChatRecordSemanticChip, Button, Badge, Checkbox, and AgentAvatar using real Dec 24-27 open-loops briefing data.",
    },
  },
} satisfies Meta<typeof VariantInlineStack>;

export default meta;
type Story = StoryObj<typeof meta>;

export const RequestTaxonomyAndTools: Story = {
  name: "00 · Request taxonomy & tool primitives",
  render: () => <TaxonomyCatalog />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const catalog = await canvas.findByTestId("open-loops-taxonomy-catalog");
    await expect(catalog).toHaveTextContent("present_approval_proxy()");
    await expect(catalog).toHaveTextContent("propose_agent_action()");
    await expect(catalog).toHaveTextContent("present_batch_sweep()");
  },
};

export const VariantAInlineActionStack: Story = {
  name: "01 · Variant A — Inline action stack",
  render: () => <VariantInlineStack initialResolvedIds={["routine-secret-leak"]} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const stack = await canvas.findByTestId("variant-inline-stack");
    await expect(stack).toHaveTextContent("Daily Discord importance briefing routine");
    const runBtn = within(stack).getByRole("button", { name: "Run fix with Mayer" });
    await userEvent.click(runBtn);
    await expect(
      await canvas.findByTestId("loop-receipt-discord-briefing-routine"),
    ).toHaveTextContent("Run fix with Mayer");
  },
};

export const VariantBFocusDeck: Story = {
  name: "02 · Variant B — Focus deck (one at a time)",
  render: () => <VariantFocusDeck initialIndex={2} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const deck = await canvas.findByTestId("variant-focus-deck");
    await expect(deck).toHaveTextContent("README first-timer intro video rough cut");
    await expect(deck).toHaveTextContent("Checkpoint 2");
  },
};

export const VariantCExecutiveTriageTable: Story = {
  name: "03 · Variant C — Executive triage table (scan in 5s)",
  render: () => <VariantCommandTable defaultExpandedId="stale-mine-sweep" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const table = await canvas.findByTestId("variant-command-table");
    await expect(table).toHaveTextContent("Routine reassignment secret-leak repair");
    await expect(table).toHaveTextContent("Sweep 4 selected");
  },
};

export const VariantDDockedSheetAndComposer: Story = {
  name: "04 · Variant D — Docked sheet & loop-aware composer",
  render: () => (
    <VariantDockedCopilot
      initialSelectedId="mobile-sheet-dismissal"
      initialQuotedId="discord-briefing-routine"
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const copilot = await canvas.findByTestId("variant-docked-copilot");
    await expect(copilot).toHaveTextContent("Mobile bottom sheet dismissal animation");
    await expect(copilot).toHaveTextContent("Daily Discord importance briefing routine");
  },
};

export const MobileFiveAmFlow: Story = {
  name: "05 · Mobile 5 AM flow (390px)",
  globals: { viewport: { value: "mobile", isRotated: false } },
  render: () => <VariantFocusDeck narrow initialIndex={0} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const deck = await canvas.findByTestId("variant-focus-deck");
    await expect(deck).toHaveTextContent("Routine reassignment secret-leak repair");
    await expect(deck).toHaveTextContent("Authorize repair");
  },
};

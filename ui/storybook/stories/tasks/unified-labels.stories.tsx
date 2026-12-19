import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  ConversationAndCommentsScene,
  FilteringAndSearchScene,
  OverviewAndColorPickerScene,
  PropertiesPaneStatesScene,
  PropertiesPaneTodayVsProposedScene,
  TaskListAndColumnsScene,
} from "../../support/unified-labels-scenes";

const meta = {
  id: "design-unified-labels",
  title: "Tasks and conversations/Task creation and lifecycle/Unified labels",
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Production unified labels and key-values built on issues.kv_labels (empty string value = tag) with Asana-style 16-swatch colors across IssueProperties, IssueRow/TaskList, IssueFilterPanel, and CommentKvLabelsBar.",
      },
    },
    paperclip: {
      capabilities: ["tasks/properties", "tasks/organize", "tasks/discussion"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Mounts the shipped AsanaLabelSwatchPicker, UnifiedLabelPill, IssueUnifiedLabelsRow, IssueProperties, UnifiedRowLabelsCell, IssueFilterPanel, and CommentKvLabelsBar components against local Storybook fixtures. Preserves the explicit design-unified-labels CSF ID and exports from the approved proposal.",
    },
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const PillAnatomyAndColorPicker: Story = {
  name: "1 · Pill anatomy & Asana color picker",
  render: () => <OverviewAndColorPickerScene />,
};

export const PropertiesPaneTodayVsProposed: Story = {
  name: "2 · Properties pane (Unified Labels row)",
  render: () => <PropertiesPaneTodayVsProposedScene />,
};

export const PropertiesPaneStates: Story = {
  name: "3 · Properties pane states",
  render: () => <PropertiesPaneStatesScene />,
};

export const TaskListAndColumns: Story = {
  name: "4 · Task list & Labels column",
  render: () => <TaskListAndColumnsScene />,
};

export const FilteringAndSearch: Story = {
  name: "5 · Filter flyout & KV expressions",
  render: () => <FilteringAndSearchScene />,
};

export const ConversationAndComments: Story = {
  name: "6 · Task thread & comment metadata",
  render: () => <ConversationAndCommentsScene />,
};

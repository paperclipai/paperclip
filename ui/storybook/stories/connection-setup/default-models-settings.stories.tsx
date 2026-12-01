import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { DefaultModelsSettingsView } from "@/components/default-models/DefaultModelsSettings";
import { defaultModelsView, unconfiguredDefaultModelsView } from "../../support/default-models/fixtures";

/** Settings → Agents → Default models: everyday agents and light jobs, current models only. */
const meta = {
  id: "settings-default-models",
  title: "Apps, channels, and extensions/Connection setup/Settings/Default models",
  component: DefaultModelsSettingsView,
  parameters: {
    paperclip: {
      "capabilities": [
        "connection-setup/identity-and-access"
      ],
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Simulated connections and agents. Shows the two default rows, which agents use each, and the outdated-model warning."
    },
  },
  decorators: [Story => <main className="max-w-3xl p-6"><Story /></main>],
  args: { view: defaultModelsView, onSave: fn() },
} satisfies Meta<typeof DefaultModelsSettingsView>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Configured: Story = {};
export const NotSetYet: Story = { args: { view: unconfiguredDefaultModelsView } };
export const NoSharedConnection: Story = { args: { view: { ...unconfiguredDefaultModelsView, connections: [] } } };
export const Saving: Story = { args: { savingCategory: "light" } };
export const ReadOnly: Story = { args: { view: { ...defaultModelsView, canManage: false, connections: [] } } };

import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { CommandPalette } from "@/components/CommandPalette";

async function openPalette(query?: string) {
  const body = within(document.body);
  await userEvent.keyboard("{Meta>}k{/Meta}");
  const input = await body.findByPlaceholderText("Search tasks or type a command…");
  if (query) await userEvent.type(input, query);
  return body;
}

const meta = {
  id: "navigation-command-palette",
  title: "Oversight and operation/Navigation, profile, and announcements/Command palette",
  component: CommandPalette,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["navigation-preferences/navigation"],
      implementation: "production",
      boundary: "fixtures",
      notes: "⌘K palette from the Titan prototype: pages, settings, agents, agent pages, projects, tasks and actions ranked on the client, with recent picks and match highlights. ⌘↵ asks an agent; the answer lands in the Inbox.",
    },
  },
  decorators: [(Story) => <div className="min-h-dvh bg-background"><Story /></div>],
} satisfies Meta<typeof CommandPalette>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {
  play: async () => {
    const body = await openPalette();
    await expect(await body.findByText("Go to")).toBeInTheDocument();
  },
};

export const SettingsQuery: Story = {
  name: "Typing “settings”",
  play: async () => {
    const body = await openPalette("settings");
    await waitFor(() => expect(body.getAllByTestId("command-row-goto")[0]).toHaveTextContent("Settings"));
  },
};

export const AgentPageQuery: Story = {
  name: "Typing an agent and one of its pages",
  play: async () => {
    const body = await openPalette("cto perm");
    await waitFor(() => expect(body.getAllByTestId("command-row-agentPages")[0]).toHaveTextContent("CTO"));
  },
};

export const NoMatch: Story = {
  name: "Nothing matches",
  play: async () => {
    const body = await openPalette("zzqx");
    await expect(await body.findByTestId("command-search-all")).toBeInTheDocument();
    await expect(await body.findByText(/Nothing matches/)).toBeInTheDocument();
  },
};

export const Light: Story = { ...SettingsQuery, name: "Typing “settings” (light)", globals: { theme: "light" } };

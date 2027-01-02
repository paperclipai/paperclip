import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  DISCORD_OPTIONAL_PERMISSIONS,
  DISCORD_REQUIRED_PERMISSIONS,
  DISCORD_TOOLS,
  type DiscordPermissionName,
  type DiscordToolCapabilities,
} from "@paperclipai/shared";
import { DiscordCapabilitiesView } from "../../../src/pages/apps/chat/DiscordToolSettings";

function buildCapabilities(missingSome: boolean): DiscordToolCapabilities {
  const missingSet = new Set<DiscordPermissionName>(
    missingSome ? ["READ_MESSAGE_HISTORY", "ATTACH_FILES"] : [],
  );
  const allPerms: DiscordPermissionName[] = [
    ...DISCORD_REQUIRED_PERMISSIONS,
    ...DISCORD_OPTIONAL_PERMISSIONS,
  ];
  const requiredSet = new Set<DiscordPermissionName>(DISCORD_REQUIRED_PERMISSIONS);

  return {
    botTokenAvailable: true,
    guildVerified: true,
    messageContentIntentEnabled: !missingSome,
    checkedChannel: { id: "100000000000000001", name: "#general" },
    permissions: allPerms.map((permission) => ({
      permission,
      required: requiredSet.has(permission),
      status: missingSet.has(permission)
        ? "missing"
        : permission === "MANAGE_MESSAGES" && missingSome
          ? "missing"
          : "granted",
      detail:
        permission === "MANAGE_MESSAGES"
          ? "Optional permission required for discord_pin_message and approval-gated discord_unpin_message."
          : `Live guild role and channel overwrite check for ${permission}.`,
    })),
    missingPermissions: [...missingSet],
    limitations: [
      "Reads verify both the bot's and the linked requester's live Discord server role and channel permission overwrites on every call.",
      "Private threads (type 12) additionally verify live requester thread membership before returning any content.",
      "Inline file reading (discord_file) fetches UTF-8 text up to 256 KiB only from cdn.discordapp.com / media.discordapp.net without sending the bot token.",
      "Reading a 1:1 DM, private thread, or restricted channel taints the run so writes and automatic replies cannot leave to public channels.",
    ],
    tools: DISCORD_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      risk: tool.risk,
      available:
        tool.permissions.length === 0 ||
        !tool.permissions.some((p) => missingSet.has(p)),
    })),
  };
}

function Preview({ missingSome = false }: { missingSome?: boolean }) {
  return (
    <main className="max-w-3xl p-6 space-y-6">
      <h2 className="text-lg font-semibold">Settings</h2>
      <DiscordCapabilitiesView capabilities={buildCapabilities(missingSome)} />
    </main>
  );
}

export default {
  id: "connections-discord-task-tools",
  title:
    "Apps, channels, and extensions/External chat and email/Connections/Discord/Task tools",
  component: Preview,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["chat-channels/conversation"],
      implementation: "production",
      boundary: "fixtures",
    },
  },
} satisfies Meta<typeof Preview>;

type Story = StoryObj<typeof Preview>;

export const Capabilities: Story = {};
export const MissingPermissions: Story = { args: { missingSome: true } };

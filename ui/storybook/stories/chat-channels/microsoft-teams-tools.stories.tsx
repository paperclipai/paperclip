import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  MICROSOFT_TEAMS_TOOLS,
  type MicrosoftTeamsToolCapabilities,
} from "@paperclipai/shared";
import { MicrosoftTeamsCapabilitiesView } from "../../../src/pages/apps/chat/MicrosoftTeamsToolSettings";

function buildCapabilities(upgrade: boolean): MicrosoftTeamsToolCapabilities {
  const missingPermissions = upgrade ? ["ChannelMessage.Read.Group"] : [];
  return {
    botTokenAvailable: true,
    graphTokenAvailable: true,
    rscPermissions: [
      {
        permission: "ChannelMessage.Read.Group",
        scope: "team",
        status: upgrade ? "missing" : "granted",
        detail: upgrade
          ? "Missing on the tested team installation. Re-download and update the Teams app package (.zip) in that team."
          : "Channel history, thread, and search reads are active.",
      },
      {
        permission: "ChannelSettings.Read.Group",
        scope: "team",
        status: upgrade ? "unverified" : "granted",
        detail: upgrade
          ? "Optional Graph channel-metadata enrichment; Paperclip falls back to Bot Framework Connector v3 channel metadata when absent."
          : "Graph channel metadata and standard/private/shared classification are active.",
      },
      {
        permission: "ChatMessage.Read.Chat",
        scope: "chat",
        status: "granted",
        detail: "Group chat message history and search reads are active.",
      },
    ],
    missingPermissions,
    limitations: [
      "1:1 personal DM history reads use Paperclip's admitted DM transcript because Microsoft Graph RSC (ChatMessage.Read.Chat) covers group chats and channels without tenant-wide Chat.Read.All admin consent.",
      "SharePoint and OneDrive attachments in channels and group chats return metadata only without fetching external file bytes.",
      "Native binary file uploads (teams_upload_file) use Teams file-consent cards in 1:1 personal DMs with the linked requester.",
    ],
    tools: MICROSOFT_TEAMS_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      risk: tool.risk,
      available:
        !upgrade ||
        tool.transport !== "graph_rsc" ||
        tool.scopes.some((s) => s.includes("ChatMessage.Read.Chat")),
    })),
  };
}

function Preview({ upgrade = false }: { upgrade?: boolean }) {
  return (
    <main className="max-w-3xl p-6 space-y-6">
      <h2 className="text-lg font-semibold">Settings</h2>
      <MicrosoftTeamsCapabilitiesView
        capabilities={buildCapabilities(upgrade)}
      />
    </main>
  );
}

export default {
  id: "connections-microsoft-teams-task-tools",
  title:
    "Apps, channels, and extensions/External chat and email/Connections/Microsoft Teams/Task tools",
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
export const UpgradeRscPermissions: Story = { args: { upgrade: true } };

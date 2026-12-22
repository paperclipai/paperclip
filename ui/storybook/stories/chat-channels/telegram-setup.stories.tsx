import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { resolveAgentAppearance } from "@paperclipai/shared";
import { agentAvatarUrl } from "@/lib/agent-avatar-url";
import { ChatCommunicationInstructions } from "@/pages/apps/chat/ChatCommunicationInstructions";
import {
  TelegramAvatarContent,
  TelegramAvatarSettings,
} from "@/pages/apps/chat/telegram/TelegramAvatarStep";

function TelegramSettingsStoryPreview({
  initialInstructions = "",
}: {
  initialInstructions?: string;
}) {
  const [instructions, setInstructions] = useState(initialInstructions);
  const avatarUrl = agentAvatarUrl(
    resolveAgentAppearance(null, "telegram-story-agent"),
    512,
    1,
    "rest",
  );
  return (
    <div className="mx-auto max-w-3xl space-y-8 p-6">
      <section className="space-y-2">
        <h1 className="text-xl font-bold">Ada · Telegram</h1>
        <p className="text-sm text-muted-foreground">
          Direct messages via{" "}
          <code className="font-mono">https://t.me/ada_paperclip_bot</code> and
          group requests via{" "}
          <code className="font-mono">/task@ada_paperclip_bot &lt;request&gt;</code>.
        </p>
      </section>
      <ChatCommunicationInstructions
        value={instructions}
        onSave={async (next) => {
          setInstructions(next);
        }}
      />
      <TelegramAvatarSettings
        agentName="Ada"
        botUsername="ada_paperclip_bot"
        avatarUrl={avatarUrl}
      />
    </div>
  );
}

function TelegramAvatarStepPreview() {
  const avatarUrl = agentAvatarUrl(
    resolveAgentAppearance(null, "telegram-story-agent"),
    512,
    1,
    "rest",
  );
  return (
    <div className="mx-auto max-w-2xl space-y-5 p-6">
      <div>
        <h1 className="text-xl font-bold">Set your bot&apos;s avatar</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Optional. Give @ada_paperclip_bot the same avatar used in Paperclip.
        </p>
      </div>
      <TelegramAvatarContent
        agentName="Ada"
        botUsername="ada_paperclip_bot"
        avatarUrl={avatarUrl}
      />
    </div>
  );
}

const meta = {
  id: "connections-telegram-settings-and-avatar",
  title:
    "Apps, channels, and extensions/External chat and email/Connections/Telegram/Settings and Avatar",
  component: TelegramSettingsStoryPreview,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Telegram communication instructions and BotFather avatar download/upload guidance in Settings and onboarding.",
      },
    },
    paperclip: {
      capabilities: ["chat-channels/identity"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
    },
  },
} satisfies Meta<typeof TelegramSettingsStoryPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Settings: Story = {
  args: {
    initialInstructions:
      "Lead with the recommendation, keep bullet lists short, and link created Paperclip tasks.",
  },
};

export const AvatarOnboardingStep: Story = {
  render: () => <TelegramAvatarStepPreview />,
};

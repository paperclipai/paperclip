import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { resolveAgentAppearance } from "@paperclipai/shared";
import { agentAvatarUrl } from "@/lib/agent-avatar-url";
import { ChatSetupNavigation } from "@/components/chat/ChatSetupNavigation";
import { ChatCommunicationInstructions } from "@/pages/apps/chat/ChatCommunicationInstructions";
import {
  TelegramAvatarContent,
  TelegramAvatarSettings,
} from "@/pages/apps/chat/telegram/TelegramAvatarStep";
import { TelegramSettingsSection } from "@/pages/apps/chat/telegram/TelegramEndpointSections";
import {
  TELEGRAM_SETUP_LABELS,
  TELEGRAM_SETUP_LABELS_AUTO_AVATAR,
} from "@/pages/apps/chat/telegram/setup-state";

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
      <TelegramSettingsSection
        endpointId="telegram-story-endpoint"
        botUsername="ada_paperclip_bot"
        telegramTransport="webhook"
        canReadAllGroupMessages={true}
      />
      <ChatCommunicationInstructions
        value={instructions}
        onSave={async (next) => {
          setInstructions(next);
        }}
      />
      <TelegramAvatarSettings
        endpointId="telegram-story-endpoint"
        agentName="Ada"
        botUsername="ada_paperclip_bot"
        avatarUrl={avatarUrl}
        avatarSyncedAt="2026-12-30T14:00:00.000Z"
      />
    </div>
  );
}

function TelegramFourStepWizardPreview() {
  return (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
      <ChatSetupNavigation
        labels={[...TELEGRAM_SETUP_LABELS_AUTO_AVATAR]}
        step={2}
        availableStep={3}
        onSelect={() => {}}
      />
      <div>
        <h1 className="text-xl font-bold">Connect your Telegram account</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Bot avatar synced automatically via Telegram setMyProfilePhoto — the
          manual avatar step is skipped.
        </p>
      </div>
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
  render: () => (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
      <ChatSetupNavigation
        labels={[...TELEGRAM_SETUP_LABELS]}
        step={2}
        availableStep={3}
        onSelect={() => {}}
      />
      <TelegramAvatarStepPreview />
    </div>
  ),
};

export const FourStepAutoAvatarWizard: Story = {
  render: () => <TelegramFourStepWizardPreview />,
};

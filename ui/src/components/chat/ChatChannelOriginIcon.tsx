import type { ChatProvider } from "@paperclipai/shared";
import { AppLogo } from "@/pages/apps/AppLogo";
import { cn } from "@/lib/utils";

export const CHAT_CHANNEL_PROVIDER_LABELS: Record<ChatProvider, string> = {
  slack: "Slack",
  github: "GitHub",
  discord: "Discord",
  "microsoft-teams": "Microsoft Teams",
  telegram: "Telegram",
  speko: "Speko",
  agentmail: "AgentMail",
  "imessage-photon": "iMessage Photon",
};

export function chatChannelProviderLabel(provider: ChatProvider): string {
  return CHAT_CHANNEL_PROVIDER_LABELS[provider] ?? provider;
}

export function ChatChannelOriginIcon({
  provider,
  size = 16,
  className,
}: {
  provider: ChatProvider;
  size?: number;
  className?: string;
}) {
  const label = chatChannelProviderLabel(provider);
  const originLabel = `From ${label}`;

  return (
    <span
      data-slot="task-row-channel-origin"
      data-channel-provider={provider}
      aria-label={originLabel}
      title={originLabel}
      className={cn("inline-flex shrink-0 items-center justify-center self-center", className)}
    >
      <AppLogo
        name={label}
        brandKey={provider}
        allowRemoteFallback={false}
        size={size}
        compact
        className="rounded-sm bg-transparent"
      />
    </span>
  );
}

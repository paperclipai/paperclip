import type { ChatEndpointSetupState, ChatProvider } from "@paperclipai/shared";

export const RECEIVER_LEASE_KEYS = {
  discord: "discord_gateway_runtime",
  "imessage-photon": "photon_receiver_runtime",
  telegram: "telegram_polling_runtime",
} as const satisfies Partial<Record<ChatProvider, string>>;

export function receiverLeaseKey(provider: string) {
  return Object.hasOwn(RECEIVER_LEASE_KEYS, provider)
    ? RECEIVER_LEASE_KEYS[provider as keyof typeof RECEIVER_LEASE_KEYS] : undefined;
}

export const leasedChatProvider = (provider: string) =>
  provider === "discord" || provider === "imessage-photon";

export function isLeasedChatEndpoint(endpoint: {
  provider: string;
  setup?: Pick<ChatEndpointSetupState, "telegramTransport"> | null;
}): boolean {
  if (leasedChatProvider(endpoint.provider)) return true;
  return (
    endpoint.provider === "telegram" &&
    endpoint.setup?.telegramTransport === "long_polling"
  );
}

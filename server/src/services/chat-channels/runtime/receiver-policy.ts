import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { chatEndpoints, toolConnections } from "@paperclipai/db";
import type { ChatEndpointSetupState, ChatProvider } from "@paperclipai/shared";

export const RECEIVER_LEASE_POLICIES = {
  discord: { alwaysLeased: true, leaseKey: "discord_gateway_runtime" },
  "imessage-photon": { alwaysLeased: true, leaseKey: "photon_receiver_runtime" },
  telegram: { alwaysLeased: false, leaseKey: "telegram_polling_runtime" },
  zulip: { alwaysLeased: true, leaseKey: "zulip_queue_runtime" },
} as const satisfies Partial<
  Record<ChatProvider, { alwaysLeased: boolean; leaseKey: string }>
>;

export const RECEIVER_LEASE_KEYS = {
  discord: RECEIVER_LEASE_POLICIES.discord.leaseKey,
  "imessage-photon": RECEIVER_LEASE_POLICIES["imessage-photon"].leaseKey,
  telegram: RECEIVER_LEASE_POLICIES.telegram.leaseKey,
  zulip: RECEIVER_LEASE_POLICIES.zulip.leaseKey,
} as const satisfies Partial<Record<ChatProvider, string>>;

const ALWAYS_LEASED_PROVIDERS = (
  Object.entries(RECEIVER_LEASE_POLICIES) as Array<
    [ChatProvider, { alwaysLeased: boolean; leaseKey: string }]
  >
)
  .filter(([, policy]) => policy.alwaysLeased)
  .map(([provider]) => provider);

export function receiverLeaseKey(provider: string) {
  return Object.hasOwn(RECEIVER_LEASE_POLICIES, provider)
    ? RECEIVER_LEASE_POLICIES[provider as keyof typeof RECEIVER_LEASE_POLICIES].leaseKey
    : undefined;
}

export function isLeasedChatEndpoint(endpoint: {
  provider: string;
  setup?: Pick<ChatEndpointSetupState, "telegramTransport"> | null;
}): boolean {
  if (!Object.hasOwn(RECEIVER_LEASE_POLICIES, endpoint.provider)) return false;
  const policy =
    RECEIVER_LEASE_POLICIES[endpoint.provider as keyof typeof RECEIVER_LEASE_POLICIES];
  if (policy.alwaysLeased) return true;
  return (
    endpoint.provider === "telegram" &&
    endpoint.setup?.telegramTransport === "long_polling"
  );
}

export const leasedChatProvider = (provider: string) =>
  isLeasedChatEndpoint({ provider });

/** Canonical SQL predicate shared by the receiver scheduler and ownership reconciler. */
export function receiverEligibleWhere() {
  return and(
    or(
      inArray(chatEndpoints.provider, ALWAYS_LEASED_PROVIDERS),
      and(
        eq(chatEndpoints.provider, "telegram"),
        sql`${chatEndpoints.setup}->>'telegramTransport' = 'long_polling'`,
      ),
    ),
    inArray(chatEndpoints.status, ["verifying", "active", "attention"]),
    eq(toolConnections.status, "active"),
    eq(toolConnections.enabled, true),
    or(
      ne(chatEndpoints.status, "attention"),
      ne(toolConnections.healthStatus, "failed"),
    ),
  );
}

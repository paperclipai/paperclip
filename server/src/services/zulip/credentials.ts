import type { ChatProviderInventoryResult } from "../chat-provider-inventory.js";
import type { PreparedProviderInventory, VerifiedProviderIdentity } from "../chat-channels/runtime-types.js";
import { ZulipClient, normalizeZulipSiteUrl } from "./client.js";

export async function verifyZulipCredentials(
  credentials: Record<string, string>,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<VerifiedProviderIdentity> {
  const siteUrl = normalizeZulipSiteUrl(credentials.siteUrl ?? "");
  const botEmail = credentials.botEmail?.trim() ?? "";
  const apiKey = credentials.apiKey?.trim() ?? "";
  const client = new ZulipClient({ siteUrl, botEmail, apiKey, fetchImpl });
  const profile = await client.verify(timeoutMs);
  return {
    providerAccountId: siteUrl,
    providerAccountLabel: new URL(siteUrl).host,
    botExternalId: String(profile.userId),
    botUsername: profile.email,
    botLabel: profile.fullName,
  };
}

export async function prepareZulipInventory(
  credentials: Record<string, string>,
  fetchImpl: typeof globalThis.fetch,
): Promise<PreparedProviderInventory> {
  const siteUrl = normalizeZulipSiteUrl(credentials.siteUrl ?? "");
  const client = new ZulipClient({
    siteUrl,
    botEmail: credentials.botEmail?.trim() ?? "",
    apiKey: credentials.apiKey?.trim() ?? "",
    fetchImpl,
  });
  const subscriptions = await client.listSubscriptions();
  const inventory: ChatProviderInventoryResult = {
    provider: "zulip",
    resources: subscriptions.map((sub) => ({
      providerResourceId: String(sub.streamId),
      type: "channel",
      label: `#${sub.name}`,
      providerUrl: `${siteUrl}/#narrow/channel/${sub.streamId}`,
      metadata: {
        description: sub.description,
        private: sub.isPrivate,
        source: "provider_inventory",
      },
    })),
  };
  return { credentials, inventory };
}

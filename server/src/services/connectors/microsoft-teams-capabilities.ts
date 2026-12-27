import {
  chatEndpointResources,
  chatEndpoints,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  MICROSOFT_TEAMS_TOOLS,
  type MicrosoftTeamsToolCapabilities,
} from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { HttpError, notFound } from "../../errors.js";
import { normalizeMicrosoftTeamsCredentialIds } from "../chat-teams-credentials.js";
import { secretService } from "../secrets.js";
import {
  createMicrosoftTeamsClient,
  teamsObject,
} from "./microsoft-teams-client.js";

export async function microsoftTeamsCapabilities(
  db: Db,
  companyId: string,
  endpointId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MicrosoftTeamsToolCapabilities> {
  const [row] = await db
    .select({ endpoint: chatEndpoints, connection: toolConnections })
    .from(chatEndpoints)
    .innerJoin(
      toolConnections,
      and(
        eq(toolConnections.id, chatEndpoints.connectionId),
        eq(toolConnections.companyId, companyId),
      ),
    )
    .where(
      and(
        eq(chatEndpoints.companyId, companyId),
        eq(chatEndpoints.id, endpointId),
        eq(chatEndpoints.provider, "microsoft-teams"),
      ),
    );

  if (
    !row ||
    !row.connection.enabled ||
    !["active", "verifying"].includes(row.endpoint.status)
  ) {
    throw notFound("Active Microsoft Teams connection not found");
  }

  const secrets = secretService(db);
  const credentialFields = ["clientId", "tenantId", "clientSecret"] as const;
  const resolvedPairs = await Promise.all(
    credentialFields.map(async (field) => {
      const ref = row.connection.credentialSecretRefs.find(
        (r) => r.configPath === `credentials.${field}`,
      );
      if (!ref) {
        throw notFound(`Microsoft Teams credential (${field}) is unavailable`);
      }
      const val = await secrets.resolveSecretValue(
        companyId,
        ref.secretId,
        ref.versionSelector ?? "latest",
        {
          consumerType: "tool_connection",
          consumerId: row.connection.id,
          configPath: ref.configPath,
          actorType: "system",
          actorId: null,
        },
      );
      return [field, val] as const;
    }),
  );
  const resolvedCreds: Record<string, string> = Object.fromEntries(resolvedPairs);

  const normalized = normalizeMicrosoftTeamsCredentialIds(resolvedCreds);
  const client = createMicrosoftTeamsClient(
    db,
    {
      companyId,
      endpointId,
      tenantId: normalized.tenantId,
      clientId: normalized.clientId,
      clientSecret: normalized.clientSecret,
    },
    fetchImpl,
  );

  const [botTokenOutcome, graphTokenOutcome, resources] = await Promise.all([
    client.mintAccessToken("bot").then(
      () => true,
      () => false,
    ),
    client.mintAccessToken("graph").then(
      () => true,
      () => false,
    ),
    db
      .select()
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, companyId),
          eq(chatEndpointResources.endpointId, endpointId),
          eq(chatEndpointResources.availability, "available"),
        ),
      )
      .limit(10),
  ]);

  const sampleChannel = resources.find((r) => r.type === "channel") ?? null;
  const sampleGroupChat =
    resources.find((r) => r.type === "group_chat") ?? null;

  type RscProbeStatus = "granted" | "missing" | "unverified";
  const classifyProbeError = (err: unknown): RscProbeStatus =>
    err instanceof HttpError &&
    teamsObject(err.details).code === "teams_rsc_permission_missing"
      ? "missing"
      : "unverified";

  let channelMessageStatus: RscProbeStatus = "unverified";
  let channelSettingsStatus: RscProbeStatus = "unverified";
  let chatMessageStatus: RscProbeStatus = "unverified";

  if (graphTokenOutcome && sampleChannel) {
    const channelCtx = await client
      .resolveChannelContext(sampleChannel.providerResourceId)
      .catch(() => null);
    if (channelCtx) {
      const [msgProbe, settingsProbe] = await Promise.all([
        client
          .listGraphChannelMessages({
            aadGroupId: channelCtx.teamId,
            channelId: channelCtx.channelId,
            top: 1,
          })
          .then<RscProbeStatus, RscProbeStatus>(
            () => "granted",
            classifyProbeError,
          ),
        client
          .getGraphChannel({
            aadGroupId: channelCtx.teamId,
            channelId: channelCtx.channelId,
          })
          .then<RscProbeStatus, RscProbeStatus>(
            () => "granted",
            classifyProbeError,
          ),
      ]);
      channelMessageStatus = msgProbe;
      channelSettingsStatus = settingsProbe;
    }
  }

  if (graphTokenOutcome && sampleGroupChat) {
    chatMessageStatus = await client
      .listGraphChatMessages({
        chatId: sampleGroupChat.providerResourceId,
        top: 1,
      })
      .then<RscProbeStatus, RscProbeStatus>(
        () => "granted",
        classifyProbeError,
      );
  }

  const rscPermissions: MicrosoftTeamsToolCapabilities["rscPermissions"] = [
    {
      permission: "ChannelMessage.Read.Group",
      scope: "team",
      status: channelMessageStatus,
      detail:
        channelMessageStatus === "granted"
          ? "Channel history, thread, and search reads are active."
          : channelMessageStatus === "missing"
            ? "Missing on the tested team installation. Re-download and update the Teams app package (.zip) in that team."
            : "Verified per team when the bot is installed in a team channel.",
    },
    {
      permission: "ChannelSettings.Read.Group",
      scope: "team",
      status:
        channelSettingsStatus === "granted" ? "granted" : "unverified",
      detail:
        channelSettingsStatus === "granted"
          ? "Graph channel metadata and standard/private/shared classification are active."
          : "Optional Graph channel-metadata enrichment; Paperclip falls back to Bot Framework Connector v3 channel metadata when absent.",
    },
    {
      permission: "ChatMessage.Read.Chat",
      scope: "chat",
      status: chatMessageStatus,
      detail:
        chatMessageStatus === "granted"
          ? "Group chat message history and search reads are active."
          : chatMessageStatus === "missing"
            ? "Missing on the tested group chat installation. Re-upload the updated Teams app package (.zip) to that group chat."
            : "Verified per group chat when the bot is installed in a group chat.",
    },
  ];

  const missingPermissions = rscPermissions
    .filter(
      (entry) =>
        entry.status === "missing" &&
        entry.permission !== "ChannelSettings.Read.Group",
    )
    .map((entry) => entry.permission);

  return {
    botTokenAvailable: botTokenOutcome,
    graphTokenAvailable: graphTokenOutcome,
    rscPermissions,
    missingPermissions,
    limitations: [
      "1:1 personal DM history reads use Paperclip's admitted DM transcript because Microsoft Graph RSC (ChatMessage.Read.Chat) covers group chats and channels without tenant-wide Chat.Read.All admin consent.",
      "SharePoint and OneDrive attachments in channels and group chats return metadata only without fetching external file bytes.",
      "Native binary file uploads (teams_upload_file) use Teams file-consent cards in 1:1 personal DMs with the linked requester.",
    ],
    tools: MICROSOFT_TEAMS_TOOLS.map((tool) => {
      let available: boolean | null = null;
      if (tool.transport === "durable_receipt") {
        available = true;
      } else if (tool.transport === "bot_framework") {
        available = botTokenOutcome;
      } else if (!graphTokenOutcome) {
        available = false;
      } else if (
        tool.scopes.length > 0 &&
        tool.scopes.every((group) =>
          group
            .split("|")
            .every((perm) => missingPermissions.includes(perm)),
        )
      ) {
        available = false;
      } else if (
        channelMessageStatus === "granted" ||
        chatMessageStatus === "granted"
      ) {
        available = true;
      }
      return {
        name: tool.name,
        description: tool.description,
        risk: tool.risk,
        available,
      };
    }),
  };
}

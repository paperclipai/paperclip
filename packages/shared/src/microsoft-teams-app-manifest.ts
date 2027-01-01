import type {
  MicrosoftTeamsAppConfiguration,
  MicrosoftTeamsAppManifest,
  MicrosoftTeamsRscPermissionName,
} from "./types/chat-channels.js";
import {
  microsoftTeamsAppConfigurationSchema,
  microsoftTeamsCredentialIdSchema,
} from "./validators/chat-channels.js";

export const MICROSOFT_TEAMS_APP_RSC_PERMISSIONS: ReadonlyArray<{
  name: MicrosoftTeamsRscPermissionName;
  type: "Application";
}> = [
  { name: "ChannelMessage.Read.Group", type: "Application" },
  { name: "ChatMessage.Read.Chat", type: "Application" },
  { name: "ChannelSettings.Read.Group", type: "Application" },
] as const;

const LOCAL_LOOPBACK_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0.0.0.0",
]);

/**
 * Validates that a Paperclip messaging endpoint URL uses a public HTTPS DNS
 * hostname suitable for Azure Bot Service webhook delivery and Teams app
 * manifest `validDomains` entries (rejecting plain HTTP, loopback, `.localhost`,
 * `.local`, and raw IPv4/IPv6 literals).
 */
export function parseMicrosoftTeamsPublicHttpsEndpoint(
  urlValue: string | null | undefined,
): { origin: string; host: string } | null {
  if (!urlValue) return null;
  try {
    const parsed = new URL(urlValue);
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      LOCAL_LOOPBACK_HOSTS.has(host) ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.includes(":") ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
    ) {
      return null;
    }
    return { origin: parsed.origin, host };
  } catch {
    return null;
  }
}

function parseSemverTriplet(value: string | null | undefined): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec((value ?? "").trim());
  if (!match) return [1, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareMicrosoftTeamsAppVersions(
  left: string | null | undefined,
  right: string | null | undefined,
): number {
  const [lMajor, lMinor, lPatch] = parseSemverTriplet(left);
  const [rMajor, rMinor, rPatch] = parseSemverTriplet(right);
  if (lMajor !== rMajor) return lMajor - rMajor;
  if (lMinor !== rMinor) return lMinor - rMinor;
  return lPatch - rPatch;
}

export function bumpMicrosoftTeamsAppVersion(
  version?: string | null,
): string {
  const [major, minor, patch] = parseSemverTriplet(version);
  return `${major}.${minor}.${patch + 1}`;
}

export function defaultMicrosoftTeamsAppConfiguration(
  agentName: string,
): MicrosoftTeamsAppConfiguration {
  const cleanName = agentName.trim().replace(/\s+/g, " ") || "Paperclip";
  const shortName = cleanName.slice(0, 30);
  const fullName = (
    cleanName.length <= 88 ? `${cleanName} (Paperclip)` : cleanName
  ).slice(0, 100);
  const shortDescription =
    `Talk to ${shortName} and manage work in Paperclip.`.slice(0, 80);
  const fullDescription = `${shortName} connects Microsoft Teams conversations to Paperclip. Installing this app in a team or group chat grants Teams resource-specific permissions so the bot can read installed team channel metadata and receive messages in that installed team or group chat without requiring an @mention on every reply; Paperclip retains and acts only on messages allowed by your Paperclip connection settings.`;
  return {
    shortName,
    fullName,
    shortDescription,
    fullDescription,
    version: "1.0.0",
  };
}

export function buildMicrosoftTeamsAppManifest(input: {
  clientId: string;
  app?: Partial<MicrosoftTeamsAppConfiguration> | null;
  agentName?: string | null;
  messagingEndpoint?: string | null;
  version?: string;
  allowPlaceholderClientId?: boolean;
}): MicrosoftTeamsAppManifest {
  const trimmedClientId = input.clientId.trim();
  const parsedClientId = microsoftTeamsCredentialIdSchema.safeParse(trimmedClientId);
  if (!parsedClientId.success && !input.allowPlaceholderClientId) {
    throw new Error(
      "Microsoft Teams app manifest requires a canonical Entra Application (client) ID UUID",
    );
  }
  const clientId = parsedClientId.success
    ? parsedClientId.data
    : trimmedClientId || "<application-client-id>";
  const defaults = defaultMicrosoftTeamsAppConfiguration(input.agentName ?? "");
  const candidateVersion =
    input.version?.trim() || input.app?.version?.trim() || defaults.version || "1.0.0";
  const resolvedApp = microsoftTeamsAppConfigurationSchema.parse({
    shortName: input.app?.shortName?.trim() || defaults.shortName,
    fullName: input.app?.fullName?.trim() || defaults.fullName,
    shortDescription:
      input.app?.shortDescription?.trim() || defaults.shortDescription,
    fullDescription:
      input.app?.fullDescription?.trim() || defaults.fullDescription,
    version: candidateVersion,
  });
  const publicHttps = parseMicrosoftTeamsPublicHttpsEndpoint(
    input.messagingEndpoint,
  );
  return {
    $schema:
      "https://developer.microsoft.com/en-us/json-schemas/teams/v1.25/MicrosoftTeams.schema.json",
    manifestVersion: "1.25",
    version: resolvedApp.version ?? "1.0.0",
    id: clientId,
    supportsChannelFeatures: "tier1",
    developer: {
      name: "Paperclip",
      websiteUrl: publicHttps?.origin ?? "https://paperclip.ing",
      privacyUrl: "https://paperclip.ing/privacy",
      termsOfUseUrl: "https://paperclip.ing/terms",
    },
    name: {
      short: resolvedApp.shortName,
      full: resolvedApp.fullName,
    },
    description: {
      short: resolvedApp.shortDescription,
      full: resolvedApp.fullDescription,
    },
    icons: {
      color: "color.png",
      outline: "outline.png",
    },
    accentColor: "#2563EB",
    bots: [
      {
        botId: clientId,
        scopes: ["personal", "team", "groupChat"],
        supportsFiles: true,
        isNotificationOnly: false,
        commandLists: [
          {
            scopes: ["personal", "team", "groupChat"],
            commands: [
              {
                title: "/connect",
                description: "Connect your Microsoft Teams account to Paperclip",
              },
              {
                title: "/status",
                description: "Show the active Paperclip task status",
              },
              {
                title: "/new",
                description: "Start a new Paperclip task conversation",
              },
              {
                title: "/close",
                description: "Close the active chat conversation",
              },
            ],
          },
        ],
      },
    ],
    permissions: ["identity", "messageTeamMembers"],
    validDomains: publicHttps ? [publicHttps.host] : [],
    webApplicationInfo: {
      id: clientId,
      resource: "https://paperclip.ing",
    },
    authorization: {
      permissions: {
        resourceSpecific: MICROSOFT_TEAMS_APP_RSC_PERMISSIONS.map((entry) => ({
          name: entry.name,
          type: entry.type,
        })),
      },
    },
  };
}

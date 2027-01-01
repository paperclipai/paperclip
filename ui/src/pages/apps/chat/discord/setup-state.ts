import type { ChatEndpoint } from "@/api/chatEndpoints";

export const DISCORD_SETUP_STEP_LABELS = [
  "Choose agent",
  "Create & install bot",
  "Connect account",
  "Allowed channels",
  "Try it",
] as const;

export const DISCORD_BOT_PERMISSIONS = "309237763136";

const DISCORD_SNOWFLAKE_PATTERN = /^[1-9][0-9]{16,19}$/;
const HEX_64_PATTERN = /^[a-f0-9]{64}$/i;
const OAUTH_CLIENT_SECRET_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const DISCORD_BOT_TOKEN_PATTERN =
  /^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}$/;

export interface DiscordFieldValidation {
  valid: boolean;
  error: string | null;
}

export function validateDiscordApplicationId(
  value: string,
): DiscordFieldValidation {
  const trimmed = value.trim();
  if (!trimmed) return { valid: false, error: null };
  if (HEX_64_PATTERN.test(trimmed)) {
    return {
      valid: false,
      error:
        "That looks like a Discord Public Key (64 hex characters), not an Application ID. Copy the numeric Application ID from General Information.",
    };
  }
  if (!DISCORD_SNOWFLAKE_PATTERN.test(trimmed)) {
    return {
      valid: false,
      error:
        "Application ID must be a 17–20 digit numeric Discord ID from General Information.",
    };
  }
  return { valid: true, error: null };
}

export function validateDiscordGuildId(value: string): DiscordFieldValidation {
  const trimmed = value.trim();
  if (!trimmed) return { valid: false, error: null };
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return {
      valid: false,
      error:
        "Paste the numeric Server ID, not a Discord invite or channel URL. Enable Developer Mode in Discord, right-click your server icon, and choose Copy Server ID.",
    };
  }
  if (!DISCORD_SNOWFLAKE_PATTERN.test(trimmed)) {
    return {
      valid: false,
      error:
        "Server ID must be a 17–20 digit numeric Discord ID (right-click your server icon → Copy Server ID).",
    };
  }
  return { valid: true, error: null };
}

/**
 * Validate Discord Bot token format locally and detect common Developer Portal
 * credential mix-ups (Ed25519 Public Key or OAuth2 Client Secret).
 * Never echo the pasted secret value in error messages.
 */
export function validateDiscordBotToken(value: string): DiscordFieldValidation {
  const trimmed = value.trim();
  if (!trimmed) return { valid: false, error: null };
  if (/\s/.test(trimmed)) {
    return {
      valid: false,
      error:
        "Bot tokens cannot contain spaces. Copy the Bot Token from the Bot tab in the Discord Developer Portal.",
    };
  }
  if (HEX_64_PATTERN.test(trimmed)) {
    return {
      valid: false,
      error:
        "That looks like the 64-character Public Key from General Information, not the Bot Token. Open the Bot tab and click Reset Token to copy the Bot Token.",
    };
  }
  if (DISCORD_SNOWFLAKE_PATTERN.test(trimmed)) {
    return {
      valid: false,
      error:
        "That looks like a numeric Discord ID, not a Bot Token. Open the Bot tab and copy the Bot Token.",
    };
  }
  if (
    !trimmed.includes(".") &&
    OAUTH_CLIENT_SECRET_PATTERN.test(trimmed)
  ) {
    return {
      valid: false,
      error:
        "That looks like an OAuth2 Client Secret (32 characters without dots), not a Bot Token. Open the Bot tab and click Reset Token to copy the Bot Token.",
    };
  }
  if (!DISCORD_BOT_TOKEN_PATTERN.test(trimmed)) {
    return {
      valid: false,
      error:
        "Discord Bot Tokens have three dot-separated segments. Open the Bot tab in the Discord Developer Portal and click Reset Token.",
    };
  }
  return { valid: true, error: null };
}

export function discordBotInstallUrl(
  applicationId: string,
  guildId?: string,
): string | null {
  const cleanAppId = applicationId.trim();
  if (!DISCORD_SNOWFLAKE_PATTERN.test(cleanAppId)) return null;
  const cleanGuildId = guildId?.trim() ?? "";
  const guildQuery = DISCORD_SNOWFLAKE_PATTERN.test(cleanGuildId)
    ? `&guild_id=${encodeURIComponent(cleanGuildId)}&disable_guild_select=true`
    : "";
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(cleanAppId)}&permissions=${DISCORD_BOT_PERMISSIONS}&scope=bot${guildQuery}`;
}

export function discordServerLink(guildId?: string | null): string {
  const clean = guildId?.trim();
  return clean && DISCORD_SNOWFLAKE_PATTERN.test(clean)
    ? `https://discord.com/channels/${encodeURIComponent(clean)}`
    : "https://discord.com/channels/@me";
}

export function discordSetupState(input: {
  endpoint: ChatEndpoint | null;
  repairing: boolean;
  identityReady: boolean;
  allowIdentitySkip: boolean;
  channelsVisited: boolean;
}) {
  const {
    endpoint,
    repairing,
    identityReady,
    allowIdentitySkip,
    channelsVisited,
  } = input;

  if (!endpoint) {
    return {
      labels: [...DISCORD_SETUP_STEP_LABELS],
      availableStep: 0,
      defaultStep: 0,
    };
  }

  const verified =
    Boolean(endpoint.botExternalId && endpoint.providerAccountId) &&
    (endpoint.setup?.step === "test" || endpoint.setup?.step === "complete");

  if (!verified || repairing) {
    return {
      labels: [...DISCORD_SETUP_STEP_LABELS],
      availableStep: verified ? 4 : 1,
      defaultStep: 1,
    };
  }

  const canAdvancePastIdentity = identityReady || allowIdentitySkip;
  if (!canAdvancePastIdentity) {
    return {
      labels: [...DISCORD_SETUP_STEP_LABELS],
      availableStep: 2,
      defaultStep: 2,
    };
  }

  if (!channelsVisited && endpoint.status !== "active") {
    return {
      labels: [...DISCORD_SETUP_STEP_LABELS],
      availableStep: 4,
      defaultStep: 3,
    };
  }

  return {
    labels: [...DISCORD_SETUP_STEP_LABELS],
    availableStep: 4,
    defaultStep: 4,
  };
}

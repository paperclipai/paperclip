import type { ChatEndpoint } from "@/api/chatEndpoints";

export const TELEGRAM_SETUP_LABELS = [
  "Choose agent",
  "Create bot & connect",
  "Bot avatar",
  "Connect your Telegram account",
  "Try it",
] as const;

export const TELEGRAM_SETUP_LABELS_AUTO_AVATAR = [
  "Choose agent",
  "Create bot & connect",
  "Connect your Telegram account",
  "Try it",
] as const;

export type TelegramSetupStepKind =
  | "agent"
  | "connect"
  | "avatar"
  | "identity"
  | "try";

export interface TelegramTokenValidation {
  valid: boolean;
  error: string | null;
}

const TELEGRAM_BOT_TOKEN_PATTERN = /^\d{5,15}:[A-Za-z0-9_-]{30,}$/;

/**
 * Local BotFather token validation. Detects common paste mix-ups without ever
 * echoing the pasted secret back into the message.
 */
export function validateTelegramBotToken(raw: string): TelegramTokenValidation {
  const value = raw.trim();
  if (!value) return { valid: false, error: null };
  if (/^(xox[a-z]-|xapp-)/i.test(value)) {
    return {
      valid: false,
      error:
        "That looks like a Slack token, not a Telegram bot token. Copy the HTTP API token from @BotFather.",
    };
  }
  if (/^@|^https?:\/\/|^t\.me\//i.test(value)) {
    return {
      valid: false,
      error:
        "Paste the HTTP API token from @BotFather (digits, a colon, and letters/numbers), not the bot username or t.me link.",
    };
  }
  if (!TELEGRAM_BOT_TOKEN_PATTERN.test(value)) {
    return {
      valid: false,
      error:
        "Telegram bot tokens look like 123456789:ABCdef... Copy the full HTTP API token from @BotFather.",
    };
  }
  return { valid: true, error: null };
}

const SUPPORTED_TELEGRAM_WEBHOOK_PORTS = new Set(["", "80", "88", "443", "8443"]);

const LOCAL_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

export function telegramWebhookUrlSupport(webhookUrl: string | null | undefined):
  | "supported"
  | "unconfigured"
  | "unsupported" {
  if (!webhookUrl) return "unconfigured";
  try {
    const parsed = new URL(webhookUrl);
    if (
      parsed.protocol === "http:" &&
      LOCAL_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      return "unconfigured";
    }
    if (
      parsed.protocol === "https:" &&
      SUPPORTED_TELEGRAM_WEBHOOK_PORTS.has(parsed.port)
    ) {
      return "supported";
    }
    return "unsupported";
  } catch {
    return "unsupported";
  }
}

export function telegramBotLink(botUsername: string | null | undefined, startParam?: string): string {
  const clean = botUsername?.replace(/^@/, "").trim();
  if (!clean) return "https://t.me/BotFather";
  const base = `https://t.me/${encodeURIComponent(clean)}`;
  return startParam ? `${base}?start=${encodeURIComponent(startParam)}` : base;
}

export function telegramSetupState(input: {
  endpoint: ChatEndpoint | null;
  repairing: boolean;
  avatarDone: boolean;
  identityReady: boolean;
  allowIdentitySkip?: boolean;
}) {
  const {
    endpoint,
    repairing,
    avatarDone,
    identityReady,
    allowIdentitySkip = false,
  } = input;
  const complete = !repairing && endpoint?.setup?.step === "complete";
  const connected =
    !repairing &&
    Boolean(endpoint?.providerAccountId) &&
    (endpoint?.setup?.step === "test" || endpoint?.setup?.step === "complete");
  const avatarAutoSynced = Boolean(endpoint?.setup?.avatarSyncedAt);

  if (avatarAutoSynced) {
    const stepKinds: TelegramSetupStepKind[] = [
      "agent",
      "connect",
      "identity",
      "try",
    ];
    const availableStep = !endpoint
      ? 0
      : !connected
        ? 1
        : complete || identityReady || allowIdentitySkip
          ? 3
          : 2;
    const defaultStep = !endpoint
      ? 0
      : !connected
        ? 1
        : complete
          ? 3
          : !identityReady
            ? 2
            : 3;

    return {
      labels: [...TELEGRAM_SETUP_LABELS_AUTO_AVATAR],
      stepKinds,
      avatarAutoSynced,
      connected,
      complete,
      availableStep,
      defaultStep,
    };
  }

  const stepKinds: TelegramSetupStepKind[] = [
    "agent",
    "connect",
    "avatar",
    "identity",
    "try",
  ];
  const availableStep = !endpoint
    ? 0
    : !connected
      ? 1
      : complete || identityReady || allowIdentitySkip
        ? 4
        : 3;

  const defaultStep = !endpoint
    ? 0
    : !connected
      ? 1
      : complete
        ? 4
        : !avatarDone
          ? 2
          : !identityReady
            ? 3
            : 4;

  return {
    labels: [...TELEGRAM_SETUP_LABELS],
    stepKinds,
    avatarAutoSynced,
    connected,
    complete,
    availableStep,
    defaultStep,
  };
}

function avatarStorageKey(companyId: string, endpointId: string): string {
  return `paperclip:telegram-avatar-done:${companyId}:${endpointId}`;
}

export function readTelegramAvatarDone(companyId: string, endpointId: string): boolean {
  try {
    return window.localStorage.getItem(avatarStorageKey(companyId, endpointId)) === "1";
  } catch {
    return false;
  }
}

export function markTelegramAvatarDone(companyId: string, endpointId: string): void {
  try {
    window.localStorage.setItem(avatarStorageKey(companyId, endpointId), "1");
  } catch {
    // Ignore storage unavailability in restricted browser contexts.
  }
}

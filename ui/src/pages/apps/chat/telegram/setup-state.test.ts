import { describe, expect, it } from "vitest";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import {
  TELEGRAM_SETUP_LABELS,
  TELEGRAM_SETUP_LABELS_AUTO_AVATAR,
  telegramBotLink,
  telegramSetupState,
  telegramWebhookUrlSupport,
  validateTelegramBotToken,
} from "./setup-state";

function makeEndpoint(overrides?: Partial<ChatEndpoint>): ChatEndpoint {
  return {
    id: "ep-1",
    companyId: "company-1",
    provider: "telegram",
    status: "draft",
    assignedAgentId: "agent-1",
    assignedAgentName: "Ada",
    allowUnlinkedPeople: true,
    setup: {
      step: "provider_setup",
    },
    ...overrides,
  };
}

describe("Telegram setup state and validation", () => {
  it("validates BotFather tokens and catches common mix-ups without echoing secrets", () => {
    expect(validateTelegramBotToken("")).toEqual({ valid: false, error: null });

    const validToken = "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
    expect(validateTelegramBotToken(validToken)).toEqual({
      valid: true,
      error: null,
    });

    const slackSecret = "xoxb-secret-canary-token-12345";
    const slackCheck = validateTelegramBotToken(slackSecret);
    expect(slackCheck.valid).toBe(false);
    expect(slackCheck.error).toContain("Slack token");
    expect(slackCheck.error).not.toContain(slackSecret);

    const handleCheck = validateTelegramBotToken("@my_agent_bot");
    expect(handleCheck.valid).toBe(false);
    expect(handleCheck.error).not.toContain("@my_agent_bot");

    const linkCheck = validateTelegramBotToken("https://t.me/my_agent_bot");
    expect(linkCheck.valid).toBe(false);
    expect(linkCheck.error).not.toContain("my_agent_bot");
  });

  it("classifies webhook URL support accurately", () => {
    expect(telegramWebhookUrlSupport(null)).toBe("unconfigured");
    expect(telegramWebhookUrlSupport(undefined)).toBe("unconfigured");
    expect(telegramWebhookUrlSupport("http://localhost:3100/api/chat-webhooks/abc/telegram")).toBe("unconfigured");
    expect(telegramWebhookUrlSupport("https://example.com/api/chat-webhooks/abc/telegram")).toBe("supported");
    expect(telegramWebhookUrlSupport("https://example.com:8443/api/chat-webhooks/abc/telegram")).toBe("supported");
    expect(telegramWebhookUrlSupport("http://example.com/api/chat-webhooks/abc/telegram")).toBe("unsupported");
    expect(telegramWebhookUrlSupport("https://example.com:3100/api/chat-webhooks/abc/telegram")).toBe("unsupported");
  });

  it("advances across the 5 setup steps cleanly", () => {
    expect(TELEGRAM_SETUP_LABELS).toHaveLength(5);

    expect(
      telegramSetupState({ endpoint: null, repairing: false, avatarDone: false, identityReady: false }),
    ).toMatchObject({ availableStep: 0, defaultStep: 0, connected: false });

    const draft = makeEndpoint();
    expect(
      telegramSetupState({ endpoint: draft, repairing: false, avatarDone: false, identityReady: false }),
    ).toMatchObject({ availableStep: 1, defaultStep: 1, connected: false });

    const verified = makeEndpoint({
      status: "verifying",
      providerAccountId: "123456",
      botUsername: "ada_bot",
      setup: { step: "test", webhookVerifiedAt: "2026-12-08T00:00:00Z" },
    });
    expect(
      telegramSetupState({ endpoint: verified, repairing: false, avatarDone: false, identityReady: false }),
    ).toMatchObject({ availableStep: 3, defaultStep: 2, connected: true });
    expect(
      telegramSetupState({ endpoint: verified, repairing: false, avatarDone: true, identityReady: false }),
    ).toMatchObject({ availableStep: 3, defaultStep: 3, connected: true });
    expect(
      telegramSetupState({ endpoint: verified, repairing: false, avatarDone: true, identityReady: true }),
    ).toMatchObject({ availableStep: 4, defaultStep: 4, connected: true });

    expect(
      telegramSetupState({ endpoint: verified, repairing: true, avatarDone: true, identityReady: true }),
    ).toMatchObject({ availableStep: 1, defaultStep: 1, connected: false });

    expect(
      telegramSetupState({
        endpoint: verified,
        repairing: false,
        avatarDone: true,
        identityReady: false,
        allowIdentitySkip: true,
      }),
    ).toMatchObject({ availableStep: 4, defaultStep: 3, connected: true });
  });

  it("skips the manual Bot avatar step (4-step wizard) when avatarSyncedAt is set", () => {
    expect(TELEGRAM_SETUP_LABELS_AUTO_AVATAR).toHaveLength(4);
    const synced = makeEndpoint({
      status: "verifying",
      providerAccountId: "123456",
      botUsername: "ada_bot",
      setup: {
        step: "test",
        webhookVerifiedAt: "2026-12-08T00:00:00Z",
        avatarSyncedAt: "2026-12-08T00:00:01Z",
      },
    });
    expect(
      telegramSetupState({
        endpoint: synced,
        repairing: false,
        avatarDone: false,
        identityReady: false,
      }),
    ).toMatchObject({
      labels: [...TELEGRAM_SETUP_LABELS_AUTO_AVATAR],
      avatarAutoSynced: true,
      availableStep: 2,
      defaultStep: 2,
      connected: true,
    });
    expect(
      telegramSetupState({
        endpoint: synced,
        repairing: false,
        avatarDone: false,
        identityReady: true,
      }),
    ).toMatchObject({
      avatarAutoSynced: true,
      availableStep: 3,
      defaultStep: 3,
      connected: true,
    });
  });

  it("builds safe t.me links with optional start deep-link parameter", () => {
    expect(telegramBotLink("@ada_bot")).toBe("https://t.me/ada_bot");
    expect(telegramBotLink("@ada_bot", "connect")).toBe("https://t.me/ada_bot?start=connect");
    expect(telegramBotLink(null)).toBe("https://t.me/BotFather");
  });
});

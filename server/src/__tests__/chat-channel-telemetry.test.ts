import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatProvider } from "@paperclipai/shared";

const cloudEvents = vi.hoisted(
  () =>
    [] as Array<{
      event: string;
      properties: Record<string, unknown> | undefined;
      context: { userId?: string | null; companyId?: string | null } | undefined;
    }>,
);

const shouldThrow = vi.hoisted(() => ({ value: false }));
const telemetryClientSalt = vi.hoisted(() => ({ value: "test-install-secret-salt" as string | null }));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () =>
    telemetryClientSalt.value
      ? {
          hashPrivateRef: (value: string) =>
            createHash("sha256")
              .update(telemetryClientSalt.value! + value)
              .digest("hex")
              .slice(0, 16),
        }
      : null,
  trackCloudPostHogEvent: (
    event: string,
    properties?: Record<string, unknown>,
    context?: { userId?: string | null; companyId?: string | null },
  ) => {
    if (shouldThrow.value) {
      throw new Error("simulated PostHog failure");
    }
    cloudEvents.push({ event, properties, context });
  },
}));

import {
  CHAT_CHANNEL_CONNECTED_EVENT,
  CHAT_CHANNEL_DISCONNECTED_EVENT,
  CHAT_CHANNEL_MESSAGE_EVENT,
  classifyOutboundChatMessageKind,
  emitChatChannelConnectedAfterCommit,
  emitChatChannelDisconnectedAfterCommit,
  emitChatChannelMessageAfterCommit,
  hashExternalChatUserId,
  resolveChatChannelSetupMethod,
  type ChatChannelTelemetryEndpoint,
} from "../services/chat-channels/telemetry.js";
import { buildCloudDirectEvent } from "../services/posthog-direct/event-shape.js";

function makeEndpoint(
  overrides: Partial<ChatChannelTelemetryEndpoint> = {},
): ChatChannelTelemetryEndpoint {
  return {
    id: "endpoint-1",
    companyId: "company-1",
    provider: "slack",
    assignedAgentId: "agent-1",
    sponsorUserId: "user-sponsor",
    deploymentMode: "direct",
    publicationMode: "automatic",
    setup: { step: "complete" },
    ...overrides,
  };
}

describe("chat channel PostHog telemetry", () => {
  beforeEach(() => {
    cloudEvents.length = 0;
    shouldThrow.value = false;
    telemetryClientSalt.value = "test-install-secret-salt";
  });

  describe("chat_channel.connected", () => {
    it("emits normalized properties for Slack, GitHub, AgentMail, Discord, Telegram, and future providers", () => {
      const cases: Array<{
        endpoint: ChatChannelTelemetryEndpoint;
        setupMethod?: string;
        expectedTransport: string;
        expectedSetupMethod: string;
      }> = [
        {
          endpoint: makeEndpoint({
            provider: "slack",
            setup: { step: "complete", slackSetupMethod: "managed" },
          }),
          expectedTransport: "chat_sdk",
          expectedSetupMethod: "managed",
        },
        {
          endpoint: makeEndpoint({
            provider: "github",
            setup: {
              step: "complete",
              github: { stage: "test", cloudRegistrationId: "reg-1" },
            },
          }),
          expectedTransport: "chat_sdk",
          expectedSetupMethod: "cloud",
        },
        {
          endpoint: makeEndpoint({
            provider: "github",
            setup: { step: "complete" },
          }),
          expectedTransport: "chat_sdk",
          expectedSetupMethod: "manual",
        },
        {
          endpoint: makeEndpoint({ provider: "agentmail" }),
          setupMethod: "webhook",
          expectedTransport: "rest_api",
          expectedSetupMethod: "webhook",
        },
        {
          endpoint: makeEndpoint({ provider: "discord" }),
          expectedTransport: "chat_sdk",
          expectedSetupMethod: "standard",
        },
        {
          endpoint: makeEndpoint({ provider: "telegram" }),
          expectedTransport: "chat_sdk",
          expectedSetupMethod: "standard",
        },
        {
          endpoint: makeEndpoint({ provider: "speko" }),
          expectedTransport: "voice",
          expectedSetupMethod: "standard",
        },
        {
          // Future provider added to ChatProvider works without per-provider hooks
          endpoint: makeEndpoint({ provider: "whatsapp" as ChatProvider }),
          expectedTransport: "chat_sdk",
          expectedSetupMethod: "standard",
        },
      ];

      for (const testCase of cases) {
        cloudEvents.length = 0;
        emitChatChannelConnectedAfterCommit({
          endpoint: testCase.endpoint,
          transition: "activated",
          setupMethod: testCase.setupMethod,
          actorUserId: "user-1",
          testSkipped: false,
        });

        expect(cloudEvents).toEqual([
          {
            event: CHAT_CHANNEL_CONNECTED_EVENT,
            properties: {
              provider: testCase.endpoint.provider,
              transport: testCase.expectedTransport,
              purpose: "channel",
              transition: "activated",
              setup_method: testCase.expectedSetupMethod,
              endpoint_id: "endpoint-1",
              agent_id: "agent-1",
              deployment_mode: "direct",
              publication_mode: "automatic",
              test_skipped: false,
            },
            context: {
              companyId: "company-1",
              userId: "user-1",
            },
          },
        ]);
      }
    });

    it("falls back to sponsorUserId and excludes local-board from userId attribution", () => {
      emitChatChannelConnectedAfterCommit({
        endpoint: makeEndpoint({ sponsorUserId: "user-sponsor" }),
        transition: "resumed",
      });
      expect(cloudEvents[0]?.context).toEqual({
        companyId: "company-1",
        userId: "user-sponsor",
      });

      cloudEvents.length = 0;
      emitChatChannelConnectedAfterCommit({
        endpoint: makeEndpoint({ sponsorUserId: "local-board" }),
        transition: "activated",
        actorUserId: "local-board",
      });
      expect(cloudEvents[0]?.context).toEqual({
        companyId: "company-1",
      });
    });

    it("sanitizes unsafe setupMethod overrides to fallback", () => {
      expect(
        resolveChatChannelSetupMethod(
          makeEndpoint({ provider: "discord" }),
          "https://secret.example/token?a=1",
        ),
      ).toBe("standard");
    });
  });

  describe("chat_channel.disconnected", () => {
    it.each(["paused", "removed", "revoked"] as const)(
      "emits chat_channel.disconnected for reason=%s",
      (reason) => {
        emitChatChannelDisconnectedAfterCommit({
          endpoint: makeEndpoint({ provider: "github" }),
          reason,
          previousStatus: "active",
          actorUserId: "user-2",
        });

        expect(cloudEvents).toEqual([
          {
            event: CHAT_CHANNEL_DISCONNECTED_EVENT,
            properties: {
              provider: "github",
              transport: "chat_sdk",
              purpose: "channel",
              reason,
              previous_status: "active",
              endpoint_id: "endpoint-1",
              agent_id: "agent-1",
              deployment_mode: "direct",
            },
            context: {
              companyId: "company-1",
              userId: "user-2",
            },
          },
        ]);
      },
    );
  });

  describe("chat_channel.message", () => {
    it("emits inbound linked-user messages with provider, issue_id, userId, and hashed external ID (no PII)", () => {
      const rawExternalId = "U012345SECRET";
      emitChatChannelMessageAfterCommit({
        endpoint: makeEndpoint({ provider: "slack" }),
        direction: "inbound",
        messageKind: "message",
        conversationId: "conv-1",
        issueId: "issue-1",
        actorKind: "linked_user",
        actorUserId: "user-42",
        externalUserId: rawExternalId,
        hasAttachments: true,
        isDm: false,
        isTest: false,
      });

      expect(cloudEvents).toHaveLength(1);
      const emitted = cloudEvents[0]!;
      expect(emitted.event).toBe(CHAT_CHANNEL_MESSAGE_EVENT);
      expect(emitted.context).toEqual({
        companyId: "company-1",
        userId: "user-42",
      });
      expect(emitted.properties).toEqual({
        provider: "slack",
        transport: "chat_sdk",
        direction: "inbound",
        message_kind: "message",
        endpoint_id: "endpoint-1",
        conversation_id: "conv-1",
        issue_id: "issue-1",
        task_id: "issue-1",
        agent_id: "agent-1",
        actor_kind: "linked_user",
        external_user_id_hash: hashExternalChatUserId({
          companyId: "company-1",
          provider: "slack",
          externalId: rawExternalId,
        }),
        has_attachments: true,
        is_dm: false,
        is_test: false,
      });

      // Ensure raw external ID never appears anywhere in serialized event payload
      const serialized = JSON.stringify(emitted);
      expect(serialized).not.toContain(rawExternalId);
      expect(emitted.properties?.external_user_id_hash).toMatch(/^[0-9a-f]{16}$/);
    });

    it("omits userId for unlinked external guests and hashes email addresses", () => {
      const rawEmail = "alice.customer@acme.example.com";
      emitChatChannelMessageAfterCommit({
        endpoint: makeEndpoint({ provider: "agentmail" }),
        direction: "inbound",
        messageKind: "email",
        conversationId: "conv-email-1",
        issueId: "issue-email-1",
        actorKind: "external_guest",
        externalUserId: rawEmail,
        hasAttachments: false,
        isDm: true,
      });

      expect(cloudEvents).toHaveLength(1);
      const emitted = cloudEvents[0]!;
      expect(emitted.context).toEqual({ companyId: "company-1" });
      expect(emitted.properties?.provider).toBe("agentmail");
      expect(emitted.properties?.transport).toBe("rest_api");
      expect(emitted.properties?.actor_kind).toBe("external_guest");
      expect(emitted.properties?.issue_id).toBe("issue-email-1");
      expect(JSON.stringify(emitted)).not.toContain("alice.customer");
      expect(JSON.stringify(emitted)).not.toContain("acme.example.com");

      // Verify PostHog direct event sets workspace distinct_id and disables person profile
      const direct = buildCloudDirectEvent(
        {
          event: emitted.event,
          occurredAt: "2026-12-10T20:00:00.000Z",
          properties: emitted.properties,
        },
        { companyId: emitted.context?.companyId ?? undefined },
        { stackId: "stack-1", environment: "production" },
      );
      expect(direct.distinct_id).toBe("workspace:stack-1");
      expect(direct.properties.$process_person_profile).toBe(false);
      expect(direct.properties.company_id).toBe("company-1");
      expect(direct.properties.provider).toBe("agentmail");
      expect(direct.properties.issue_id).toBe("issue-email-1");
    });

    it("emits outbound messages for GitHub and generic future providers", () => {
      const providers: ChatProvider[] = ["github", "whatsapp" as ChatProvider];
      for (const provider of providers) {
        cloudEvents.length = 0;
        emitChatChannelMessageAfterCommit({
          endpoint: makeEndpoint({ provider }),
          direction: "outbound",
          messageKind: "reply",
          conversationId: "conv-2",
          issueId: "issue-2",
          actorKind: "agent",
          actorUserId: "user-sponsor",
          hasAttachments: false,
          isTest: false,
          isEdit: true,
        });

        expect(cloudEvents).toEqual([
          {
            event: CHAT_CHANNEL_MESSAGE_EVENT,
            properties: {
              provider,
              transport: "chat_sdk",
              direction: "outbound",
              message_kind: "reply",
              endpoint_id: "endpoint-1",
              conversation_id: "conv-2",
              issue_id: "issue-2",
              task_id: "issue-2",
              agent_id: "agent-1",
              actor_kind: "agent",
              has_attachments: false,
              is_test: false,
              is_edit: true,
            },
            context: {
              companyId: "company-1",
              userId: "user-sponsor",
            },
          },
        ]);
      }
    });

    it("scopes external_user_id_hash by companyId and provider", () => {
      const h1 = hashExternalChatUserId({
        companyId: "company-1",
        provider: "slack",
        externalId: "U123",
      });
      const h2 = hashExternalChatUserId({
        companyId: "company-2",
        provider: "slack",
        externalId: "U123",
      });
      const h3 = hashExternalChatUserId({
        companyId: "company-1",
        provider: "discord",
        externalId: "U123",
      });
      expect(h1).toBeTruthy();
      expect(h1).not.toBe(h2);
      expect(h1).not.toBe(h3);
      expect(
        hashExternalChatUserId({
          companyId: "company-1",
          provider: "slack",
          externalId: "   ",
        }),
      ).toBeUndefined();

      // Must NOT match an unkeyed SHA-256 over public event fields
      const unkeyed = createHash("sha256")
        .update("company-1\0slack\0U123")
        .digest("hex")
        .slice(0, 16);
      expect(h1).not.toBe(unkeyed);

      // Must omit hash entirely when no telemetry client / install salt is available
      telemetryClientSalt.value = null;
      expect(
        hashExternalChatUserId({
          companyId: "company-1",
          provider: "agentmail",
          externalId: "alice@example.com",
        }),
      ).toBeUndefined();
    });
  });

  describe("classifyOutboundChatMessageKind", () => {
    it("classifies outbound publication payloads safely without reading text", () => {
      expect(
        classifyOutboundChatMessageKind({
          provider: "slack",
          idempotencyKey: "control:status:123",
          payload: {},
        }),
      ).toBe("control");
      expect(
        classifyOutboundChatMessageKind({
          provider: "slack",
          idempotencyKey: "pub:1",
          payload: { interactionId: "int-1" },
        }),
      ).toBe("interaction");
      expect(
        classifyOutboundChatMessageKind({
          provider: "slack",
          idempotencyKey: "pub:2",
          payload: { progressState: "working" },
        }),
      ).toBe("progress");
      expect(
        classifyOutboundChatMessageKind({
          provider: "speko",
          idempotencyKey: "pub:3",
          payload: {},
        }),
      ).toBe("voice");
      expect(
        classifyOutboundChatMessageKind({
          provider: "agentmail",
          idempotencyKey: "pub:4",
          payload: {},
        }),
      ).toBe("email");
      expect(
        classifyOutboundChatMessageKind({
          provider: "discord",
          idempotencyKey: "pub:5",
          payload: { attachmentIds: ["att-1"] },
        }),
      ).toBe("attachment");
      expect(
        classifyOutboundChatMessageKind({
          provider: "github",
          idempotencyKey: "pub:6",
          payload: {},
        }),
      ).toBe("reply");
    });
  });

  describe("non-fatal error isolation", () => {
    it("swallows synchronous PostHog errors so chat flows never fail", () => {
      shouldThrow.value = true;
      expect(() =>
        emitChatChannelConnectedAfterCommit({
          endpoint: makeEndpoint(),
          transition: "activated",
        }),
      ).not.toThrow();
      expect(() =>
        emitChatChannelDisconnectedAfterCommit({
          endpoint: makeEndpoint(),
          reason: "paused",
          previousStatus: "active",
        }),
      ).not.toThrow();
      expect(() =>
        emitChatChannelMessageAfterCommit({
          endpoint: makeEndpoint(),
          direction: "inbound",
          messageKind: "message",
          conversationId: "conv-1",
          issueId: "issue-1",
          actorKind: "linked_user",
          actorUserId: "user-1",
        }),
      ).not.toThrow();
    });
  });
});

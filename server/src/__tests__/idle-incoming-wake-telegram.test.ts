import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agents,
  chatActions,
  chatEndpoints,
  companies,
  createDb,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import type { InternalSetupState } from "../services/chat-channels/runtime-types.js";
import { readIdleSleepSafety } from "../services/idle-sleep-safety.js";
import { matchesTelegramWakeAdmission } from "../services/idle-telegram-wake-admission.js";
import { credentialFingerprint } from "../services/chat-channels/credential-fingerprint.js";
import {
  parseIdleCapabilities,
  type VerifiedIdleCapabilities,
} from "../services/idle-incoming-wake-capability.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const url = resolveExternalTestDatabaseUrl(
  "PAPERCLIP_INCOMING_WAKE_TEST_DATABASE_URL",
);
const support = url
  ? { supported: true }
  : await getEmbeddedPostgresTestSupport();

const OWNER_ID = "00000000-0000-4000-8000-000000000042";
const STACK_ID = "stack_telegram_test_01";
const CHALLENGE = "d".repeat(64);
const CAP_GEN = "e".repeat(64);
const WEBHOOK_SECRET = "tg_webhook_secret_token_high_entropy_123456";
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function verifiedTelegramCapabilities(): VerifiedIdleCapabilities {
  return parseIdleCapabilities({
    incomingWake: {
      version: 1,
      ownerId: OWNER_ID,
      generation: CAP_GEN,
      routes: ["telegram-webhook-http-v1"],
      telegramWebhookProof: { version: 1, challenge: CHALLENGE },
    },
  }) as VerifiedIdleCapabilities;
}

describe.skipIf(!support.supported)(
  "Telegram idle-sleep wake proof & safety",
  () => {
    let db!: Db;
    let stop: (() => Promise<void>) | null = null;
    let companyId = "";
    let agentId = "";
    let previousStackId: string | undefined;

    beforeAll(async () => {
      previousStackId = process.env.PAPERCLIP_CLOUD_STACK_ID;
      process.env.PAPERCLIP_CLOUD_STACK_ID = STACK_ID;
      if (url) {
        db = createDb(url);
      } else {
        const embedded = await startEmbeddedPostgresTestDatabase(
          "paperclip-telegram-wake-test-",
        );
        db = createDb(embedded.connectionString);
        stop = embedded.cleanup;
      }
    }, 120_000);

    afterAll(async () => {
      if (previousStackId === undefined) {
        delete process.env.PAPERCLIP_CLOUD_STACK_ID;
      } else {
        process.env.PAPERCLIP_CLOUD_STACK_ID = previousStackId;
      }
      await stop?.();
    });

    beforeEach(async () => {
      await db.delete(chatActions);
      await db.delete(chatEndpoints);
      await db.delete(toolConnections);
      await db.delete(toolApplications);
      await db.delete(agents);
      await db.delete(companies);

      companyId = randomUUID();
      agentId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Telegram Wake Co",
        issuePrefix: "TGW",
        status: "active",
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Telegram Agent",
        role: "general",
        status: "idle",
        adapterType: "process",
      });
    });

    async function seedTelegramEndpoint(opts: {
      status: "active" | "draft" | "archived";
      transport?: "webhook" | "long_polling";
      withSecretHash?: boolean;
      withVerifiedAt?: boolean;
      withStopReceipt?: boolean;
      withPendingMaintenance?: boolean;
    }) {
      const appId = randomUUID();
      const connectionId = randomUUID();
      const endpointId = randomUUID();
      const publicId = randomBytes(32).toString("base64url");
      const refs =
        opts.status === "archived"
          ? []
          : [
              {
                secretId: randomUUID(),
                configPath: "credentials.botToken",
                required: true,
              },
              {
                secretId: randomUUID(),
                configPath: "credentials.webhookSecret",
                required: true,
              },
            ];
      await db.insert(toolApplications).values({
        id: appId,
        companyId,
        applicationKey: `chat:telegram:${endpointId}`,
        name: `Telegram ${endpointId.slice(0, 8)}`,
        type: "chat",
        status: opts.status === "active" ? "active" : opts.status,
        metadata: { sourceTemplateKey: "telegram", purpose: "channel" },
      });
      await db.insert(toolConnections).values({
        id: connectionId,
        companyId,
        applicationId: appId,
        name: `Telegram Conn ${endpointId.slice(0, 8)}`,
        uid: `chat-telegram-${endpointId}`,
        connectionKind: "managed",
        connectionPurpose: "channel",
        ownership: "customer",
        transport: "chat_sdk",
        authKind: "api_key",
        credentialPolicy: "shared",
        status: opts.status,
        enabled: opts.status === "active",
        credentialSecretRefs: refs,
        config: { provider: "telegram" },
        transportConfig: {},
      });
      const setup: Record<string, unknown> = {
        step: opts.status === "active" ? "complete" : "provider_setup",
      };
      if (opts.status === "active") {
        setup.runtimeGeneration = 1;
        if (opts.transport) setup.telegramTransport = opts.transport;
        if (opts.withVerifiedAt !== false) {
          setup.webhookVerifiedAt = new Date().toISOString();
        }
        if (opts.withSecretHash !== false) {
          setup.webhookSecretSha256 = sha256(WEBHOOK_SECRET);
        }
      }
      await db.insert(chatEndpoints).values({
        id: endpointId,
        companyId,
        connectionId,
        provider: "telegram",
        publicId,
        status: opts.status,
        assignedAgentId: agentId,
        providerAccountId: opts.status === "draft" ? null : "123456789",
        botExternalId: opts.status === "draft" ? null : "123456789",
        activatedAt: opts.status === "active" ? new Date() : null,
        archivedAt: opts.status === "archived" ? new Date() : null,
        setup: setup as unknown as InternalSetupState,
      });
      if (opts.withStopReceipt) {
        const credFp = credentialFingerprint(refs);
        const webhookUrlSha256 = sha256(
          `https://example.paperclip.app/api/chat-webhooks/${publicId}/telegram`,
        );
        await db.insert(chatActions).values({
          companyId,
          endpointId,
          kind: "telegram_stop_subscription",
          providerActionId: `telegram-stop-subscription:1:${credFp}:${webhookUrlSha256}`,
          payload: {
            version: 1,
            botUserId: "123456789",
            runtimeGeneration: 1,
            credentialFingerprint: credFp,
            webhookUrlSha256,
          },
          status: "processed",
          result: { code: "telegram_stop_subscription_confirmed" },
        });
      }
      if (opts.withPendingMaintenance) {
        await db.insert(chatActions).values({
          companyId,
          endpointId,
          kind: "telegram_maintenance",
          providerActionId: "telegram_maintenance:remove_endpoint:1",
          payload: {
            version: 1,
            operation: "remove_endpoint",
            runtimeGeneration: 1,
            credentialFingerprint: credentialFingerprint(refs),
          },
          status: "received",
        });
      }
      return { endpointId, connectionId, publicId };
    }

    function readSafety() {
      const nowMs = Date.now();
      return readIdleSleepSafety(
        db,
        () => ({
          ownerId: OWNER_ID,
          draining: true,
          startedAt: new Date(nowMs - 1_000),
          expiresAt: new Date(nowMs + 300_000),
          activeRuns: 0,
          pendingWakes: 0,
        }),
        () => nowMs,
        OWNER_ID,
        async () => "none",
        undefined,
        undefined,
        false,
        false,
        { incomingWake: verifiedTelegramCapabilities() },
      );
    }

    it("certifies an active webhook Telegram endpoint and emits telegramWakeAdmission", async () => {
      const { publicId } = await seedTelegramEndpoint({
        status: "active",
        transport: "webhook",
        withSecretHash: true,
        withVerifiedAt: true,
        withStopReceipt: true,
      });

      const safety = await readSafety();
      expect(safety.backgroundWork).toBe("none");
      expect(safety.telegramWakeAdmission).toBeDefined();
      expect(safety.telegramWakeAdmission!.endpoints).toHaveLength(1);
      expect(
        matchesTelegramWakeAdmission(safety.telegramWakeAdmission!, {
          stackId: STACK_ID,
          publicId,
          token: WEBHOOK_SECRET,
        }),
      ).toBe(true);
      expect(
        matchesTelegramWakeAdmission(safety.telegramWakeAdmission!, {
          stackId: STACK_ID,
          publicId,
          token: "wrong-secret",
        }),
      ).toBe(false);
    });

    it("blocks sleep for active long_polling Telegram endpoints", async () => {
      await seedTelegramEndpoint({
        status: "active",
        transport: "long_polling",
        withSecretHash: false,
        withVerifiedAt: true,
        withStopReceipt: false,
      });

      const safety = await readSafety();
      expect(safety.backgroundWork).toBe("present");
    });

    it("blocks sleep when webhookSecretSha256 or stop_subscription receipt is missing", async () => {
      await seedTelegramEndpoint({
        status: "active",
        transport: "webhook",
        withSecretHash: false,
        withVerifiedAt: true,
        withStopReceipt: true,
      });
      expect((await readSafety()).backgroundWork).toBe("present");

      await db.delete(chatActions);
      await db.delete(chatEndpoints);
      await db.delete(toolConnections);
      await db.delete(toolApplications);

      await seedTelegramEndpoint({
        status: "active",
        transport: "webhook",
        withSecretHash: true,
        withVerifiedAt: true,
        withStopReceipt: false,
      });
      expect((await readSafety()).backgroundWork).toBe("present");
    });

    it("allows sleep for unconfigured Telegram drafts and cleanly archived endpoints", async () => {
      await seedTelegramEndpoint({ status: "draft" });
      await seedTelegramEndpoint({ status: "archived" });

      const safety = await readSafety();
      expect(safety.backgroundWork).toBe("none");
      expect(safety.telegramWakeAdmission?.endpoints).toEqual([]);
    });

    it("blocks sleep for archived Telegram endpoints with unfinished maintenance", async () => {
      await seedTelegramEndpoint({
        status: "archived",
        withPendingMaintenance: true,
      });

      const safety = await readSafety();
      expect(safety.backgroundWork).toBe("present");
    });
  },
);

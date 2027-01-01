import { createHash, generateKeyPairSync } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeAll, expect, it, vi } from "vitest";
import { chatActions, chatEndpoints, chatPublications } from "@paperclipai/db";
import type { InternalSetupState } from "../../services/chat-channels/runtime-types.js";
import { createDeliveryWorkCoordinator } from "../../services/delivery-work-coordinator.js";
import { registerChatDeliveryWork } from "../../services/chat-delivery-work.js";
import { logger } from "../../middleware/logger.js";
import { HttpError } from "../../errors.js";
import { PaperclipCloudConnectorError } from "../../services/oauth-broker-types.js";
import * as webhookBrokerPlugin from "../../services/webhook-broker-plugin.js";
import { createSlackCloudEnrollment } from "../../services/chat-channels/slack/cloud-enrollment.js";
import { createSlackFormPublicationStage } from "../../services/chat-channels/slack/form-publication.js";
import {
  reconcilePendingSlackFormWork,
  reconcileSlackFormEnrollment,
  stageSlackFormEnrollment,
} from "../../services/chat-channels/slack/form-owner.js";
import { parseSlackFormBinding } from "../../services/chat-channels/slack/cloud-forms.js";
import { createChatPublicationFailures } from "../../services/chat-channels/publications/failures.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { type TestDb, describeEmbeddedPostgres, makeThread, makeMessage } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

describeEmbeddedPostgres("chat channels: slack form enrollment wait backoff", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const {
    seedCompany,
    retirePublicationFixture,
    qualifySetupRoundTrip,
    configuredSlackEndpoint,
    deliverMessage,
  } = h;

  async function seedPendingSlackFormPublication(label: string) {
    const fixture = await seedCompany();
    const configured = await configuredSlackEndpoint(fixture);
    const { callbacks, endpoint, runtime, service } = configured;
    const rawChannelId = `CFORM${label.replace(/[^A-Za-z0-9]/g, "").toUpperCase()}`;
    const threadTs = "1788.300";
    const channel = makeThread({
      channelId: `slack:${rawChannelId}`,
      id: `slack:${rawChannelId}:${threadTs}`,
      name: `form-${label}`,
    });
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      thread: channel.thread,
      message: makeMessage({
        id: threadTs,
        text: "@maya ask a question",
        mentioned: true,
      }),
      trigger: "mention",
    });
    await qualifySetupRoundTrip(service, endpoint.id);
    await service.test(endpoint.id);
    const [conversation] = await service.listConversations(endpoint.id);
    if (!conversation) throw new Error("Expected Slack form conversation");
    const [currentEndpoint] = await db
      .update(chatEndpoints)
      .set({ providerAccountId: "TPAPERCLIP" })
      .where(eq(chatEndpoints.id, endpoint.id))
      .returning();
    if (!currentEndpoint?.providerAccountId) throw new Error("Expected Slack team id");
    const currentSetup = currentEndpoint.setup as InternalSetupState;
    const runtimeGeneration = Number(currentSetup.runtimeGeneration ?? 1);
    const instanceId = `instance-${label}`;
    const eventBindingId = `slack-event:${createHash("sha256").update(`event-${label}`).digest("hex")}`;
    const credentialFingerprint = createHash("sha256").update(`cred-${label}`).digest("hex");
    const binding = parseSlackFormBinding({
      version: 1,
      instanceId,
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      publicId: currentEndpoint.publicId,
      connectionId: currentEndpoint.connectionId,
      runtimeGeneration,
      teamId: currentEndpoint.providerAccountId,
      appId: "ATEST",
      eventBindingId,
      credentialFingerprint,
    });
    const { credentialFingerprint: _, eventBindingId: bindingId, ...base } = binding;
    const enrollment = { ...base, bindingId };
    const interaction = await issueThreadInteractionService(db).create(
      { id: conversation.issueId, companyId: fixture.companyId },
      {
        kind: "ask_user_questions",
        continuationPolicy: "wake_assignee",
        title: "Form wait test",
        payload: {
          version: 1,
          title: "Form wait test",
          submitLabel: "Submit",
          questions: [
            {
              id: "env",
              prompt: "Target?",
              selectionMode: "single",
              required: true,
              allowOther: false,
              options: [
                { id: "staging", label: "Staging" },
                { id: "prod", label: "Prod" },
              ],
            },
            {
              id: "reason",
              prompt: "Why?",
              selectionMode: "single",
              required: true,
              allowOther: true,
              options: [{ id: "__paperclip_text__", label: "Type an answer", freeText: true }],
            },
          ],
        },
      },
      { agentId: fixture.assignedAgentId },
    );
    const [publication] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, endpoint.id),
          eq(chatPublications.conversationId, conversation.id),
          sql`${chatPublications.payload}->>'interactionId' = ${interaction.id}`,
        ),
      );
    if (!publication) throw new Error("Expected queued form publication");
    return {
      fixture,
      configured,
      endpoint: currentEndpoint,
      currentSetup,
      runtime,
      service,
      conversation,
      interaction,
      publication,
      instanceId,
      runtimeGeneration,
      binding,
      enrollment,
    };
  }

  it("defers Slack form publications to the pending enrollment deadline and floors past deadlines at 2s", async () => {
    const seeded = await seedPendingSlackFormPublication("backoff");
    const warnSpy = vi.spyOn(logger, "warn");
    const debugSpy = vi.spyOn(logger, "debug");
    try {
      const readPublication = async () => (await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, seeded.publication.id)))[0]!;

      for (const offsetMs of [60_000, 300_000]) {
        const deadlineMs = Date.now() + offsetMs;
        await db.update(chatEndpoints).set({
          setup: {
            ...seeded.currentSetup,
            slackCloudIntent: {
              version: 1,
              id: `intent-${offsetMs}`,
              active: true,
              subject: "owner-user",
              instanceId: seeded.instanceId,
              companyId: seeded.fixture.companyId,
              endpointId: seeded.endpoint.id,
              connectionId: seeded.endpoint.connectionId,
              publicId: seeded.endpoint.publicId,
              runtimeGeneration: seeded.runtimeGeneration,
              teamId: seeded.binding.teamId,
              appId: seeded.binding.appId,
              attempts: 4,
              nextAttemptAt: new Date(deadlineMs).toISOString(),
            },
          } as InternalSetupState,
        }).where(eq(chatEndpoints.id, seeded.endpoint.id));
        await db.update(chatPublications).set({ state: "pending", attempts: 0, nextAttemptAt: null })
          .where(eq(chatPublications.id, seeded.publication.id));

        expect(await seeded.service.processPendingPublications()).toBe(1);
        const deferred = await readPublication();
        expect(deferred.state).toBe("retry");
        expect(deferred.attempts).toBe(0);
        expect(deferred.redactedError).toBe("form_publication_enrollment_pending");
        expect(deferred.nextAttemptAt).not.toBeNull();
        expect(deferred.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(deadlineMs - 1_000);
        expect(deferred.nextAttemptAt!.getTime()).toBeLessThanOrEqual(deadlineMs + 5_000);
        expect(await seeded.service.nextPublicationAt()).toBe(deferred.nextAttemptAt!.getTime());
        expect(await seeded.service.processPendingPublications()).toBe(0);
      }

      const pastOwnerDeadline = Date.now() - 10_000;
      await db.update(chatEndpoints).set({
        setup: {
          ...seeded.currentSetup,
          slackCloudInstanceId: seeded.instanceId,
          slackCloudSubject: "owner-user",
          slackCloudEvents: {
            version: 1,
            bindingId: seeded.enrollment.bindingId,
            runtimeGeneration: seeded.runtimeGeneration,
            teamId: seeded.binding.teamId,
            appId: seeded.binding.appId,
          },
        } as InternalSetupState,
      }).where(eq(chatEndpoints.id, seeded.endpoint.id));
      const ownerId = await db.transaction((tx) => stageSlackFormEnrollment(tx, {
        enrollment: seeded.enrollment,
        subject: "owner-user",
        environment: "test",
      }));
      await db.update(chatActions).set({
        result: { phase: "staged", desiredActive: true, nextAttemptAt: new Date(pastOwnerDeadline).toISOString() },
      }).where(eq(chatActions.id, ownerId));
      await db.update(chatPublications).set({ state: "pending", attempts: 0, nextAttemptAt: null })
        .where(eq(chatPublications.id, seeded.publication.id));

      const beforeFloor = Date.now();
      expect(await seeded.service.processPendingPublications()).toBe(1);
      const floored = await readPublication();
      expect(floored.state).toBe("retry");
      expect(floored.attempts).toBe(0);
      expect(floored.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(beforeFloor + 2_000);
      expect(floored.nextAttemptAt!.getTime()).toBeLessThanOrEqual(beforeFloor + 10_000);
      expect(seeded.runtime.endpoints.get(seeded.endpoint.id)?.posts ?? []).toHaveLength(0);

      expect(warnSpy.mock.calls.some((args) => args[1] === "chat publication failed")).toBe(false);
      expect(debugSpy.mock.calls.some((args) => args[1] === "chat publication waiting before send")).toBe(true);
    } finally {
      warnSpy.mockRestore();
      debugSpy.mockRestore();
      await retirePublicationFixture(seeded.service, seeded.endpoint.id);
    }
  });

  it("wakes a 5-minute-deferred Slack form publication immediately when enrollment commits early", async () => {
    const seeded = await seedPendingSlackFormPublication("early-wake");
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (error) => { throw error; },
    });
    try {
      await db.update(chatEndpoints).set({
        setup: {
          ...seeded.currentSetup,
          slackCloudInstanceId: seeded.instanceId,
          slackCloudSubject: "owner-user",
          slackCloudEvents: {
            version: 1,
            bindingId: seeded.enrollment.bindingId,
            runtimeGeneration: seeded.runtimeGeneration,
            teamId: seeded.binding.teamId,
            appId: seeded.binding.appId,
          },
        } as InternalSetupState,
      }).where(eq(chatEndpoints.id, seeded.endpoint.id));
      const ownerId = await db.transaction((tx) => stageSlackFormEnrollment(tx, {
        enrollment: seeded.enrollment,
        subject: "owner-user",
        environment: "test",
      }));
      const fiveMinutesLater = Date.now() + 300_000;
      await db.update(chatActions).set({
        result: { phase: "staged", desiredActive: true, nextAttemptAt: new Date(fiveMinutesLater).toISOString() },
      }).where(eq(chatActions.id, ownerId));

      const delivery = registerChatDeliveryWork(coordinator, seeded.service, () => true);
      await delivery.ready;

      await vi.waitFor(async () => {
        const [row] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
        expect(row?.state).toBe("retry");
        expect(row?.attempts).toBe(0);
        expect(row?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(fiveMinutesLater - 1_000);
        const nextWake = coordinator.nextWakeAt();
        expect(nextWake).not.toBeNull();
        expect(nextWake!).toBeGreaterThanOrEqual(fiveMinutesLater - 1_000);
      });
      expect(seeded.runtime.endpoints.get(seeded.endpoint.id)?.posts ?? []).toHaveLength(0);

      const rateLimitRetryAt = new Date(Date.now() + 180_000);
      const [rateLimitedPublication] = await db
        .insert(chatPublications)
        .values({
          companyId: seeded.fixture.companyId,
          endpointId: seeded.endpoint.id,
          conversationId: seeded.conversation.id,
          issueId: seeded.conversation.issueId,
          idempotencyKey: `rate-limit-sibling:${seeded.endpoint.id}`,
          payload: { text: "Rate limited sibling" },
          state: "retry",
          attempts: 1,
          redactedError: "rate_limited",
          nextAttemptAt: rateLimitRetryAt,
        })
        .returning({ id: chatPublications.id });

      seeded.runtime.endpoints.get(seeded.endpoint.id)!.postResultIds.push("1788.901");
      await reconcileSlackFormEnrollment(db, {
        actionId: ownerId,
        identity: { instanceId: seeded.instanceId, environment: "test" },
        resolveBotToken: async () => "xoxb-test",
        protocol: async () => ({ binding: seeded.binding }),
      });

      await vi.waitFor(async () => {
        const [row] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
        expect(row?.state).toBe("published");
        expect(row?.providerMessageId).toBe("1788.901");
      });
      const [untouchedSibling] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, rateLimitedPublication!.id));
      expect(untouchedSibling?.state).toBe("retry");
      expect(untouchedSibling?.nextAttemptAt?.getTime()).toBe(rateLimitRetryAt.getTime());
      const grants = await db
        .select()
        .from(chatActions)
        .where(and(eq(chatActions.endpointId, seeded.endpoint.id), eq(chatActions.kind, "slack_form_grant")));
      expect(grants).toHaveLength(1);
    } finally {
      await coordinator.stop();
      await retirePublicationFixture(seeded.service, seeded.endpoint.id);
    }
  });

  it("wakes a 5-minute-deferred Slack form publication immediately when enrollment transitions to attention", async () => {
    const seeded = await seedPendingSlackFormPublication("attention-wake");
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (error) => { throw error; },
    });
    const warnSpy = vi.spyOn(logger, "warn");
    try {
      await db.update(chatEndpoints).set({
        setup: {
          ...seeded.currentSetup,
          slackCloudInstanceId: seeded.instanceId,
          slackCloudSubject: "owner-user",
          slackCloudEvents: {
            version: 1,
            bindingId: seeded.enrollment.bindingId,
            runtimeGeneration: seeded.runtimeGeneration,
            teamId: seeded.binding.teamId,
            appId: seeded.binding.appId,
          },
        } as InternalSetupState,
      }).where(eq(chatEndpoints.id, seeded.endpoint.id));
      const ownerId = await db.transaction((tx) => stageSlackFormEnrollment(tx, {
        enrollment: seeded.enrollment,
        subject: "owner-user",
        environment: "test",
      }));
      const fiveMinutesLater = Date.now() + 300_000;
      await db.update(chatActions).set({
        result: { phase: "staged", desiredActive: true, nextAttemptAt: new Date(fiveMinutesLater).toISOString() },
      }).where(eq(chatActions.id, ownerId));

      const delivery = registerChatDeliveryWork(coordinator, seeded.service, () => true);
      await delivery.ready;

      await vi.waitFor(async () => {
        const [row] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
        expect(row?.state).toBe("retry");
        expect(row?.attempts).toBe(0);
        expect(row?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(fiveMinutesLater - 1_000);
      });

      await reconcilePendingSlackFormWork(
        db,
        {
          identity: { instanceId: seeded.instanceId, environment: "test" },
          protocol: async () => { throw new Error("unexpected protocol call"); },
          resolveBotToken: async () => { throw new HttpError(403, "bot token revoked"); },
          report: () => {},
        },
        new Date(fiveMinutesLater + 1_000),
      );

      await vi.waitFor(async () => {
        const [row] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
        expect(row?.attempts).toBeGreaterThanOrEqual(1);
        expect(row?.state).toBe("retry");
      });
      expect(warnSpy.mock.calls.some((args) => args[1] === "chat publication failed")).toBe(true);

      await coordinator.stop();
      for (let step = 0; step < 5; step += 1) {
        const [row] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
        if (row?.state === "failed") break;
        await db.update(chatPublications).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
          .where(eq(chatPublications.id, seeded.publication.id));
        await seeded.service.processPendingPublications();
      }
      const [settled] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
      expect(settled?.state).toBe("failed");
      expect(settled?.attempts).toBe(5);
    } finally {
      warnSpy.mockRestore();
      await coordinator.stop();
      await retirePublicationFixture(seeded.service, seeded.endpoint.id);
    }
  });

  it("wakes a 5-minute-deferred Slack form publication when slackCloudIntent transitions to attention", async () => {
    const seeded = await seedPendingSlackFormPublication("intent-attention");
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (error) => { throw error; },
    });
    const signing = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }).d!;
    const sealing = generateKeyPairSync("x25519").privateKey.export({ format: "jwk" }).d!;
    vi.stubEnv("PAPERCLIP_CLOUD_CONNECTOR_BASE_URL", "https://cloud.example.test");
    vi.spyOn(webhookBrokerPlugin, "hasRegisteredWebhookBrokerManager").mockReturnValue(true);
    vi.spyOn(webhookBrokerPlugin, "resolveAuthorizedWebhookBrokerPlugin").mockResolvedValue(
      { pluginId: "test-slack-form-broker", pluginKey: "test.slack-form-broker", managed: true } as never,
    );
    vi.spyOn(webhookBrokerPlugin, "probeWebhookBrokerPluginIdentityStatus").mockResolvedValue({
      identity: { instanceId: seeded.instanceId, environment: "test" },
      transientFailure: false,
    });
    vi.spyOn(webhookBrokerPlugin, "resolveCompanyWebhookBrokerConnector").mockResolvedValue({
      instanceIdentity: () => ({ instanceId: seeded.instanceId, environment: "test" }),
      ensureIdentity: async () => ({ instanceId: seeded.instanceId, environment: "test" }),
      ensureIdentityStatus: async () => ({
        identity: { instanceId: seeded.instanceId, environment: "test" },
        transientFailure: false,
      }),
    } as never);
    try {
      const fiveMinutesLater = Date.now() + 300_000;
      await db.update(chatEndpoints).set({
        setup: {
          ...seeded.currentSetup,
          slackCloudIntent: {
            version: 1,
            id: "intent-attention-1",
            active: true,
            subject: "owner-user",
            instanceId: seeded.instanceId,
            companyId: seeded.fixture.companyId,
            endpointId: seeded.endpoint.id,
            connectionId: seeded.endpoint.connectionId,
            publicId: seeded.endpoint.publicId,
            runtimeGeneration: seeded.runtimeGeneration,
            teamId: seeded.binding.teamId,
            appId: seeded.binding.appId,
            attempts: 4,
            nextAttemptAt: new Date(fiveMinutesLater).toISOString(),
          },
        } as InternalSetupState,
      }).where(eq(chatEndpoints.id, seeded.endpoint.id));

      const delivery = registerChatDeliveryWork(coordinator, seeded.service, () => true);
      await delivery.ready;

      await vi.waitFor(async () => {
        const [row] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
        expect(row?.state).toBe("retry");
        expect(row?.attempts).toBe(0);
        expect(row?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(fiveMinutesLater - 1_000);
      });

      const enroll = createSlackCloudEnrollment(db, {
        resolveCredentials: async () => ({ signingSecret: "test-signing-secret" }),
        runtimeGeneration: (setup) => Number(setup.runtimeGeneration ?? 0),
        connector: {
          slackEventsAvailable: async () => true,
          slackEventEnrollment: async () => {
            throw new PaperclipCloudConnectorError("denied", "CONNECTOR_REQUEST_FAILED", 403);
          },
        },
      });
      await enroll(seeded.endpoint.id, "owner-user", { assertOwned: async () => {} });

      await vi.waitFor(async () => {
        const [row] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
        expect(row?.attempts).toBeGreaterThanOrEqual(1);
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await coordinator.stop();
      await retirePublicationFixture(seeded.service, seeded.endpoint.id);
    }
  });

  it("does not strand a publication for 5 minutes when enrollment commits before deferral writes retry", async () => {
    const seeded = await seedPendingSlackFormPublication("commit-race");
    try {
      await db.update(chatEndpoints).set({
        setup: {
          ...seeded.currentSetup,
          slackCloudInstanceId: seeded.instanceId,
          slackCloudSubject: "owner-user",
          slackCloudEvents: {
            version: 1,
            bindingId: seeded.enrollment.bindingId,
            runtimeGeneration: seeded.runtimeGeneration,
            teamId: seeded.binding.teamId,
            appId: seeded.binding.appId,
          },
        } as InternalSetupState,
      }).where(eq(chatEndpoints.id, seeded.endpoint.id));
      const ownerId = await db.transaction((tx) => stageSlackFormEnrollment(tx, {
        enrollment: seeded.enrollment,
        subject: "owner-user",
        environment: "test",
      }));
      const fiveMinutesLater = Date.now() + 300_000;
      await db.update(chatActions).set({
        result: { phase: "staged", desiredActive: true, nextAttemptAt: new Date(fiveMinutesLater).toISOString() },
      }).where(eq(chatActions.id, ownerId));

      const [freshEndpoint] = await db.select().from(chatEndpoints).where(eq(chatEndpoints.id, seeded.endpoint.id));
      const stage = createSlackFormPublicationStage(db);
      const wait = await stage(freshEndpoint!, seeded.publication);
      expect(wait).toMatchObject({ kind: "wait", reason: "form_publication_enrollment_pending" });
      if (!wait || typeof wait === "function") throw new Error("Expected wait preparation result");

      await db.update(chatPublications).set({ state: "streaming", attempts: 1 })
        .where(eq(chatPublications.id, seeded.publication.id));

      await reconcileSlackFormEnrollment(db, {
        actionId: ownerId,
        identity: { instanceId: seeded.instanceId, environment: "test" },
        resolveBotToken: async () => "xoxb-test",
        protocol: async () => ({ binding: seeded.binding }),
      });

      class TestFailedChatRetryPublicationReadError extends Error {}
      const { finalizePublicationFailure } = createChatPublicationFailures(db, {
        FailedChatRetryPublicationReadError: TestFailedChatRetryPublicationReadError,
        MAX_ERROR_TEXT: 500,
        getTaskBaseUrl: () => "https://paperclip.example",
        invalidateRuntime: async () => false,
        runtimeCallbackEndpoint: async () => null,
      });
      await finalizePublicationFailure(
        seeded.publication,
        new Error(wait.reason),
        false,
        null,
        undefined,
        "not_started",
        wait,
      );

      const [afterDeferral] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
      expect(afterDeferral?.state).toBe("retry");
      expect(afterDeferral?.attempts).toBe(0);
      expect(afterDeferral?.nextAttemptAt).toBeNull();

      seeded.runtime.endpoints.get(seeded.endpoint.id)!.postResultIds.push("1788.902");
      expect(await seeded.service.processPendingPublications()).toBe(1);
      const [published] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
      expect(published?.state).toBe("published");
      expect(published?.providerMessageId).toBe("1788.902");
    } finally {
      await retirePublicationFixture(seeded.service, seeded.endpoint.id);
    }
  });

  it("falls back cleanly without blocking or stranding in streaming when stillWaiting hits row lock contention", async () => {
    const seeded = await seedPendingSlackFormPublication("lock-fallback");
    let releaseLock!: () => void;
    let lockAcquired!: () => void;
    const holdLock = new Promise<void>((resolve) => { releaseLock = resolve; });
    const locked = new Promise<void>((resolve) => { lockAcquired = resolve; });
    let locker: Promise<void> | undefined;
    try {
      await db.update(chatEndpoints).set({
        setup: {
          ...seeded.currentSetup,
          slackCloudInstanceId: seeded.instanceId,
          slackCloudSubject: "owner-user",
          slackCloudEvents: {
            version: 1,
            bindingId: seeded.enrollment.bindingId,
            runtimeGeneration: seeded.runtimeGeneration,
            teamId: seeded.binding.teamId,
            appId: seeded.binding.appId,
          },
        } as InternalSetupState,
      }).where(eq(chatEndpoints.id, seeded.endpoint.id));
      const ownerId = await db.transaction((tx) => stageSlackFormEnrollment(tx, {
        enrollment: seeded.enrollment,
        subject: "owner-user",
        environment: "test",
      }));
      const fiveMinutesLater = Date.now() + 300_000;
      await db.update(chatActions).set({
        result: { phase: "staged", desiredActive: true, nextAttemptAt: new Date(fiveMinutesLater).toISOString() },
      }).where(eq(chatActions.id, ownerId));

      const [freshEndpoint] = await db.select().from(chatEndpoints).where(eq(chatEndpoints.id, seeded.endpoint.id));
      const wait = await createSlackFormPublicationStage(db)(freshEndpoint!, seeded.publication);
      expect(wait).toMatchObject({ kind: "wait", reason: "form_publication_enrollment_pending" });
      if (!wait || typeof wait === "function") throw new Error("Expected wait preparation result");

      await db.update(chatPublications).set({ state: "streaming", attempts: 1 })
        .where(eq(chatPublications.id, seeded.publication.id));

      locker = db.transaction(async (tx) => {
        await tx.select({ id: chatActions.id }).from(chatActions).where(eq(chatActions.id, ownerId)).for("update");
        lockAcquired();
        await holdLock;
      });
      await locked;

      class TestFailedChatRetryPublicationReadError extends Error {}
      const { finalizePublicationFailure } = createChatPublicationFailures(db, {
        FailedChatRetryPublicationReadError: TestFailedChatRetryPublicationReadError,
        MAX_ERROR_TEXT: 500,
        getTaskBaseUrl: () => "https://paperclip.example",
        invalidateRuntime: async () => false,
        runtimeCallbackEndpoint: async () => null,
      });
      const beforeFinalize = Date.now();
      const finalized = await finalizePublicationFailure(
        seeded.publication,
        new Error(wait.reason),
        false,
        null,
        undefined,
        "not_started",
        wait,
      );
      expect(finalized).toBe(true);

      const [afterFinalize] = await db.select().from(chatPublications).where(eq(chatPublications.id, seeded.publication.id));
      expect(afterFinalize?.state).toBe("retry");
      expect(afterFinalize?.attempts).toBe(0);
      expect(afterFinalize?.nextAttemptAt).not.toBeNull();
      expect(afterFinalize?.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(beforeFinalize + 1_500);
      expect(afterFinalize?.nextAttemptAt!.getTime()).toBeLessThanOrEqual(beforeFinalize + 10_000);
    } finally {
      releaseLock?.();
      await locker;
      await retirePublicationFixture(seeded.service, seeded.endpoint.id);
    }
  });

  it("does not block later agent replies in the same Slack thread while a form publication waits on enrollment", async () => {
    const seeded = await seedPendingSlackFormPublication("non-blocking-reply");
    try {
      await db.update(chatEndpoints).set({
        setup: {
          ...seeded.currentSetup,
          slackCloudInstanceId: seeded.instanceId,
          slackCloudSubject: "owner-user",
          slackCloudEvents: {
            version: 1,
            bindingId: seeded.enrollment.bindingId,
            runtimeGeneration: seeded.runtimeGeneration,
            teamId: seeded.binding.teamId,
            appId: seeded.binding.appId,
          },
        } as InternalSetupState,
      }).where(eq(chatEndpoints.id, seeded.endpoint.id));
      const ownerId = await db.transaction((tx) => stageSlackFormEnrollment(tx, {
        enrollment: seeded.enrollment,
        subject: "owner-user",
        environment: "test",
      }));
      const fiveMinutesLater = Date.now() + 300_000;
      await db.update(chatActions).set({
        result: { phase: "staged", desiredActive: true, nextAttemptAt: new Date(fiveMinutesLater).toISOString() },
      }).where(eq(chatActions.id, ownerId));

      // First pass defers the Slack form publication waiting on enrollment.
      expect(await seeded.service.processPendingPublications()).toBe(1);
      const [deferredForm] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, seeded.publication.id));
      expect(deferredForm?.state).toBe("retry");
      expect(deferredForm?.redactedError).toBe("form_publication_enrollment_pending");
      expect(deferredForm?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(fiveMinutesLater - 1_000);

      // A later ordinary agent reply in the same conversation must be immediately eligible and delivered.
      const [laterReply] = await db
        .insert(chatPublications)
        .values({
          companyId: seeded.fixture.companyId,
          endpointId: seeded.endpoint.id,
          conversationId: seeded.conversation.id,
          issueId: seeded.conversation.issueId,
          idempotencyKey: `later-reply:${seeded.endpoint.id}`,
          payload: { text: "Agent reply while decision form is pending enrollment" },
          state: "pending",
          createdAt: new Date(seeded.publication.createdAt.getTime() + 1_000),
        })
        .returning();

      // A later publication for the SAME interaction must remain ordered behind the form.
      const [sameInteractionFollowUp] = await db
        .insert(chatPublications)
        .values({
          companyId: seeded.fixture.companyId,
          endpointId: seeded.endpoint.id,
          conversationId: seeded.conversation.id,
          issueId: seeded.conversation.issueId,
          idempotencyKey: `same-interaction-followup:${seeded.endpoint.id}`,
          payload: {
            text: "Same interaction follow-up",
            interactionId: seeded.interaction.id,
          },
          state: "pending",
          createdAt: new Date(seeded.publication.createdAt.getTime() + 2_000),
        })
        .returning();

      const nextAtBeforeReply = await seeded.service.nextPublicationAt();
      expect(nextAtBeforeReply).not.toBeNull();
      expect(nextAtBeforeReply!).toBeLessThan(fiveMinutesLater - 60_000);

      seeded.runtime.endpoints.get(seeded.endpoint.id)!.postResultIds.push("1788.910");
      expect(await seeded.service.processPendingPublications()).toBe(1);

      const [publishedReply] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, laterReply!.id));
      expect(publishedReply?.state).toBe("published");
      expect(publishedReply?.providerMessageId).toBe("1788.910");

      const [stillPendingSameInteraction] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, sameInteractionFollowUp!.id));
      expect(stillPendingSameInteraction?.state).toBe("pending");

      const [stillDeferredForm] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, seeded.publication.id));
      expect(stillDeferredForm?.state).toBe("retry");
      expect(stillDeferredForm?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(fiveMinutesLater - 1_000);

      // Once enrollment commits, the form wakes and delivers, followed by the same-interaction follow-up.
      seeded.runtime.endpoints.get(seeded.endpoint.id)!.postResultIds.push("1788.911", "1788.912");
      await reconcileSlackFormEnrollment(db, {
        actionId: ownerId,
        identity: { instanceId: seeded.instanceId, environment: "test" },
        resolveBotToken: async () => "xoxb-test",
        protocol: async () => ({ binding: seeded.binding }),
      });

      expect(await seeded.service.processPendingPublications()).toBe(2);
      const [publishedForm] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, seeded.publication.id));
      const [publishedFollowUp] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, sameInteractionFollowUp!.id));
      expect(publishedForm?.state).toBe("published");
      expect(publishedForm?.providerMessageId).toBe("1788.911");
      expect(publishedFollowUp?.state).toBe("published");
      expect(publishedFollowUp?.providerMessageId).toBe("1788.912");

      // Normal non-form retries still preserve strict FIFO ordering in the conversation,
      // including operator retries with an interactionId and redactedError = null.
      const operatorRetryAt = new Date(Date.now() + 180_000);
      const [operatorRetryHead] = await db.insert(chatPublications).values({
        companyId: seeded.fixture.companyId,
        endpointId: seeded.endpoint.id,
        conversationId: seeded.conversation.id,
        issueId: seeded.conversation.issueId,
        idempotencyKey: `operator-retry-head:${seeded.endpoint.id}`,
        payload: {
          text: "Earlier operator retry for interaction",
          interactionId: seeded.interaction.id,
        },
        state: "retry",
        attempts: 1,
        redactedError: null,
        nextAttemptAt: operatorRetryAt,
        createdAt: new Date(seeded.publication.createdAt.getTime() + 3_000),
      }).returning();
      const [blockedAfterOperatorRetry] = await db.insert(chatPublications).values({
        companyId: seeded.fixture.companyId,
        endpointId: seeded.endpoint.id,
        conversationId: seeded.conversation.id,
        issueId: seeded.conversation.issueId,
        idempotencyKey: `after-operator-retry:${seeded.endpoint.id}`,
        payload: { text: "Later unrelated reply blocked by operator retry" },
        state: "pending",
        createdAt: new Date(seeded.publication.createdAt.getTime() + 4_000),
      }).returning();

      expect(await seeded.service.processPendingPublications()).toBe(0);
      const [stillBlockedAfterOperatorRetry] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, blockedAfterOperatorRetry!.id));
      expect(stillBlockedAfterOperatorRetry?.state).toBe("pending");

      // Mark the operator retry published so we can also verify rate-limited retries block.
      await db.update(chatPublications).set({ state: "published" })
        .where(eq(chatPublications.id, operatorRetryHead!.id));
      await db.update(chatPublications).set({ state: "published" })
        .where(eq(chatPublications.id, blockedAfterOperatorRetry!.id));

      const rateLimitRetryAt = new Date(Date.now() + 180_000);
      await db.insert(chatPublications).values({
        companyId: seeded.fixture.companyId,
        endpointId: seeded.endpoint.id,
        conversationId: seeded.conversation.id,
        issueId: seeded.conversation.issueId,
        idempotencyKey: `rate-limited-head:${seeded.endpoint.id}`,
        payload: { text: "Earlier rate-limited reply" },
        state: "retry",
        attempts: 1,
        redactedError: "rate_limited",
        nextAttemptAt: rateLimitRetryAt,
        createdAt: new Date(seeded.publication.createdAt.getTime() + 5_000),
      });
      const [blockedAfterRateLimit] = await db.insert(chatPublications).values({
        companyId: seeded.fixture.companyId,
        endpointId: seeded.endpoint.id,
        conversationId: seeded.conversation.id,
        issueId: seeded.conversation.issueId,
        idempotencyKey: `after-rate-limit:${seeded.endpoint.id}`,
        payload: { text: "Later reply blocked by rate-limited head" },
        state: "pending",
        createdAt: new Date(seeded.publication.createdAt.getTime() + 6_000),
      }).returning();

      expect(await seeded.service.processPendingPublications()).toBe(0);
      const [stillBlocked] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, blockedAfterRateLimit!.id));
      expect(stillBlocked?.state).toBe("pending");
    } finally {
      await retirePublicationFixture(seeded.service, seeded.endpoint.id);
    }
  });
});

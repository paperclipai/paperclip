import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  chatEndpointLeases,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  companies,
  companyMemberships,
  createDb,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const endpointWorkGate = vi.hoisted(() => ({
  armed: false,
  calls: 0,
  reached: () => {},
  release: Promise.resolve(),
}));

const deliveryWorkGate = vi.hoisted(() => ({
  armed: false,
  reached: () => {},
  release: Promise.resolve(),
}));

vi.mock("../services/chat-work-notifications.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../services/chat-work-notifications.js")
  >();
  return {
    ...actual,
    notifyChatEndpointWork: async (
      ...args: Parameters<typeof actual.notifyChatEndpointWork>
    ) => {
      endpointWorkGate.calls += 1;
      if (endpointWorkGate.armed) {
        endpointWorkGate.armed = false;
        endpointWorkGate.reached();
        await endpointWorkGate.release;
      }
      return actual.notifyChatEndpointWork(...args);
    },
    notifyChatDeliveryWork: async (
      ...args: Parameters<typeof actual.notifyChatDeliveryWork>
    ) => {
      if (deliveryWorkGate.armed) {
        deliveryWorkGate.armed = false;
        deliveryWorkGate.reached();
        await deliveryWorkGate.release;
      }
      return actual.notifyChatDeliveryWork(...args);
    },
  };
});

const { chatChannelService } = await import("../services/chat-channels.js");
const { accessService } = await import("../services/access.js");
const { createChatInboundAuthority } = await import(
  "../services/chat-channels/inbound/authorization.js"
);
const { createInboundAdmission } = await import(
  "../services/chat-channels/inbound/admission.js"
);

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("chat endpoint deadlock lock ordering", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<
    ReturnType<typeof startEmbeddedPostgresTestDatabase>
  > | null = null;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase(
      "paperclip-chat-deadlock-lock-",
    );
    db = createDb(database.connectionString);
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  const lockWaiters = async () =>
    (
      await db.execute<{ count: number }>(
        sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      )
    )[0]?.count ?? 0;

  async function seedSlackEndpoint() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    const principalId = randomUUID();
    const now = new Date();
    const testStartedAt = now.toISOString();

    await db.insert(companies).values({
      id: companyId,
      name: "Deadlock Test Co",
      issuePrefix: `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Owner User",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "operator",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Slack Bot Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, intervalSec: 0 } },
      permissions: {},
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Slack",
      type: "chat",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Slack Bot",
      uid: `slack-${endpointId}`,
      transport: "chat_sdk",
      connectionPurpose: "channel",
      enabled: true,
      status: "active",
    });
    const suffix = endpointId.replace(/-/g, "").slice(0, 8);
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      assignedAgentId: agentId,
      publicId: `pub-${endpointId}`,
      provider: "slack",
      status: "verifying",
      providerAccountId: `T_${suffix}`,
      botExternalId: `B_${suffix}`,
      setup: {
        step: "test",
        runtimeGeneration: 1,
        webhookVerifiedAt: testStartedAt,
        testStartedAt,
      } as never,
    });
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "slack",
      providerAccountId: `T_${suffix}`,
      externalId: `U_${suffix}`,
      kind: "user",
      displayName: "Owner User",
    });
    await db.insert(chatIdentityLinks).values({
      companyId,
      endpointId,
      principalId,
      paperclipUserId: userId,
      status: "linked",
      confirmedAt: now,
    });

    const [endpoint] = await db
      .select()
      .from(chatEndpoints)
      .where(eq(chatEndpoints.id, endpointId));

    return {
      companyId,
      agentId,
      userId,
      connectionId,
      endpointId,
      principalId,
      endpoint: endpoint!,
    };
  }

  it("finishSlackSetup does not deadlock with a concurrent transaction holding an agent lock and checking company membership", async () => {
    const f = await seedSlackEndpoint();
    const svc = chatChannelService(db, { heartbeat: {} as never });

    let releaseEndpointWork = () => {};
    let proceedAgentTx = () => {};
    const agentCanProceed = new Promise<void>((resolve) => {
      proceedAgentTx = resolve;
    });
    const reachedEndpointWork = new Promise<void>((resolve) => {
      endpointWorkGate.reached = resolve;
    });
    endpointWorkGate.release = new Promise<void>((resolve) => {
      releaseEndpointWork = resolve;
    });
    endpointWorkGate.calls = 0;
    endpointWorkGate.armed = true;

    let agentLocked!: () => void;
    const agentIsLocked = new Promise<void>((resolve) => {
      agentLocked = resolve;
    });

    // Transaction B mirrors a live heartbeat/native run or committed chat
    // response check: it holds FOR NO KEY UPDATE on an agent row in the
    // company, then reads company_memberships FOR SHARE.
    const concurrentAgentTx = db.transaction(async (tx) => {
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, f.companyId), eq(agents.id, f.agentId)))
        .for("no key update");
      agentLocked();
      await agentCanProceed;
      const [member] = await tx
        .select({ role: companyMemberships.membershipRole })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, f.companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, f.userId),
            eq(companyMemberships.status, "active"),
          ),
        )
        .for("share");
      return member?.role ?? null;
    });
    void concurrentAgentTx.catch(() => undefined);

    let finishPromise: Promise<unknown> | null = null;
    try {
      await agentIsLocked;

      finishPromise = svc.finishSlackSetup(f.endpointId, f.userId);
      void finishPromise.catch(() => undefined);

      // Wait until finishSlackSetup either queues cleanly behind Transaction B's
      // agent lock (fixed) or reaches notifyChatEndpointWork (legacy order).
      await Promise.race([
        reachedEndpointWork,
        vi.waitFor(async () => expect(await lockWaiters()).toBeGreaterThan(0), {
          timeout: 5_000,
          interval: 20,
        }),
      ]);

      proceedAgentTx();
      releaseEndpointWork();

      const [finishResult, concurrentResult] = await Promise.allSettled([
        finishPromise,
        concurrentAgentTx,
      ]);

      expect(concurrentResult).toMatchObject({
        status: "fulfilled",
        value: "operator",
      });
      expect(finishResult).toMatchObject({ status: "fulfilled" });
      // Must succeed on the first attempt without triggering deadlock retry.
      expect(endpointWorkGate.calls).toBe(1);

      const [updated] = await db
        .select({ status: chatEndpoints.status })
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, f.endpointId));
      expect(updated?.status).toBe("active");
    } finally {
      endpointWorkGate.armed = false;
      proceedAgentTx();
      releaseEndpointWork();
      await Promise.allSettled(
        finishPromise ? [finishPromise, concurrentAgentTx] : [concurrentAgentTx],
      );
    }
  }, 30_000);

  it("finishSlackSetup and concurrent revokeLink share one lock order and do not deadlock", async () => {
    const f = await seedSlackEndpoint();
    const svc = chatChannelService(db, { heartbeat: {} as never });

    let releaseEndpointWork = () => {};
    const reachedEndpointWork = new Promise<void>((resolve) => {
      endpointWorkGate.reached = resolve;
    });
    endpointWorkGate.release = new Promise<void>((resolve) => {
      releaseEndpointWork = resolve;
    });
    endpointWorkGate.calls = 0;
    endpointWorkGate.armed = true;

    const finishPromise = svc.finishSlackSetup(f.endpointId, f.userId);
    void finishPromise.catch(() => undefined);
    let revokePromise: Promise<unknown> | null = null;

    try {
      await Promise.race([
        reachedEndpointWork,
        finishPromise.then(() => {
          throw new Error(
            "finishSlackSetup completed before reaching notifyChatEndpointWork",
          );
        }),
      ]);

      // finishSlackSetup now holds the ordered company-agent locks and has not
      // yet acquired the identity advisory lock. revokeLink must wait on the
      // company-agent locks first rather than taking the advisory lock in the
      // opposite order.
      revokePromise = svc.revokeLink(f.endpointId, f.principalId);
      void revokePromise.catch(() => undefined);

      await vi.waitFor(async () => expect(await lockWaiters()).toBeGreaterThan(0), {
        timeout: 5_000,
        interval: 20,
      });

      releaseEndpointWork();

      const [finishResult, revokeResult] = await Promise.allSettled([
        finishPromise,
        revokePromise,
      ]);

      expect(finishResult).toMatchObject({ status: "fulfilled" });
      expect(revokeResult).toMatchObject({ status: "fulfilled" });
      expect(endpointWorkGate.calls).toBe(1);

      const [link] = await db
        .select({ status: chatIdentityLinks.status })
        .from(chatIdentityLinks)
        .where(
          and(
            eq(chatIdentityLinks.endpointId, f.endpointId),
            eq(chatIdentityLinks.principalId, f.principalId),
          ),
        );
      expect(link?.status).toBe("revoked");
    } finally {
      endpointWorkGate.armed = false;
      releaseEndpointWork();
      await Promise.allSettled(
        revokePromise ? [finishPromise, revokePromise] : [finishPromise],
      );
    }
  }, 30_000);

  it("finishSlackSetup and concurrent membership update share one lock order and do not deadlock", async () => {
    const f = await seedSlackEndpoint();
    const svc = chatChannelService(db, { heartbeat: {} as never });
    const access = accessService(db);

    const [membership] = await db
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, f.companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, f.userId),
        ),
      );

    let releaseEndpointWork = () => {};
    const reachedEndpointWork = new Promise<void>((resolve) => {
      endpointWorkGate.reached = resolve;
    });
    endpointWorkGate.release = new Promise<void>((resolve) => {
      releaseEndpointWork = resolve;
    });
    endpointWorkGate.calls = 0;
    endpointWorkGate.armed = true;

    const finishPromise = svc.finishSlackSetup(f.endpointId, f.userId);
    void finishPromise.catch(() => undefined);
    let updateMemberPromise: Promise<unknown> | null = null;

    try {
      await Promise.race([
        reachedEndpointWork,
        finishPromise.then(() => {
          throw new Error(
            "finishSlackSetup completed before reaching notifyChatEndpointWork",
          );
        }),
      ]);

      // finishSlackSetup holds the ordered company-agent locks and will read
      // company_memberships FOR SHARE. access.updateMember must wait on the
      // company-agent locks first rather than taking company_memberships FOR
      // UPDATE and then deadlocking in its connector-runtime trigger.
      updateMemberPromise = access.updateMember(f.companyId, membership!.id, {
        status: "suspended",
      });
      void updateMemberPromise.catch(() => undefined);

      await vi.waitFor(async () => expect(await lockWaiters()).toBeGreaterThan(0), {
        timeout: 5_000,
        interval: 20,
      });

      releaseEndpointWork();

      const [finishResult, updateResult] = await Promise.allSettled([
        finishPromise,
        updateMemberPromise,
      ]);

      expect(finishResult).toMatchObject({ status: "fulfilled" });
      expect(updateResult).toMatchObject({ status: "fulfilled" });
      expect(endpointWorkGate.calls).toBe(1);

      const [memberRow] = await db
        .select({ status: companyMemberships.status })
        .from(companyMemberships)
        .where(eq(companyMemberships.id, membership!.id));
      expect(memberRow?.status).toBe("suspended");
    } finally {
      endpointWorkGate.armed = false;
      releaseEndpointWork();
      await Promise.allSettled(
        updateMemberPromise ? [finishPromise, updateMemberPromise] : [finishPromise],
      );
    }
  }, 30_000);

  it("createLinkIntent and concurrent revokeLink share one lock order and do not deadlock", async () => {
    const f = await seedSlackEndpoint();
    const svc = chatChannelService(db, { heartbeat: {} as never });

    // Start from a revoked link so createLinkIntent writes chat_identity_links
    // (which fires paperclip_connector_runtime_update -> company agent locks).
    await db
      .update(chatIdentityLinks)
      .set({ status: "revoked", paperclipUserId: null, revokedAt: new Date() })
      .where(
        and(
          eq(chatIdentityLinks.endpointId, f.endpointId),
          eq(chatIdentityLinks.principalId, f.principalId),
        ),
      );

    let releaseAgentHold = () => {};
    let agentLocked!: () => void;
    const isAgentLocked = new Promise<void>((resolve) => {
      agentLocked = resolve;
    });
    const agentHold = new Promise<void>((resolve) => {
      releaseAgentHold = resolve;
    });

    // Hold the company agent lock briefly so both createLinkIntent and
    // revokeLink queue on the exact same first lock before entering.
    const holderTx = db.transaction(async (tx) => {
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, f.companyId), eq(agents.id, f.agentId)))
        .for("no key update");
      agentLocked();
      await agentHold;
    });
    void holderTx.catch(() => undefined);

    let intentPromise: Promise<unknown> | null = null;
    let revokePromise: Promise<unknown> | null = null;
    try {
      await isAgentLocked;

      intentPromise = svc.createLinkIntent(f.endpointId, f.principalId, 900);
      revokePromise = svc.revokeLink(f.endpointId, f.principalId);
      void intentPromise.catch(() => undefined);
      void revokePromise.catch(() => undefined);

      // Both writers must queue on the company agent lock (neither may take
      // the identity advisory lock ahead of the agent lock).
      await vi.waitFor(async () => expect(await lockWaiters()).toBeGreaterThanOrEqual(2), {
        timeout: 5_000,
        interval: 20,
      });

      releaseAgentHold();

      const [holderResult, intentResult, revokeResult] =
        await Promise.allSettled([holderTx, intentPromise, revokePromise]);

      expect(holderResult).toMatchObject({ status: "fulfilled" });
      expect(intentResult).toMatchObject({ status: "fulfilled" });
      expect(revokeResult).toMatchObject({ status: "fulfilled" });
    } finally {
      releaseAgentHold();
      await Promise.allSettled(
        [holderTx, intentPromise, revokePromise].filter(
          (p): p is Promise<unknown> => p !== null,
        ),
      );
    }
  }, 30_000);

  it("lockCurrentPrincipalAuthorization uses FOR SHARE so concurrent membership readers do not block while revocation still serializes", async () => {
    const f = await seedSlackEndpoint();
    const authority = createChatInboundAuthority(db, {
      voiceStore: {} as never,
      runtimeCallbackEndpoint: async () => null,
    });

    let releaseAuthTx = () => {};
    let authLocked!: () => void;
    const isAuthLocked = new Promise<void>((resolve) => {
      authLocked = resolve;
    });
    const authHold = new Promise<void>((resolve) => {
      releaseAuthTx = resolve;
    });

    const authTx = db.transaction(async (tx) => {
      const result = await authority.lockCurrentPrincipalAuthorization(
        tx,
        f.endpoint,
        f.principalId,
      );
      authLocked();
      await authHold;
      return result;
    });
    void authTx.catch(() => undefined);

    let revocationTx: Promise<void> | null = null;
    try {
      await isAuthLocked;

      // A concurrent FOR SHARE NOWAIT reader (like githubChatPrincipalAccess)
      // must succeed immediately without blocking on lockCurrentPrincipalAuthorization.
      const shareRead = await db.transaction(async (tx) => {
        const [row] = await tx
          .select({ role: companyMemberships.membershipRole })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, f.companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, f.userId),
              eq(companyMemberships.status, "active"),
            ),
          )
          .for("share", { noWait: true });
        return row?.role ?? null;
      });
      expect(shareRead).toBe("operator");

      // A concurrent membership revocation (UPDATE) must still be blocked until
      // the authorization transaction commits.
      let revocationCommitted = false;
      revocationTx = db.transaction(async (tx) => {
        await tx
          .update(companyMemberships)
          .set({ status: "suspended" })
          .where(
            and(
              eq(companyMemberships.companyId, f.companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, f.userId),
            ),
          );
        revocationCommitted = true;
      });
      void revocationTx.catch(() => undefined);

      await vi.waitFor(async () => expect(await lockWaiters()).toBeGreaterThan(0), {
        timeout: 5_000,
        interval: 20,
      });
      expect(revocationCommitted).toBe(false);

      releaseAuthTx();
      const [authResult] = await Promise.all([authTx, revocationTx]);
      expect(authResult.allowed).toBe(true);
      expect(revocationCommitted).toBe(true);
    } finally {
      releaseAuthTx();
      await Promise.allSettled(revocationTx ? [authTx, revocationTx] : [authTx]);
    }
  }, 30_000);

  it("admitInboundMessage locks chat_endpoints FOR NO KEY UPDATE so child FK inserts do not block or deadlock", async () => {
    const f = await seedSlackEndpoint();
    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, f.endpointId));
    const [activeEndpoint] = await db
      .select()
      .from(chatEndpoints)
      .where(eq(chatEndpoints.id, f.endpointId));

    const { admitInboundMessage } = createInboundAdmission(db, {
      runtimeGeneration: (setup) =>
        Number((setup as { runtimeGeneration?: unknown }).runtimeGeneration ?? 0),
      credentialFingerprint: () => "fp",
      leasedChatProvider: () => false,
      renewDiscordGatewayOwnershipForMessageAdmission: async () => ({
        kind: "lost" as const,
        ownership: null,
      }),
      ensureResource: (async () => null) as never,
      DISCORD_ROOT_THREAD_CONFIRMATION_DELAY_MS: 1_000,
    });

    let releaseDeliveryWork = () => {};
    const reachedDeliveryWork = new Promise<void>((resolve) => {
      deliveryWorkGate.reached = resolve;
    });
    deliveryWorkGate.release = new Promise<void>((resolve) => {
      releaseDeliveryWork = resolve;
    });
    deliveryWorkGate.armed = true;

    const admissionPromise = admitInboundMessage(
      {
        endpoint: activeEndpoint!,
        thread: {
          id: "slack:D123:1700000000.000100",
          channelId: "D123",
          isDM: true,
        },
        message: {
          id: "1700000000.000100",
          text: "hello",
          author: {
            userId: "U_DEADLOCK_TEST",
            userName: "owner",
            fullName: "Owner User",
            isBot: false,
            isMe: false,
          },
          attachments: [],
        },
        trigger: "direct_message",
        admittedDeliveryId: undefined,
        deferDrainUntilFollowup: false,
        scheduledAt: undefined,
        envelope: {
          providerEventId: `evt-${randomUUID()}`,
          addressed: true,
          eventKind: "message",
          normalized: { text: "hello" },
          redactedDestinationNormalized: { text: "hello" },
          githubAutomatic: false,
          githubIssue: false,
        },
      } as never,
      {},
    );
    void admissionPromise.catch(() => undefined);

    try {
      await Promise.race([
        reachedDeliveryWork,
        admissionPromise.then(() => {
          throw new Error(
            "admitInboundMessage finished before reaching notifyChatDeliveryWork",
          );
        }),
      ]);

      // While admitInboundMessage holds its lock on chat_endpoints, a concurrent
      // child-table INSERT referencing chat_endpoints(company_id, id) takes
      // FOR KEY SHARE on chat_endpoints. With FOR UPDATE this blocks (and can
      // deadlock); with FOR NO KEY UPDATE it succeeds immediately.
      const childInsert = await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '500ms'`);
        const [lease] = await tx
          .insert(chatEndpointLeases)
          .values({
            companyId: f.companyId,
            endpointId: f.endpointId,
            leaseKey: `fk-check-${randomUUID()}`,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 60_000),
          })
          .returning({ id: chatEndpointLeases.id });
        return lease?.id ?? null;
      });

      releaseDeliveryWork();
      const admissionResult = await admissionPromise;

      expect(childInsert).toBeTruthy();
      expect(admissionResult?.accepting).toBe(true);
    } finally {
      deliveryWorkGate.armed = false;
      releaseDeliveryWork();
      await Promise.allSettled([admissionPromise]);
    }
  }, 30_000);
});

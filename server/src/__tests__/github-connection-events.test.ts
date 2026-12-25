import { externalObjectService } from "../services/external-objects.js";
import { startToolHealthWorker } from "./helpers/tool-health-worker.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyPendingMigrations,
  activityLog,
  companies,
  connectionEventDeliveries,
  connectionGrants,
  createDb,
  externalObjects,
  issues,
  issueThreadInteractions,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { connectionEventLeaseBackoffMs, githubConnectionEventService } from "../services/github-connection-events.js";
import { reconcilePendingSlackCloudEnrollments } from "../services/chat-channels/slack/cloud-enrollment.js";
import { reconcileRegisteredSlackFormWork } from "../services/chat-channels/slack/form-owner.js";

// Pass-through spies: the real reconcilers run, and the backoff test can see
// that Slack work still runs while a failed lease is held.
vi.mock("../services/chat-channels/slack/cloud-enrollment.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/chat-channels/slack/cloud-enrollment.js")>();
  return { ...actual, reconcilePendingSlackCloudEnrollments: vi.fn(actual.reconcilePendingSlackCloudEnrollments) };
});
vi.mock("../services/chat-channels/slack/form-owner.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/chat-channels/slack/form-owner.js")>();
  return { ...actual, reconcileRegisteredSlackFormWork: vi.fn(actual.reconcileRegisteredSlackFormWork) };
});
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { logger } from "../middleware/logger.js";
import { PaperclipCloudConnectorError } from "../services/oauth-broker-types.js";
import type { WebhookBrokerConnector } from "../services/webhook-broker-plugin.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const externalTestDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_GITHUB_EVENTS_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalTestDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("connection event lease backoff", () => {
  it("doubles from 5s to a 60s cap with equal jitter and honors a longer Retry-After", () => {
    expect([1, 2, 3, 4, 5, 6, 20].map(failures => connectionEventLeaseBackoffMs(failures, undefined, () => 1)))
      .toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    expect(connectionEventLeaseBackoffMs(1, undefined, () => 0)).toBe(2_500);
    expect(connectionEventLeaseBackoffMs(4, undefined, () => 0)).toBe(20_000);
    // A shorter Retry-After never shortens the backoff; a longer one is honored.
    expect(connectionEventLeaseBackoffMs(3, 5_000, () => 1)).toBe(20_000);
    expect(connectionEventLeaseBackoffMs(1, 120_000, () => 0)).toBe(120_000);
    expect(connectionEventLeaseBackoffMs(1, 24 * 3600_000, () => 0)).toBe(300_000);
  });
});

describeEmbeddedPostgres("GitHub connection event delivery", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalTestDatabaseUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-github-events-");
    if (externalTestDatabaseUrl) await applyPendingMigrations(externalTestDatabaseUrl);
    db = createDb(externalTestDatabaseUrl ?? tempDb!.connectionString, { maxConnections: 1 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(connectionEventDeliveries);
    await db.delete(issueThreadInteractions);
    await db.delete(issues);
    await db.delete(externalObjects);
    await db.delete(connectionGrants);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it.each([false, true])("applies a normalized merged PR once while retaining undecryptable siblings for retry (active setup=%s)", async activeSetup => {
    const companyId = randomUUID();
    const userId = `github-owner-${randomUUID()}`;
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const grantId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "GHE" });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `github-${randomUUID()}`,
      name: "GitHub",
      type: "mcp_http",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "GitHub",
      uid: `github-${randomUUID()}`,
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "per_user",
      status: "active",
      enabled: true,
      config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
      transportConfig: {},
    });
    await db.insert(connectionGrants).values({
      id: grantId,
      companyId,
      connectionId,
      kind: "user",
      subjectUserId: userId,
      status: "active",
      isDefault: false,
      providerTenant: {
        oauth: { strategy: "paperclip_cloud_connector", accessTokenExpiresAt: null },
        github: {
          userId: "42",
          login: "octocat",
          installationCount: 1,
          repositoryCount: 3,
          repositorySelection: "selected",
          installationIds: ["101"],
          installationOwnerLogins: ["paperclipai"],
          repositories: [{ id: "203", fullName: "paperclipai/removed", installationId: "101" }],
          webhookHealth: "pending",
        },
      },
    });
    const [issue] = await db.insert(issues).values({ companyId, title: "Merge release", status: "in_progress" }).returning();
    const [confirmation] = await db.insert(issueThreadInteractions).values({ companyId, issueId: issue!.id,
      kind: "request_confirmation", title: "Confirm pull request merged", continuationPolicy: "none",
      payload: { version: 1, prompt: "Confirm https://github.com/paperclipai/paperclip/pull/123 is merged" } }).returning();
    const externalObjectId = randomUUID();
    await db.insert(externalObjects).values({
      id: externalObjectId,
      companyId,
      providerKey: "github",
      objectType: "pull_request",
      externalId: "paperclipai/paperclip#pull/123",
      statusCategory: "open",
      statusTone: "info",
      data: { provider: "github", marker: "preserved" },
    });

    const leasedEvent = {
      id: "delivery_merged_123",
      provider: "github" as const,
      event: "pull_request",
      action: "closed",
      installationId: "101",
      repositoryId: "99",
      createdAt: "2026-09-04T12:00:00.000Z",
      bindingIds: [`${grantId}_101`],
      payload: {
        repository: "paperclipai/paperclip",
        number: 123,
        state: "closed",
        merged: true,
        mergedAt: "2026-09-04T11:59:00.000Z",
        updatedAt: "2026-09-04T11:59:01.000Z",
        url: "https://github.com/paperclipai/paperclip/pull/123",
        headRef: "feature",
        headSha: "a".repeat(40),
        baseRef: "master",
        baseSha: "b".repeat(40),
        body: "private pull request body",
        comments: [{ body: "private review comment" }],
        accessToken: "ghu_must_not_be_persisted",
        arbitraryNested: { credential: "also-must-not-be-persisted" },
      },
    };
    let poll = 0;
    const connector = {
      getCapabilities: vi.fn(async () => ["github.code" as const]),
      startAuthorization: vi.fn(),
      claim: vi.fn(),
      refresh: vi.fn(),
      revoke: vi.fn(),
      setWebhookBinding: vi.fn(async () => undefined),
      leaseEvents: vi.fn(async () => ({ leaseId: `lease-${++poll}`, events: [leasedEvent], failedEventIds: ["undecryptable-delivery"] })),
      acknowledgeEvents: vi.fn(async () => 1),
    } as unknown as WebhookBrokerConnector;
    let currentTime = new Date("2026-09-04T12:00:05.000Z");
    const service = githubConnectionEventService(db, { connector, now: () => currentTime });

    if (activeSetup) {
      // An existing personal connection can leave a long empty-queue backoff
      // before a new dedicated App starts its signed-ping verification.
      for (const delay of [0, 10_000, 20_000, 40_000, 80_000]) {
        currentTime = new Date(currentTime.getTime() + delay);
        vi.mocked(connector.leaseEvents).mockResolvedValueOnce(null);
        await service.pollOnce();
      }
      currentTime = new Date(currentTime.getTime() + 5_000);
      await expect(service.pollOnce()).resolves.toMatchObject({ leased: 0 });
      expect(connector.leaseEvents).toHaveBeenCalledTimes(5);
    }

    let releaseRefresh!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const held = new Promise<void>(resolve => { releaseRefresh = resolve; });
    const resolver = externalObjectService(db, { github: false, resolvers: [{
      providerKey: "github", resolve: async () => {
        markStarted(); await held;
        return { ok: true, snapshot: { statusKey: "open", statusCategory: "open", statusTone: "info", isTerminal: false } };
      },
    }] });
    const oldRefresh = resolver.refreshObject(externalObjectId, { companyId, force: true });
    await started;

    const warning = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const outcome = await service.pollOnce({ forSetup: activeSetup });
    const [processingReceipt] = await db.select().from(connectionEventDeliveries).where(eq(connectionEventDeliveries.providerDeliveryId, leasedEvent.id));
    expect(processingReceipt?.lastError).toBeNull();
    expect(outcome).toMatchObject({ leased: 2, processed: 1, duplicate: 0, failed: 1 });
    expect(warning.mock.calls).toEqual([[{
      deliveryId: "undecryptable-delivery", reason: "inner_event_authentication_failed",
    }, "GitHub connector event retained for retry"]]);
    warning.mockRestore();
    releaseRefresh();
    await expect(oldRefresh).resolves.toMatchObject({ refreshed: false, reason: "refresh_superseded" });
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, confirmation!.id)))[0]!.status).toBe("accepted");
    const [snapshot] = await db.select().from(externalObjects).where(eq(externalObjects.id, externalObjectId));
    expect(snapshot).toMatchObject({
      statusKey: "merged",
      statusLabel: "Merged",
      statusCategory: "succeeded",
      statusTone: "success",
      liveness: "fresh",
      isTerminal: true,
      nextRefreshAt: null,
      refreshToken: null,
      refreshStartedAt: null,
      remoteVersion: "2026-09-04T11:59:01.000Z",
      data: expect.objectContaining({ marker: "preserved", merged: true, headRef: "feature", baseSha: "b".repeat(40) }),
    });
    const [grant] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, grantId));
    expect(grant?.providerTenant?.github).toMatchObject({ webhookHealth: "healthy", lastWebhookAt: currentTime.toISOString() });
    const [receipt] = await db.select().from(connectionEventDeliveries).where(eq(
      connectionEventDeliveries.providerDeliveryId,
      leasedEvent.id,
    ));
    expect(receipt).toMatchObject({
      status: "processed",
      attempts: 1,
      provider: "github",
      normalizedPayload: {
        repository: "paperclipai/paperclip",
        number: 123,
        state: "closed",
        merged: true,
        mergedAt: "2026-09-04T11:59:00.000Z",
        updatedAt: "2026-09-04T11:59:01.000Z",
        url: "https://github.com/paperclipai/paperclip/pull/123",
        headRef: "feature",
        headSha: "a".repeat(40),
        baseRef: "master",
        baseSha: "b".repeat(40),
      },
    });
    expect(JSON.stringify(receipt)).not.toMatch(/private pull request|private review|ghu_|also-must-not/);
    const [activity] = await db.select().from(activityLog).where(eq(activityLog.action, "tool_connection.webhook_processed"));
    expect(activity?.details).toEqual({
      provider: "github",
      event: "pull_request",
      action: "closed",
      deliveryId: leasedEvent.id,
      installationId: "101",
      repositoryId: "99",
    });
    expect(connector.acknowledgeEvents).toHaveBeenCalledTimes(1);
    expect(connector.acknowledgeEvents).toHaveBeenLastCalledWith(expect.objectContaining({
      deliveryIds: [leasedEvent.id],
    }));
    expect(await db.select().from(connectionEventDeliveries).where(eq(
      connectionEventDeliveries.providerDeliveryId, "undecryptable-delivery",
    ))).toEqual([]);

    currentTime = new Date(currentTime.getTime() + 6_000);
    await expect(service.pollOnce()).resolves.toMatchObject({ leased: 2, processed: 0, duplicate: 1, failed: 1 });
    const [duplicateReceipt] = await db.select().from(connectionEventDeliveries).where(eq(
      connectionEventDeliveries.providerDeliveryId,
      leasedEvent.id,
    ));
    expect(duplicateReceipt?.attempts).toBe(1);
    expect(connector.acknowledgeEvents).toHaveBeenCalledTimes(2);
    vi.mocked(connector.leaseEvents).mockResolvedValue({
      leaseId: "failed-only", events: [], failedEventIds: ["undecryptable-delivery"],
    });
    currentTime = new Date(currentTime.getTime() + 6_000);
    await expect(service.pollOnce()).resolves.toMatchObject({ leased: 1, processed: 0, failed: 1 });
    expect(connector.acknowledgeEvents).toHaveBeenCalledTimes(2);
  });

  it.each([false, true, "rollback-race"])("applies installation events once without discarding newer verified access (mode: %s)", async (mode) => {
    const refreshed = mode === true;
    const companyId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const grantId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "GHI" });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `github-${randomUUID()}`,
      name: "GitHub",
      type: "mcp_http",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "GitHub",
      uid: `github-${randomUUID()}`,
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "per_user",
      status: "active",
      enabled: true,
      healthCheckedAt: new Date("2026-09-04T11:59:05.000Z"),
      config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
      transportConfig: {},
    });
    await db.insert(connectionGrants).values({
      id: grantId,
      companyId,
      connectionId,
      kind: "user",
      subjectUserId: `github-owner-${randomUUID()}`,
      status: "active",
      isDefault: false,
      providerTenant: {
        oauth: { strategy: "paperclip_cloud_connector", accessTokenExpiresAt: null },
        github: {
          userId: "42",
          login: "octocat",
          installationCount: 1,
          repositoryCount: 3,
          repositorySelection: "selected",
          installationIds: ["101"],
          installationOwnerLogins: ["paperclipai"],
          repositories: [{ id: "203", fullName: "paperclipai/removed", installationId: "101" }],
          webhookHealth: "pending",
        },
      },
    });

    const leasedEvent = {
      id: "delivery_repository_change_101",
      provider: "github" as const,
      event: "installation_repositories",
      action: "added",
      installationId: "101",
      repositoryId: null,
      createdAt: "2026-09-04T12:00:00.000Z",
      bindingIds: [`${grantId}_101`],
      payload: {
        repositorySelection: "selected",
        repositoriesAdded: ["201", "202"],
        repositoriesRemoved: ["203"],
      },
    };
    let poll = 0;
    const connector = {
      getCapabilities: vi.fn(async () => ["github.code" as const]),
      startAuthorization: vi.fn(),
      claim: vi.fn(),
      refresh: vi.fn(),
      revoke: vi.fn(),
      setWebhookBinding: vi.fn(async () => undefined),
      leaseEvents: vi.fn(async () => {
        if (refreshed) {
          const [latest] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, grantId));
          await db.update(connectionGrants).set({ providerTenant: {
            ...latest!.providerTenant,
            github: { ...latest!.providerTenant!.github!, lastAccessRefreshAt: "2026-09-04T12:00:02.000Z" },
          } }).where(eq(connectionGrants.id, grantId));
        }
        return ({ leaseId: `lease-${++poll}`, events: [leasedEvent] });
      }),
      acknowledgeEvents: vi.fn(async () => 1),
    } as unknown as WebhookBrokerConnector;
    let currentTime = new Date("2026-09-04T12:00:05.000Z");
    const service = githubConnectionEventService(db, { connector, now: () => currentTime });

    const health = await startToolHealthWorker(db, companyId, currentTime);
    try {
      await health.expectDeadline(new Date("2026-09-04T12:14:05.000Z").getTime());
      const unsubscribe = subscribeCompanyLiveEvents(companyId, () => {
        throw new Error("fixture live subscriber failed");
      });
      try {
        const competing = githubConnectionEventService(db, { connector, now: () => currentTime });
        if (mode === "rollback-race") {
          let enter!: () => void, release!: () => void, releaseFailure!: () => void;
          const entered = new Promise<void>(resolve => { enter = resolve; });
          const mayRollback = new Promise<void>(resolve => { release = resolve; });
          const mayMarkFailure = new Promise<void>(resolve => { releaseFailure = resolve; });
          const transaction = db.transaction.bind(db), update = db.update.bind(db);
          let first = true;
          vi.spyOn(db, "transaction").mockImplementation(((callback: (tx: unknown) => Promise<unknown>) => {
            const rejectAfterApply = first; first = false;
            return transaction(async tx => {
              const value = await callback(tx);
              if (rejectAfterApply) { enter(); await mayRollback; throw new Error("fixture rollback before receipt commit"); }
              return value;
            });
          }) as typeof db.transaction);
          vi.spyOn(db, "update").mockImplementation(((table: unknown) => {
            const builder = update(table as typeof connectionEventDeliveries);
            if (table === connectionEventDeliveries) {
              const set = builder.set.bind(builder);
              builder.set = ((values: Parameters<typeof set>[0]) => {
                const statement = set(values);
                if (values.status === "failed") {
                  const where = statement.where.bind(statement);
                  statement.where = (async (...args: Parameters<typeof where>) => { await mayMarkFailure; return where(...args); }) as typeof statement.where;
                }
                return statement;
              }) as typeof builder.set;
            }
            return builder;
          }) as typeof db.update);
          const rejected = service.pollOnce();
          const firstResult = Promise.allSettled([rejected]);
          try {
            await entered;
            const succeeding = competing.pollOnce();
            release();
            expect(await succeeding).toMatchObject({ processed: 1, failed: 0 });
            expect((await db.select().from(connectionEventDeliveries).where(eq(connectionEventDeliveries.providerDeliveryId, leasedEvent.id)))[0]!.status).toBe("processed");
            releaseFailure();
            expect(await rejected).toMatchObject({ failed: 1 });
            expect((await db.select().from(connectionEventDeliveries).where(eq(connectionEventDeliveries.providerDeliveryId, leasedEvent.id)))[0]!.status).toBe("processed");
          } finally { release(); releaseFailure(); await firstResult; vi.restoreAllMocks(); }
        } else {
          const outcomes = await Promise.all([service.pollOnce(), competing.pollOnce()]);
          expect(outcomes.reduce((sum, result) => sum + result.processed, 0)).toBe(1);
          expect(outcomes.reduce((sum, result) => sum + result.duplicate, 0)).toBe(1);
          expect(outcomes.every(result => result.failed === 0)).toBe(true);
        }
      } finally { unsubscribe(); }
      await health.expectDeadline(currentTime.getTime() + 900_000 - (refreshed ? 60_000 : 0));
      await health.expectQuiet();
    } finally { await health.stop(); }
    let [grant] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, grantId));
    expect(grant?.providerTenant?.github).toMatchObject({ repositoryCount: refreshed ? 3 : 4, webhookHealth: "healthy" });
    if (refreshed) {
      expect(grant?.providerTenant?.github?.repositories).toHaveLength(1);
    } else {
      expect(grant?.providerTenant?.github?.repositories).toBeUndefined();
    }

    currentTime = new Date(currentTime.getTime() + 6_000);
    await expect(service.pollOnce()).resolves.toMatchObject({ processed: 0, duplicate: 1, failed: 0 });
    [grant] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, grantId));
    expect(grant?.providerTenant?.github?.repositoryCount).toBe(refreshed ? 3 : 4);
    const [receipt] = await db.select().from(connectionEventDeliveries).where(eq(
      connectionEventDeliveries.providerDeliveryId,
      leasedEvent.id,
    ));
    expect(receipt).toMatchObject({ status: "processed", attempts: mode === "rollback-race" ? 2 : 1 });
  });
  it("backs a failed lease off exponentially instead of retrying every 5s, and resets after a success", async () => {
    const companyId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "GHB" });
    await db.insert(toolApplications).values({ id: applicationId, companyId, applicationKey: `github-${randomUUID()}`,
      name: "GitHub", type: "mcp_http", status: "active" });
    await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId, name: "GitHub",
      uid: `github-${randomUUID()}`, transport: "mcp_remote", authKind: "oauth", credentialPolicy: "per_user",
      status: "active", enabled: true, config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
      transportConfig: {} });
    await db.insert(connectionGrants).values({ id: randomUUID(), companyId, connectionId, kind: "user",
      subjectUserId: `github-owner-${randomUUID()}`, status: "active", isDefault: false,
      providerTenant: { oauth: { strategy: "paperclip_cloud_connector", accessTokenExpiresAt: null } } });

    let currentTime = new Date("2099-01-01T00:00:00.000Z");
    const busy = () => new PaperclipCloudConnectorError("Paperclip Cloud connector rejected the request", "CONNECTOR_REQUEST_FAILED",
      503, currentTime.getTime() + 5_000, "CONNECTOR_BUSY");
    const connector = {
      getCapabilities: vi.fn(async () => ["github.code" as const]),
      setWebhookBinding: vi.fn(async () => undefined),
      leaseEvents: vi.fn(async () => { throw busy(); }),
      acknowledgeEvents: vi.fn(async () => 0),
    } as unknown as WebhookBrokerConnector;
    const service = githubConnectionEventService(db, { connector, now: () => currentTime, random: () => 1 });
    const advance = (ms: number) => { currentTime = new Date(currentTime.getTime() + ms); };

    // Each failure doubles the hold: delivery retries (forDelivery bypasses the
    // ordinary schedule) and wakes inside it never reach the broker.
    let calls = 0;
    for (const backoff of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
      await expect(service.pollOnce({ forDelivery: true })).rejects.toBeInstanceOf(PaperclipCloudConnectorError);
      expect(connector.leaseEvents).toHaveBeenCalledTimes(++calls);
      expect(service.nextPollAt()).toBe(currentTime.getTime() + backoff);
      advance(backoff - 1);
      vi.mocked(reconcilePendingSlackCloudEnrollments).mockClear();
      vi.mocked(reconcileRegisteredSlackFormWork).mockClear();
      await expect(service.pollOnce({ forDelivery: true })).resolves.toMatchObject({ leased: 0 });
      // The hold covers only the broker lease: Slack enrollment and form work still run.
      expect(reconcilePendingSlackCloudEnrollments).toHaveBeenCalledTimes(1);
      expect(reconcileRegisteredSlackFormWork).toHaveBeenCalledTimes(1);
      await expect(service.pollOnce()).resolves.toMatchObject({ leased: 0 });
      expect(connector.leaseEvents).toHaveBeenCalledTimes(calls);
      advance(1);
    }

    // A success clears the backoff, so the next failure starts again at 5s.
    vi.mocked(connector.leaseEvents).mockResolvedValueOnce(null);
    await expect(service.pollOnce({ forDelivery: true })).resolves.toMatchObject({ leased: 0 });
    expect(connector.leaseEvents).toHaveBeenCalledTimes(++calls);
    await expect(service.pollOnce({ forDelivery: true })).rejects.toBeInstanceOf(PaperclipCloudConnectorError);
    expect(service.nextPollAt()).toBe(currentTime.getTime() + 5_000);
  });

  it("keeps the verified repository snapshot when an installation only accepts new permissions", async () => {
    // PAPERCLIP-BACKEND-3W (2026-12-23): installation.new_permissions_accepted
    // discarded the repository list, so authorized projects asked for GitHub
    // access again until the next access refresh.
    const companyId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const grantId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "GHP" });
    await db.insert(toolApplications).values({ id: applicationId, companyId, applicationKey: `github-${randomUUID()}`,
      name: "GitHub", type: "mcp_http", status: "active" });
    await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId, name: "GitHub",
      uid: `github-${randomUUID()}`, transport: "mcp_remote", authKind: "oauth", credentialPolicy: "per_user",
      status: "active", enabled: true, config: { sourceTemplateKey: "github", oauth: { connectorProfile: "github.code" } },
      transportConfig: {} });
    const github = {
      userId: "42",
      login: "octocat",
      installationCount: 1,
      repositoryCount: 2,
      repositorySelection: "selected" as const,
      installationIds: ["101"],
      installationOwnerLogins: ["paperclipai"],
      repositories: [
        { id: "201", fullName: "paperclipai/paperclip", installationId: "101", private: false },
        { id: "202", fullName: "paperclipai/paperclip-cloud", installationId: "101", private: true },
      ],
      accessRevision: "verified-revision",
      lastAccessRefreshAt: "2026-09-04T11:00:00.000Z",
      webhookHealth: "pending" as const,
    };
    await db.insert(connectionGrants).values({ id: grantId, companyId, connectionId, kind: "user",
      subjectUserId: `github-owner-${randomUUID()}`, status: "active", isDefault: false,
      providerTenant: { oauth: { strategy: "paperclip_cloud_connector", accessTokenExpiresAt: null }, github } });

    const leasedEvent = {
      id: "delivery_new_permissions_101",
      provider: "github" as const,
      event: "installation",
      action: "new_permissions_accepted",
      installationId: "101",
      repositoryId: null,
      createdAt: "2026-09-04T12:00:00.000Z",
      bindingIds: [`${grantId}_101`],
      payload: {},
    };
    const connector = {
      getCapabilities: vi.fn(async () => ["github.code" as const]),
      setWebhookBinding: vi.fn(async () => undefined),
      leaseEvents: vi.fn(async () => ({ leaseId: "lease-permissions", events: [leasedEvent] })),
      acknowledgeEvents: vi.fn(async () => 1),
    } as unknown as WebhookBrokerConnector;
    const currentTime = new Date("2026-09-04T12:00:05.000Z");
    const service = githubConnectionEventService(db, { connector, now: () => currentTime });

    await service.pollOnce({ forDelivery: true });

    const [delivery] = await db.select().from(connectionEventDeliveries)
      .where(eq(connectionEventDeliveries.providerDeliveryId, leasedEvent.id));
    expect(delivery?.status).toBe("processed");
    const [grant] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, grantId));
    const updated = grant!.providerTenant!.github!;
    expect(updated.repositories).toEqual(github.repositories);
    expect(updated.accessRevision).toBe("verified-revision");
    expect(updated.lastAccessRefreshAt).toBe(github.lastAccessRefreshAt);
    expect(updated.bindingSync).toBeUndefined();
    expect(updated).toMatchObject({ installationIds: ["101"], installationCount: 1, repositoryCount: 2,
      repositorySelection: "selected", webhookHealth: "healthy", lastWebhookAt: currentTime.toISOString() });
  });
});

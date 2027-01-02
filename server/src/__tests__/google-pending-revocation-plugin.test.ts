import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  companySecrets,
  companySecretVersions,
  connectionGrants,
  createDb,
  googlePendingRevocations,
  pluginConfig,
  plugins,
  toolApplications,
  toolConnections,
  userSecretDefinitions,
} from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  connectManagedGmail as connectManagedGmailFixture,
  deleteManagedGoogleTestRows,
  liveSecretCount as countLiveSecrets,
  REFRESH_TOKEN,
} from "./helpers/managed-google-connection.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { pluginOAuthBrokerId, resolveOAuthBrokerAvailability } from "../services/oauth-broker-plugin.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createLocalEncryptedCipher } from "../secrets/local-encrypted-provider.js";
import * as secretsModule from "../services/secrets.js";
import { revokeGoogleAccessForRemovedInstanceDetailed } from "../services/tool-access/connections/google-pending-revocation.js";

const { secretService } = secretsModule;

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("OAuth broker plugin confirmed-removal Google cleanup", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-google-retry-plugin-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
    await instanceSettingsService(db).updateExperimental({ enableGoogleWorkspaceConnector: true });
  }, 20_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db.delete(pluginConfig);
    await db.delete(plugins);
    await deleteManagedGoogleTestRows(db);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  const connectManagedGmail = (grantKind: "user" | "organization" = "user") => connectManagedGmailFixture(db, grantKind);
  const liveSecretCount = (companyId: string) => countLiveSecrets(db, companyId);

  it("queues Google revocation and content cleanup when a company-scoped OAuth broker plugin confirms removal, without affecting other companies or brokers", async () => {
    const fixtureA = await connectManagedGmail();
    const fixtureB = await connectManagedGmail();
    const pluginKey = `third-party.removed-broker-${randomUUID().slice(0, 8)}`;
    const otherBrokerId = pluginOAuthBrokerId("third-party.healthy-broker");

    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixtureA.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId: pluginOAuthBrokerId(pluginKey) },
      },
    }).where(eq(connectionGrants.id, fixtureA.grant.id));

    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixtureB.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId: otherBrokerId },
      },
    }).where(eq(connectionGrants.id, fixtureB.grant.id));

    const [pluginRow] = await db.insert(plugins).values({
      pluginKey,
      packageName: pluginKey,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Removed broker",
        description: "Test broker",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["oauth.broker.provide"],
        entrypoints: { worker: "dist/worker.js" },
      },
    }).returning();

    await db.insert(pluginConfig).values({
      pluginId: pluginRow!.id,
      companyId: fixtureA.company.id,
      configJson: {},
    });

    let confirmed = false;
    const workerManager = {
      isRunning: (id: string) => id === pluginRow!.id,
      getWorker: (id: string) => (id === pluginRow!.id ? { supportedMethods: ["getOAuthBrokerStatus"] } : undefined),
      call: vi.fn(async () => ({
        configured: true,
        status: "removed",
        confirmed,
        transientFailure: false,
        brokerBaseUrl: "https://broker.example",
        capabilities: [],
        instanceIdentity: { instanceId: "inst-removed", environment: "production" },
      })),
    } as unknown as PluginWorkerManager;

    // Unconfirmed removal (e.g. HTTP 401) must NOT revoke tokens or delete content.
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixtureA.company.id,
      pluginWorkerManager: workerManager,
    });
    expect(await db.select().from(googlePendingRevocations)).toHaveLength(0);
    expect(await liveSecretCount(fixtureA.company.id)).toBe(2);
    expect(await liveSecretCount(fixtureB.company.id)).toBe(2);

    // Confirmed removal triggers cleanup scoped strictly to Company A's matching broker.
    confirmed = true;
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixtureA.company.id,
      pluginWorkerManager: workerManager,
    });
    const pending = await db.select().from(googlePendingRevocations);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      companyId: fixtureA.company.id,
      connectionId: fixtureA.connectionId,
      grantId: fixtureA.grant.id,
      reason: "instance_removed",
    });
    expect(await liveSecretCount(fixtureA.company.id)).toBe(1);
    expect(await liveSecretCount(fixtureB.company.id)).toBe(2);

    const deletionEventsA = (await db.select().from(activityLog).where(eq(activityLog.companyId, fixtureA.company.id)))
      .filter((row) => row.action === "tool_connection.content_deletion_started");
    expect(deletionEventsA).toHaveLength(1);
    const deletionEventsB = (await db.select().from(activityLog).where(eq(activityLog.companyId, fixtureB.company.id)))
      .filter((row) => row.action === "tool_connection.content_deletion_started");
    expect(deletionEventsB).toHaveLength(0);

    // Repeated confirmed-removal probes do not duplicate content-deletion activity rows.
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixtureA.company.id,
      pluginWorkerManager: workerManager,
    });
    const deletionEventsAfter = (await db.select().from(activityLog).where(eq(activityLog.companyId, fixtureA.company.id)))
      .filter((row) => row.action === "tool_connection.content_deletion_started");
    expect(deletionEventsAfter).toHaveLength(1);
  });

  it("scopes managed OAuth broker confirmed removal to the observed company while covering plugin-pinned and legacy-pinned grants", async () => {
    const fixturePlugin = await connectManagedGmail();
    const fixtureOtherCompany = await connectManagedGmail();
    const fixtureOtherBroker = await connectManagedGmail();
    const catalogKey = "cloud-connectors";
    const managedPluginKey = `paperclip-cloud.plugin-cloud-connectors-${randomUUID().slice(0, 8)}`;

    // Add a legacy-pinned Gmail connection inside Company A alongside the plugin-pinned one.
    const secrets = secretService(db);
    const [legacyApp] = await db.insert(toolApplications).values({
      companyId: fixturePlugin.company.id,
      name: "Gmail Legacy",
      type: "mcp_http",
      metadata: { sourceTemplateKey: "gmail" },
    }).returning();
    const legacyConnId = randomUUID();
    const legacyRefreshDef = await db.insert(userSecretDefinitions).values({
      companyId: fixturePlugin.company.id,
      key: `tool_oauth.${legacyConnId}.refresh`,
      name: "Legacy refresh",
      provider: "local_encrypted",
    }).returning().then((r) => r[0]!);
    const legacyRefreshSecret = await secrets.createCurrentUserSecretValue(fixturePlugin.company.id, fixturePlugin.userId, {
      definitionId: legacyRefreshDef.id,
      value: `legacy-refresh-${randomUUID()}`,
    });
    const legacyConfig = {
      sourceTemplateKey: "gmail",
      oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "gmail.draft" },
    };
    const [legacyConn] = await db.insert(toolConnections).values({
      id: legacyConnId,
      companyId: fixturePlugin.company.id,
      applicationId: legacyApp!.id,
      name: "Gmail Legacy",
      uid: randomUUID(),
      transport: "mcp_remote",
      authKind: "oauth",
      status: "active",
      enabled: true,
      config: legacyConfig,
      transportConfig: legacyConfig,
    }).returning();
    await db.insert(connectionGrants).values({
      companyId: fixturePlugin.company.id,
      connectionId: legacyConn!.id,
      kind: "user",
      subjectUserId: fixturePlugin.userId,
      status: "active",
      isDefault: false,
      credentialSecretRefs: [
        { secretId: legacyRefreshSecret.id, versionSelector: "latest", configPath: "oauth.refresh_token", required: false, label: "Refresh" },
      ] as never,
      providerTenant: {
        externalId: fixturePlugin.userId,
        oauth: { strategy: "paperclip_cloud_connector" },
      },
    });

    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixturePlugin.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId: pluginOAuthBrokerId(managedPluginKey) },
      },
    }).where(eq(connectionGrants.id, fixturePlugin.grant.id));

    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixtureOtherCompany.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId: pluginOAuthBrokerId(managedPluginKey) },
      },
    }).where(eq(connectionGrants.id, fixtureOtherCompany.grant.id));

    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixtureOtherBroker.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId: pluginOAuthBrokerId("third-party.separate-broker") },
      },
    }).where(eq(connectionGrants.id, fixtureOtherBroker.grant.id));

    const [pluginRow] = await db.insert(plugins).values({
      pluginKey: managedPluginKey,
      packageName: managedPluginKey,
      version: "0.4.0",
      status: "ready",
      manifestJson: {
        id: managedPluginKey,
        apiVersion: 1,
        version: "0.4.0",
        displayName: "Paperclip Cloud Connectors",
        description: "Managed Cloud broker",
        author: "Paperclip",
        categories: ["connector"],
        capabilities: ["oauth.broker.provide"],
        entrypoints: { worker: "dist/worker.js" },
      },
    }).returning();

    const catalogRoot = await mkdtemp(path.join(tmpdir(), "google-removed-managed-broker-"));
    try {
      const pluginDir = path.join(catalogRoot, "distribution", catalogKey);
      await mkdir(path.join(pluginDir, "dist"), { recursive: true });
      await writeFile(
        path.join(pluginDir, "package.json"),
        JSON.stringify({ version: "0.4.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
      );
      await writeFile(path.join(pluginDir, "dist/manifest.js"), "export default {};");
      await writeFile(path.join(pluginDir, "dist/worker.js"), "export {};");
      await writeFile(
        path.join(catalogRoot, "distribution/catalog.json"),
        JSON.stringify({
          schemaVersion: 1,
          plugins: [{
            key: catalogKey,
            pluginKey: managedPluginKey,
            version: "0.4.0",
            directory: catalogKey,
            digest: distributionBundleDigest(pluginDir),
          }],
        }),
      );

      const workerManager = {
        isRunning: (id: string) => id === pluginRow!.id,
        getWorker: (id: string) => (id === pluginRow!.id ? { supportedMethods: ["getOAuthBrokerStatus"] } : undefined),
        call: vi.fn(async () => ({
          configured: true,
          status: "removed",
          confirmed: true,
          transientFailure: false,
          brokerBaseUrl: "https://my.paperclip.app",
          capabilities: [],
          instanceIdentity: { instanceId: "inst-cloud-removed", environment: "production" },
        })),
      } as unknown as PluginWorkerManager;

      const managedEnv = {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: catalogRoot,
        PAPERCLIP_MANAGED_CONFIG: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "2026.720.0",
          features: {},
          plugins: {
            autoInstall: [catalogKey],
            enabledCompanies: { [catalogKey]: [fixturePlugin.company.id, fixtureOtherCompany.company.id] },
          },
        }),
      };

      // Confirming removal while probing Company A cleans up BOTH plugin-pinned and legacy-pinned
      // connections in Company A, without crossing into Company B or unrelated third-party brokers.
      await resolveOAuthBrokerAvailability(db, {
        companyId: fixturePlugin.company.id,
        pluginWorkerManager: workerManager,
        env: managedEnv,
      });

      const pendingAfterA = await db.select().from(googlePendingRevocations);
      expect(pendingAfterA).toHaveLength(2);
      expect(pendingAfterA.every((row) => row.companyId === fixturePlugin.company.id && row.reason === "instance_removed")).toBe(true);
      expect(await liveSecretCount(fixturePlugin.company.id)).toBe(1);
      expect(await liveSecretCount(fixtureOtherCompany.company.id)).toBe(2);
      expect(await liveSecretCount(fixtureOtherBroker.company.id)).toBe(2);

      // Probing Company B subsequently cleans up Company B while still leaving the third-party broker untouched.
      await resolveOAuthBrokerAvailability(db, {
        companyId: fixtureOtherCompany.company.id,
        pluginWorkerManager: workerManager,
        env: managedEnv,
      });

      const pendingAfterB = await db.select().from(googlePendingRevocations);
      expect(pendingAfterB).toHaveLength(3);
      expect(pendingAfterB.some((row) => row.companyId === fixtureOtherCompany.company.id)).toBe(true);
      expect(await liveSecretCount(fixtureOtherCompany.company.id)).toBe(1);
      expect(await liveSecretCount(fixtureOtherBroker.company.id)).toBe(2);
    } finally {
      await rm(catalogRoot, { recursive: true, force: true });
    }
  });

  it("retries local refresh-token deletion on subsequent confirmed-removal probes when a transient vault failure occurs", async () => {
    const fixture = await connectManagedGmail();
    const pluginKey = `third-party.retry-secret-${randomUUID().slice(0, 8)}`;

    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixture.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId: pluginOAuthBrokerId(pluginKey) },
      },
    }).where(eq(connectionGrants.id, fixture.grant.id));

    const [pluginRow] = await db.insert(plugins).values({
      pluginKey,
      packageName: pluginKey,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Retry broker",
        description: "Test broker",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["oauth.broker.provide"],
        entrypoints: { worker: "dist/worker.js" },
      },
    }).returning();

    await db.insert(pluginConfig).values({
      pluginId: pluginRow!.id,
      companyId: fixture.company.id,
      configJson: {},
    });

    const workerManager = {
      isRunning: (id: string) => id === pluginRow!.id,
      getWorker: (id: string) => (id === pluginRow!.id ? { supportedMethods: ["getOAuthBrokerStatus"] } : undefined),
      call: vi.fn(async () => ({
        configured: true,
        status: "removed",
        confirmed: true,
        transientFailure: false,
        brokerBaseUrl: "https://broker.example",
        capabilities: [],
        instanceIdentity: { instanceId: "inst-retry-secret", environment: "production" },
      })),
    } as unknown as PluginWorkerManager;

    const realSecrets = secretService(db);
    let failFirstRemove = true;
    const removeSpy = vi.fn(async (secretId: string, opts?: { expectedVersion?: number }) => {
      if (failFirstRemove) {
        failFirstRemove = false;
        throw new Error("transient vault deletion error");
      }
      return realSecrets.remove(secretId, opts);
    });
    vi.spyOn(secretsModule, "secretService").mockImplementation((targetDb) => {
      const svc = realSecrets;
      if (targetDb !== db) return svc;
      return { ...svc, remove: removeSpy } as unknown as ReturnType<typeof secretService>;
    });

    // First probe queues pending revocation, fails local secret deletion, and must NOT latch completion.
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(await db.select().from(googlePendingRevocations)).toHaveLength(1);
    expect(await liveSecretCount(fixture.company.id)).toBe(2);

    // Second probe retries local secret deletion and succeeds, latching completion afterward.
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });
    expect(removeSpy).toHaveBeenCalledTimes(2);
    expect(await liveSecretCount(fixture.company.id)).toBe(1);

    // Third probe is now a no-op because completion latched cleanly once deletion succeeded.
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });
    expect(removeSpy).toHaveBeenCalledTimes(2);
  });

  async function addPinnedGmailConnection(input: {
    companyId: string;
    userId: string;
    brokerId: string;
    refreshToken: string;
  }) {
    const secrets = secretService(db);
    const [app] = await db.insert(toolApplications).values({
      companyId: input.companyId,
      name: `Gmail ${randomUUID().slice(0, 6)}`,
      type: "mcp_http",
      metadata: { sourceTemplateKey: "gmail" },
    }).returning();
    const connectionId = randomUUID();
    const refreshDef = await db.insert(userSecretDefinitions).values({
      companyId: input.companyId,
      key: `tool_oauth.${connectionId}.refresh`,
      name: "Gmail refresh",
      provider: "local_encrypted",
    }).returning().then((rows) => rows[0]!);
    const refreshSecret = await secrets.createCurrentUserSecretValue(input.companyId, input.userId, {
      definitionId: refreshDef.id,
      value: input.refreshToken,
    });
    const config = {
      sourceTemplateKey: "gmail",
      oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "gmail.draft" },
    };
    const [connection] = await db.insert(toolConnections).values({
      id: connectionId,
      companyId: input.companyId,
      applicationId: app!.id,
      name: "Gmail",
      uid: randomUUID(),
      transport: "mcp_remote",
      authKind: "oauth",
      status: "active",
      enabled: true,
      config,
      transportConfig: config,
    }).returning();
    const [grant] = await db.insert(connectionGrants).values({
      companyId: input.companyId,
      connectionId: connection!.id,
      kind: "user",
      subjectUserId: input.userId,
      status: "active",
      isDefault: false,
      credentialSecretRefs: [
        { secretId: refreshSecret.id, versionSelector: "latest", configPath: "oauth.refresh_token", required: false, label: "Refresh" },
      ] as never,
      providerTenant: {
        externalId: input.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId: input.brokerId },
      },
    }).returning();
    return { connectionId: connection!.id, grant: grant!, refreshSecretId: refreshSecret.id };
  }

  it("serializes grant broker check and secret version read with FOR SHARE so a concurrent reconnect to another broker never loses its new refresh token", async () => {
    const fixture = await connectManagedGmail();
    const brokerA = pluginOAuthBrokerId(`third-party.removed-a-${randomUUID().slice(0, 8)}`);
    const brokerB = pluginOAuthBrokerId(`third-party.active-b-${randomUUID().slice(0, 8)}`);
    const refreshSecretId = fixture.grant.credentialSecretRefs.find((ref) => ref.configPath === "oauth.refresh_token")!.secretId;
    const brokerBToken = `broker-b-refresh-${randomUUID()}`;

    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixture.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId: brokerA },
      },
    }).where(eq(connectionGrants.id, fixture.grant.id));

    // Case 1: Reconnect through broker B locks the grant FOR UPDATE before cleanup scans.
    // Cleanup's FOR SHARE on connection_grants must wait for reconnect to commit and then
    // observe broker B, capturing nothing and leaving broker B's live v2 refresh token intact.
    let signalReconnectLocked!: () => void;
    const reconnectLocked = new Promise<void>((resolve) => {
      signalReconnectLocked = resolve;
    });
    let releaseReconnect!: () => void;
    const allowReconnectFinish = new Promise<void>((resolve) => {
      releaseReconnect = resolve;
    });

    const reconnectTx = withAccountHomeSecretMutationLock(undefined, fixture.company.id, () =>
      db.transaction(async (tx) => {
        await tx.select({ id: connectionGrants.id }).from(connectionGrants)
          .where(eq(connectionGrants.id, fixture.grant.id))
          .for("update");
        signalReconnectLocked();
        await allowReconnectFinish;
        await secretService(tx).rotate(refreshSecretId, { value: brokerBToken });
        await tx.update(connectionGrants).set({
          providerTenant: {
            externalId: fixture.userId,
            oauth: { strategy: "paperclip_cloud_connector", brokerId: brokerB },
          },
        }).where(eq(connectionGrants.id, fixture.grant.id));
      }),
    );

    await reconnectLocked;

    let cleanupFinished = false;
    const cleanupPromise = revokeGoogleAccessForRemovedInstanceDetailed(
      db,
      (secretId, expectedVersion) => secretService(db).remove(secretId, { expectedVersion }),
      { companyId: fixture.company.id, brokerIds: [brokerA] },
    ).finally(() => {
      cleanupFinished = true;
    });

    // Give cleanup time to reach the grant lock; it must remain blocked behind FOR UPDATE.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(cleanupFinished).toBe(false);

    releaseReconnect();
    const [, cleanupResult] = await Promise.all([reconnectTx, cleanupPromise]);

    expect(cleanupResult).toEqual({ queued: 0, failedSecretDeletions: 0 });
    expect(await db.select().from(googlePendingRevocations)).toHaveLength(0);
    const [secretAfterCase1] = await db.select().from(companySecrets).where(eq(companySecrets.id, refreshSecretId));
    expect(secretAfterCase1?.deletedAt).toBeNull();
    expect(secretAfterCase1?.latestVersion).toBe(2);
    const [version2Case1] = await db.select().from(companySecretVersions)
      .where(and(eq(companySecretVersions.secretId, refreshSecretId), eq(companySecretVersions.version, 2)));
    expect(createLocalEncryptedCipher("read").decrypt(version2Case1!.material)).toBe(brokerBToken);
    const deletionEventsCase1 = (await db.select().from(activityLog).where(eq(activityLog.companyId, fixture.company.id)))
      .filter((row) => row.action === "tool_connection.content_deletion_started");
    expect(deletionEventsCase1).toHaveLength(0);

    // Case 2: Cleanup scans under broker A first (version 1), then reconnect to broker B
    // commits before removeSecret executes. expectedVersion (1) must preserve broker B's v2 secret
    // while only broker A's old v1 token is queued under broker A.
    const fixture2 = await connectManagedGmail();
    const refreshSecretId2 = fixture2.grant.credentialSecretRefs.find((ref) => ref.configPath === "oauth.refresh_token")!.secretId;
    const brokerBToken2 = `broker-b-refresh-2-${randomUUID()}`;

    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixture2.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId: brokerA },
      },
    }).where(eq(connectionGrants.id, fixture2.grant.id));

    const seenExpectedVersions: number[] = [];
    const cleanupResult2 = await revokeGoogleAccessForRemovedInstanceDetailed(
      db,
      async (secretId, expectedVersion) => {
        seenExpectedVersions.push(expectedVersion);
        await secretService(db).rotate(secretId, { value: brokerBToken2 });
        await db.update(connectionGrants).set({
          providerTenant: {
            externalId: fixture2.userId,
            oauth: { strategy: "paperclip_cloud_connector", brokerId: brokerB },
          },
        }).where(eq(connectionGrants.id, fixture2.grant.id));
        return secretService(db).remove(secretId, { expectedVersion });
      },
      { companyId: fixture2.company.id, brokerIds: [brokerA] },
    );

    expect(cleanupResult2).toEqual({ queued: 1, failedSecretDeletions: 0 });
    expect(seenExpectedVersions).toEqual([1]);
    const [pending2] = await db.select().from(googlePendingRevocations);
    expect(pending2?.tokenMaterial?.brokerId).toBe(brokerA);
    expect(createLocalEncryptedCipher("read").decrypt(pending2!.tokenMaterial)).toBe(REFRESH_TOKEN);
    const [secretAfterCase2] = await db.select().from(companySecrets).where(eq(companySecrets.id, refreshSecretId2));
    expect(secretAfterCase2?.deletedAt).toBeNull();
    expect(secretAfterCase2?.latestVersion).toBe(2);
    const [version2Case2] = await db.select().from(companySecretVersions)
      .where(and(eq(companySecretVersions.secretId, refreshSecretId2), eq(companySecretVersions.version, 2)));
    expect(createLocalEncryptedCipher("read").decrypt(version2Case2!.material)).toBe(brokerBToken2);
  });

  it("prevents an in-flight confirmed-removal cleanup from marking a newer active registration complete, and re-runs cleanup on subsequent removal", async () => {
    const fixture = await connectManagedGmail();
    const pluginKey = `third-party.re-registered-broker-${randomUUID().slice(0, 8)}`;
    const brokerId = pluginOAuthBrokerId(pluginKey);

    await db.update(connectionGrants).set({
      providerTenant: {
        externalId: fixture.userId,
        oauth: { strategy: "paperclip_cloud_connector", brokerId },
      },
    }).where(eq(connectionGrants.id, fixture.grant.id));

    const [pluginRow] = await db.insert(plugins).values({
      pluginKey,
      packageName: pluginKey,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Re-registered broker",
        description: "Test broker",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["oauth.broker.provide"],
        entrypoints: { worker: "dist/worker.js" },
      },
    }).returning();

    await db.insert(pluginConfig).values({
      pluginId: pluginRow!.id,
      companyId: fixture.company.id,
      configJson: {},
    });

    let currentStatus: "removed" | "active" = "removed";
    const workerManager = {
      isRunning: (id: string) => id === pluginRow!.id,
      getWorker: (id: string) => (id === pluginRow!.id ? { supportedMethods: ["getOAuthBrokerStatus"] } : undefined),
      call: vi.fn(async () => ({
        configured: true,
        status: currentStatus,
        confirmed: true,
        transientFailure: false,
        brokerBaseUrl: "https://broker.example",
        capabilities: currentStatus === "active" ? ["gmail.draft"] : [],
        instanceIdentity: { instanceId: "inst-reregistered", environment: "production" },
      })),
    } as unknown as PluginWorkerManager;

    const realSecrets = secretService(db);
    let signalFirstRemoveEntered!: () => void;
    const firstRemoveEntered = new Promise<void>((resolve) => {
      signalFirstRemoveEntered = resolve;
    });
    let releaseFirstRemove!: () => void;
    const allowFirstRemoveFinish = new Promise<void>((resolve) => {
      releaseFirstRemove = resolve;
    });
    let signalThirdRemoveEntered!: () => void;
    const thirdRemoveEntered = new Promise<void>((resolve) => {
      signalThirdRemoveEntered = resolve;
    });
    let releaseThirdRemove!: () => void;
    const allowThirdRemoveFinish = new Promise<void>((resolve) => {
      releaseThirdRemove = resolve;
    });

    let removeCallCount = 0;
    const removeSpy = vi.fn(async (secretId: string, opts?: { expectedVersion?: number }) => {
      removeCallCount += 1;
      if (removeCallCount === 1) {
        signalFirstRemoveEntered();
        await allowFirstRemoveFinish;
      } else if (removeCallCount === 3) {
        signalThirdRemoveEntered();
        await allowThirdRemoveFinish;
      }
      return realSecrets.remove(secretId, opts);
    });
    vi.spyOn(secretsModule, "secretService").mockImplementation((targetDb) => {
      if (targetDb !== db) return secretService(targetDb);
      return { ...realSecrets, remove: removeSpy } as unknown as ReturnType<typeof secretService>;
    });

    // Subcase A: removed(g0) in flight -> active(g1) arrives -> g0 finishes -> fresh grant saved -> removed(g1).
    currentStatus = "removed";
    const firstRemoval = resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });
    await firstRemoveEntered;

    // Broker becomes active again while the older cleanup is still running.
    currentStatus = "active";
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });

    // Older cleanup finishes cleanly; it must NOT mark generation 1 complete.
    releaseFirstRemove();
    await firstRemoval;
    expect(removeSpy).toHaveBeenCalledTimes(1);

    // Save a fresh grant after the broker became active again.
    const freshGrant1 = await addPinnedGmailConnection({
      companyId: fixture.company.id,
      userId: fixture.userId,
      brokerId,
      refreshToken: `fresh-refresh-1-${randomUUID()}`,
    });

    // Next confirmed removal must scan and clean up the fresh grant.
    currentStatus = "removed";
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });
    expect(removeSpy).toHaveBeenCalledTimes(2);
    const [deletedFresh1] = await db.select().from(companySecrets).where(eq(companySecrets.id, freshGrant1.refreshSecretId));
    expect(deletedFresh1).toBeUndefined();
    expect(await db.select().from(googlePendingRevocations)).toHaveLength(2);

    // Subcase B: removed(g2) in flight -> active(g3) + fresh grant -> removed(g3) arrives WHILE g2 is still in flight.
    currentStatus = "active";
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });
    const freshGrant2 = await addPinnedGmailConnection({
      companyId: fixture.company.id,
      userId: fixture.userId,
      brokerId,
      refreshToken: `fresh-refresh-2-${randomUUID()}`,
    });

    currentStatus = "removed";
    const thirdRemoval = resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });
    await thirdRemoveEntered;

    // Active status + a third fresh grant + a new confirmed removal all arrive before thirdRemoval finishes.
    currentStatus = "active";
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });
    const freshGrant3 = await addPinnedGmailConnection({
      companyId: fixture.company.id,
      userId: fixture.userId,
      brokerId,
      refreshToken: `fresh-refresh-3-${randomUUID()}`,
    });
    currentStatus = "removed";
    const fourthRemoval = resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });

    releaseThirdRemove();
    await Promise.all([thirdRemoval, fourthRemoval]);

    expect(removeSpy).toHaveBeenCalledTimes(4);
    const [deletedFresh2] = await db.select().from(companySecrets).where(eq(companySecrets.id, freshGrant2.refreshSecretId));
    const [deletedFresh3] = await db.select().from(companySecrets).where(eq(companySecrets.id, freshGrant3.refreshSecretId));
    expect(deletedFresh2).toBeUndefined();
    expect(deletedFresh3).toBeUndefined();
    expect(await db.select().from(googlePendingRevocations)).toHaveLength(4);

    // Repeating removed now latches cleanly because generation 3 completed with no newer active status.
    await resolveOAuthBrokerAvailability(db, {
      companyId: fixture.company.id,
      pluginWorkerManager: workerManager,
    });
    expect(removeSpy).toHaveBeenCalledTimes(4);
  });
});

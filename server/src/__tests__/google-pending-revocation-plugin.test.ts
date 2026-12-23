import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  connectionGrants,
  createDb,
  googlePendingRevocations,
  pluginConfig,
  plugins,
  toolApplications,
  toolConnections,
  userSecretDefinitions,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  connectManagedGmail as connectManagedGmailFixture,
  deleteManagedGoogleTestRows,
  liveSecretCount as countLiveSecrets,
} from "./helpers/managed-google-connection.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { pluginOAuthBrokerId, resolveOAuthBrokerAvailability } from "../services/oauth-broker-plugin.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import * as secretsModule from "../services/secrets.js";

const { secretService } = secretsModule;

vi.mock("../services/google-sign-in-availability.js", () => ({ paperclipGoogleSignInAvailable: () => true }));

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
});

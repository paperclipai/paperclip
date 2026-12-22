import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  chatActions,
  chatEndpoints,
  companies,
  createDb,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1, WebhookBrokerChannel } from "@paperclipai/shared";
import { meterDatabaseStatements } from "../__tests__/helpers/database-statement-meter.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { resolveManagedPluginsScopes } from "./github-connection-events-scopes.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { invalidatePluginBrokerIdentityCache } from "./webhook-broker-identity.js";
import {
  listCompanyScopedWebhookBrokerPlugins,
  resolveAuthorizedWebhookBrokersForCompanies,
} from "./webhook-broker-plugin.js";
import {
  reconcilePendingSlackCloudEnrollments,
  registerSlackCloudEnrollmentOwner,
} from "./chat-channels/slack/cloud-enrollment.js";
import {
  createSlackFormConnectorAccess,
  reconcilePendingSlackFormWork,
} from "./chat-channels/slack/form-owner.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const MANAGED_CATALOG_KEY = "cloud-webhook-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-webhook-broker";
const THIRD_PARTY_PLUGIN_KEY = "acme.company-broker";

function makeManifest(id: string, channels: WebhookBrokerChannel[]): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: "Batch selection Postgres metering test plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["webhooks.broker.provide"],
    webhookBroker: { channels },
    entrypoints: { worker: "dist/worker.js" },
  };
}

describeDb("batched webhook broker selection and bounded Slack pending-work scans (Postgres)", () => {
  let pg: EmbeddedPostgresTestDatabase;
  let db: Db;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let root: string;

  async function measure<T>(work: () => Promise<T>) {
    const before = meter.read();
    meter.startLog();
    try {
      const result = await work();
      const statements = meter.stopLog();
      const after = meter.read();
      return {
        result,
        statements,
        statementCount: after.statements - before.statements,
        waits: after.waits - before.waits,
      };
    } catch (error) {
      meter.stopLog();
      throw error;
    }
  }

  async function seedCompanies(count: number): Promise<string[]> {
    const created: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const id = randomUUID();
      await db.insert(companies).values({
        id,
        name: `Batch Co ${i + 1}`,
        issuePrefix: `B${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      });
      created.push(id);
    }
    return created;
  }

  async function seedPlugin(pluginKey: string, channels: WebhookBrokerChannel[]): Promise<string> {
    const id = randomUUID();
    await db.insert(plugins).values({
      id,
      pluginKey,
      packageName: `@test/${pluginKey}`,
      version: "1.0.0",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: makeManifest(pluginKey, channels),
      status: "ready",
    });
    return id;
  }

  async function seedSlackPendingWork(companyIds: readonly string[], futureAt: string, instanceId: string) {
    for (let i = 0; i < companyIds.length; i += 1) {
      const companyId = companyIds[i]!;
      const [agent] = await db.insert(agents).values({
        companyId,
        name: `Slack Agent ${i}`,
        adapterType: "process",
        status: "idle",
      }).returning();
      const [app] = await db.insert(toolApplications).values({
        companyId,
        name: `Slack App ${i}`,
        type: "mcp_http",
      }).returning();
      const [conn] = await db.insert(toolConnections).values({
        companyId,
        applicationId: app!.id,
        uid: randomUUID(),
        name: `Slack Conn ${i}`,
        connectionPurpose: "channel",
        transport: "chat_sdk",
        authKind: "none",
      }).returning();
      const endpointId = randomUUID();
      const publicId = `pub_${endpointId.replace(/-/g, "")}`;
      await db.insert(chatEndpoints).values({
        id: endpointId,
        companyId,
        connectionId: conn!.id,
        provider: "slack",
        publicId,
        assignedAgentId: agent!.id,
        status: "active",
        setup: {
          step: "active",
          runtimeGeneration: 1,
          slackCloudIntent: {
            version: 1,
            id: `intent-${endpointId}`,
            subject: "user-1",
            instanceId,
            companyId,
            endpointId,
            publicId,
            connectionId: conn!.id,
            runtimeGeneration: 1,
            active: true,
            attempts: 0,
            nextAttemptAt: futureAt,
          },
        } as never,
      });
      await db.insert(chatActions).values({
        companyId,
        endpointId,
        kind: "slack_form_grant",
        providerActionId: `slack-form-grant:${endpointId}`,
        payload: {
          environment: "staging",
          binding: { instanceId },
        },
        status: "issued",
        result: {
          phase: "staged",
          nextAttemptAt: futureAt,
        },
      });
    }
  }

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("paperclip-webhook-broker-batch-");
    db = createDb(pg.connectionString);
    meter = meterDatabaseStatements(db, pg.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "webhook-broker-batch-"));
    const dir = path.join(root, "distribution", MANAGED_CATALOG_KEY);
    await mkdir(path.join(dir, "dist"), { recursive: true });
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
    );
    await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(dir, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [{
          key: MANAGED_CATALOG_KEY,
          pluginKey: MANAGED_PLUGIN_KEY,
          version: "1.0.0",
          directory: MANAGED_CATALOG_KEY,
          digest: distributionBundleDigest(dir),
        }],
      }),
    );
  });

  afterEach(async () => {
    await db.delete(chatActions);
    await db.delete(chatEndpoints);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(agents);
    await db.delete(pluginCompanySettings);
    await db.delete(pluginConfig);
    await db.delete(plugins);
    await db.delete(companies);
    await rm(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    meter?.uninstall();
    await pg?.cleanup();
  });

  it("keeps statements and waits constant O(1) across 1 vs 6 companies for batched webhook broker selection and managed scope resolution on Postgres", async () => {
    const companyIds = await seedCompanies(6);
    const thirdPartyId = await seedPlugin(THIRD_PARTY_PLUGIN_KEY, ["github-app"]);
    const managedId = await seedPlugin(MANAGED_PLUGIN_KEY, ["slack-events", "slack-forms"]);

    await db.insert(pluginConfig).values(
      companyIds.map((companyId) => ({ pluginId: thirdPartyId, companyId, configJson: {} })),
    );
    // Disable third-party plugin for company #3 to prove settings filtering in the batched query.
    await db.insert(pluginCompanySettings).values({
      pluginId: thirdPartyId,
      companyId: companyIds[2]!,
      enabled: false,
      settingsJson: {},
    });

    const tokens = new Map([[thirdPartyId, Symbol("tp")], [managedId, Symbol("mg")]]);
    const thirdPartyOnlyWm = {
      isRunning: (id: string) => id === thirdPartyId,
      getWorker: (id: string) => id === thirdPartyId ? { pluginId: id, status: "running", processToken: tokens.get(id) } : undefined,
      call: vi.fn(),
    } as unknown as PluginWorkerManager;

    // 1. resolveAuthorizedWebhookBrokersForCompanies: 1 company vs 6 companies -> identical O(1) statements & waits
    const oneCompanyResolve = await measure(() =>
      resolveAuthorizedWebhookBrokersForCompanies(db, [companyIds[0]!], {
        method: "leaseBrokerEvents",
        workerManager: thirdPartyOnlyWm,
        env: {},
      }),
    );
    const sixCompanyResolve = await measure(() =>
      resolveAuthorizedWebhookBrokersForCompanies(db, companyIds, {
        method: "leaseBrokerEvents",
        workerManager: thirdPartyOnlyWm,
        env: {},
      }),
    );

    expect(oneCompanyResolve.result.get(companyIds[0]!)?.pluginId).toBe(thirdPartyId);
    expect(sixCompanyResolve.result.get(companyIds[0]!)?.pluginId).toBe(thirdPartyId);
    expect(sixCompanyResolve.result.get(companyIds[2]!)).toBeNull();
    expect(sixCompanyResolve.result.get(companyIds[5]!)?.pluginId).toBe(thirdPartyId);

    // 1 plugins query + 1 concurrent Promise.all wave (plugin_company_settings + plugin_config) = 3 statements, 2 waits
    expect(oneCompanyResolve.statementCount).toBe(3);
    expect(oneCompanyResolve.waits).toBe(2);
    expect(sixCompanyResolve.statementCount).toBe(oneCompanyResolve.statementCount);
    expect(sixCompanyResolve.waits).toBe(oneCompanyResolve.waits);
    // Constant-bind uuid[] filter keeps parameter count O(1) even with 6 companies.
    const settingsQuery = sixCompanyResolve.statements.find((s) => s.sql.includes('"plugin_company_settings"'));
    const configQuery = sixCompanyResolve.statements.find((s) => s.sql.includes('"plugin_config"'));
    expect(settingsQuery?.parameters).toBeLessThanOrEqual(2);
    expect(configQuery?.parameters).toBeLessThanOrEqual(2);

    // 2. listCompanyScopedWebhookBrokerPlugins across all 6 companies -> 4 statements, 3 waits
    const sixCompanyList = await measure(() =>
      listCompanyScopedWebhookBrokerPlugins(db, {
        method: "leaseBrokerEvents",
        workerManager: thirdPartyOnlyWm,
        env: {},
      }),
    );
    expect(sixCompanyList.result.map((entry) => entry.companyId).sort()).toEqual(
      companyIds.filter((id) => id !== companyIds[2]).sort(),
    );
    expect(sixCompanyList.statementCount).toBe(4);
    expect(sixCompanyList.waits).toBe(3);

    // 3. resolveManagedPluginsScopes: 1 company vs 6 companies -> 2 statements in 1 parallel wave (waits === 1)
    const managedEnvOne: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: {
          autoInstall: [MANAGED_CATALOG_KEY],
          enabledCompanies: { [MANAGED_CATALOG_KEY]: [companyIds[0]!] },
        },
      }),
    };
    const managedEnvSix: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: {
          autoInstall: [MANAGED_CATALOG_KEY],
          enabledCompanies: { [MANAGED_CATALOG_KEY]: [...companyIds] },
        },
      }),
    };

    const oneScope = await measure(() =>
      resolveManagedPluginsScopes(
        db,
        [{ pluginId: managedId, pluginKey: MANAGED_PLUGIN_KEY, channels: ["slack-events", "slack-forms"] }],
        new Set(),
        managedEnvOne,
      ),
    );
    const sixScope = await measure(() =>
      resolveManagedPluginsScopes(
        db,
        [{ pluginId: managedId, pluginKey: MANAGED_PLUGIN_KEY, channels: ["slack-events", "slack-forms"] }],
        new Set(),
        managedEnvSix,
      ),
    );
    expect(oneScope.statementCount).toBe(2);
    expect(oneScope.waits).toBe(1);
    expect(sixScope.statementCount).toBe(oneScope.statementCount);
    expect(sixScope.waits).toBe(oneScope.waits);
  });

  it("bounds scans and batches broker lookups with constant statements and waits across 1 vs 6 companies in Slack pending enrollment and form-work scans on Postgres", async () => {
    const nowDate = new Date("2099-08-20T00:00:00.000Z");
    const futureAt = new Date(nowDate.getTime() + 60_000).toISOString();
    const instanceId = "inst-batch-managed";

    const managedId = await seedPlugin(MANAGED_PLUGIN_KEY, ["slack-events", "slack-forms"]);
    const env: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [MANAGED_CATALOG_KEY] },
      }),
    };

    let identityProbes = 0;
    const token = Symbol("managed-batch-pg");
    const workerManager = {
      isRunning: (id: string) => id === managedId,
      getWorker: (id: string) => id === managedId ? { pluginId: id, status: "running", processToken: token } : undefined,
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "runChannelBrokerOperation") {
          identityProbes += 1;
          return { instanceId, environment: "staging" };
        }
        throw new Error(`unexpected ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const firstCompany = await seedCompanies(1);
    await seedSlackPendingWork(firstCompany, futureAt, instanceId);

    const unregister = registerSlackCloudEnrollmentOwner(db, async () => {});
    try {
      // 1-company baseline
      invalidatePluginBrokerIdentityCache(workerManager);
      identityProbes = 0;
      const enrollOne = await measure(() =>
        reconcilePendingSlackCloudEnrollments(db, nowDate, { workerManager, env }),
      );
      expect(enrollOne.result).toBe(Date.parse(futureAt));
      expect(identityProbes).toBe(1);

      invalidatePluginBrokerIdentityCache(workerManager);
      identityProbes = 0;
      const slackFormsOne = createSlackFormConnectorAccess(db, { workerManager, env });
      const formsOne = await measure(() =>
        reconcilePendingSlackFormWork(
          db,
          {
            identity: (companyId) => slackFormsOne.identity(companyId),
            identitiesForCompanies: (companyIds) => slackFormsOne.identitiesForCompanies(companyIds),
            protocol: vi.fn(),
            resolveBotToken: async () => "xoxb-unused",
            report: vi.fn(),
          },
          nowDate,
        ),
      );
      expect(formsOne.result).toBe(Date.parse(futureAt));
      expect(identityProbes).toBe(1);

      // Add 5 more companies (6 total) with pending Slack enrollments and form work
      const moreCompanies = await seedCompanies(5);
      await seedSlackPendingWork(moreCompanies, futureAt, instanceId);

      invalidatePluginBrokerIdentityCache(workerManager);
      identityProbes = 0;
      const enrollSix = await measure(() =>
        reconcilePendingSlackCloudEnrollments(db, nowDate, { workerManager, env }),
      );
      expect(enrollSix.result).toBe(Date.parse(futureAt));
      // Constant 4 statements (1 bounded chat_endpoints scan + 1 plugins + 2 parallel settings/config) and 3 waits
      expect(enrollOne.statementCount).toBe(4);
      expect(enrollOne.waits).toBe(3);
      expect(enrollSix.statementCount).toBe(enrollOne.statementCount);
      expect(enrollSix.waits).toBe(enrollOne.waits);
      expect(identityProbes).toBe(1);
      const endpointSelects = enrollSix.statements.filter((s) => s.sql.includes('"chat_endpoints"'));
      expect(endpointSelects).toHaveLength(1);
      expect(endpointSelects[0]!.sql.toLowerCase()).toContain("limit");

      invalidatePluginBrokerIdentityCache(workerManager);
      identityProbes = 0;
      const slackFormsSix = createSlackFormConnectorAccess(db, { workerManager, env });
      const formsSix = await measure(() =>
        reconcilePendingSlackFormWork(
          db,
          {
            identity: (companyId) => slackFormsSix.identity(companyId),
            identitiesForCompanies: (companyIds) => slackFormsSix.identitiesForCompanies(companyIds),
            protocol: vi.fn(),
            resolveBotToken: async () => "xoxb-unused",
            report: vi.fn(),
          },
          nowDate,
        ),
      );
      expect(formsSix.result).toBe(Date.parse(futureAt));
      // Constant 4 statements (1 bounded narrow chat_actions scan + 1 plugins + 2 parallel settings/config) and 3 waits
      expect(formsOne.statementCount).toBe(4);
      expect(formsOne.waits).toBe(3);
      expect(formsSix.statementCount).toBe(formsOne.statementCount);
      expect(formsSix.waits).toBe(formsOne.waits);
      expect(identityProbes).toBe(1);
      const actionSelects = formsSix.statements.filter((s) => s.sql.includes('"chat_actions"'));
      expect(actionSelects).toHaveLength(1);
      expect(actionSelects[0]!.sql.toLowerCase()).toContain("limit");
    } finally {
      unregister();
    }
  });
});

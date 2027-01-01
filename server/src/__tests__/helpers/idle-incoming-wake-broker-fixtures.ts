import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import {
  chatEndpoints,
  chatSdkState,
  plugins,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import type { InternalSetupState } from "../../services/chat-channels/runtime-types.js";
import { credentialFingerprint } from "../../services/chat-channels/credential-fingerprint.js";
import { photonHash } from "../../services/chat-channels/imessage-photon/external-contract.js";
import { PHOTON_EXTERNAL_STATE } from "../../services/chat-channels/imessage-photon/external-store.js";
import { createPhotonExternalRuntimeOwner } from "../../services/chat-channels/imessage-photon/external-runtime.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../../services/bundled-plugins.js";
import { distributionBundleDigest } from "../../services/distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "../../services/managed-config.js";
import type { PluginWorkerManager } from "../../services/plugin-worker-manager.js";
import {
  registerDbPluginWorkerManager,
  unregisterDbPluginWorkerManager,
} from "../../services/plugin-worker-registry.js";

/**
 * Seeds an active Photon external endpoint plus two managed webhook broker
 * plugins where a Slack-only broker (`a.slack-only-broker`) sorts ahead of a
 * Photon broker (`z.photon-broker`). Callers must invoke `cleanup()` in a
 * `finally` block.
 */
export async function setupSlackAndPhotonBrokerFixture(
  db: Db,
  input: { companyId: string; agentId: string; userId: string; isHeld?: () => boolean },
) {
  const catalogRoot = await mkdtemp(path.join(tmpdir(), "idle-sleep-multi-broker-"));
  const slackCatalogKey = "a-slack-only-broker";
  const slackPluginKey = "a.slack-only-broker";
  const slackPluginId = randomUUID();
  const photonCatalogKey = "z-photon-broker";
  const photonPluginKey = "z.photon-broker";
  const photonPluginId = randomUUID();
  const slackToken = Symbol("slack-broker");
  const photonToken = Symbol("photon-broker");
  const photonOwner = createPhotonExternalRuntimeOwner(db, {
    broker: () => undefined,
    withReceiverLease: async (_record, work) => work({ token: "fixture-lease" }),
    endpointRecord: async () => null,
    runtimeFor: async () => { throw new Error("unexpected runtimeFor"); },
    context: () => undefined,
    ownership: () => undefined,
    release: async () => {},
    currentRuntime: () => null,
    runtimeQuiescent: () => true,
    removeRuntime: async () => false,
    retainConstructionCleanup: () => {},
    config: async () => { throw new Error("unexpected config"); },
    admit: async () => {},
    notify: () => {},
  });

  const previousCatalogRoot = process.env[BUNDLED_CATALOG_ROOT_ENV_VAR];
  const previousManagedConfig = process.env[MANAGED_CONFIG_ENV_KEY];
  const restoreEnv = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  const cleanup = async () => {
    restoreEnv(BUNDLED_CATALOG_ROOT_ENV_VAR, previousCatalogRoot);
    restoreEnv(MANAGED_CONFIG_ENV_KEY, previousManagedConfig);
    await photonOwner.close();
    unregisterDbPluginWorkerManager(db);
    await db.delete(plugins).where(eq(plugins.id, slackPluginId));
    await db.delete(plugins).where(eq(plugins.id, photonPluginId));
    await rm(catalogRoot, { recursive: true, force: true });
  };

  try {
    const photonAppId = randomUUID();
    const photonConnId = randomUUID();
    const photonEndpointId = randomUUID();
    const handoffId = randomUUID();
    const localResourceId = randomUUID();
    const credFp = credentialFingerprint([]);
    const bindingId = `photon-receiver:${photonHash([
      "photon-instance",
      input.companyId,
      photonEndpointId,
      photonConnId,
      1,
      credFp,
    ])}`;
    const binding = {
      version: 1 as const,
      instanceId: "photon-instance",
      environment: "test" as const,
      companyId: input.companyId,
      endpointId: photonEndpointId,
      connectionId: photonConnId,
      runtimeGeneration: 1,
      projectId: "proj-photon",
      lineId: "line-1",
      phoneNumber: "+15555550101",
      allocation: "dedicated" as const,
      credentialFingerprint: credFp,
      bindingId,
      intakeAfter: "2099-01-01T00:00:00.000Z",
      maxFrameBytes: 11_534_336,
    };

    await db.insert(toolApplications).values({
      id: photonAppId,
      companyId: input.companyId,
      name: "iMessage Photon",
      type: "chat",
    });
    await db.insert(toolConnections).values({
      id: photonConnId,
      companyId: input.companyId,
      applicationId: photonAppId,
      name: "iMessage Photon",
      uid: randomUUID(),
      transport: "chat_sdk",
      connectionPurpose: "channel",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      credentialSecretRefs: [],
      config: { provider: "imessage-photon" },
    });
    await db.insert(chatEndpoints).values({
      id: photonEndpointId,
      companyId: input.companyId,
      connectionId: photonConnId,
      assignedAgentId: input.agentId,
      publicId: randomUUID(),
      provider: "imessage-photon",
      status: "active",
      activatedAt: new Date(),
      setup: {
        step: "complete",
        runtimeGeneration: 1,
        photonExternalSubject: input.userId,
      } as InternalSetupState,
    });
    const externalStateKey = `photon:${createHash("sha256").update(PHOTON_EXTERNAL_STATE).digest("hex")}`;
    await db.insert(chatSdkState).values({
      companyId: input.companyId,
      endpointId: photonEndpointId,
      stateKey: externalStateKey,
      value: {
        version: 1,
        identity: {
          companyId: input.companyId,
          endpointId: photonEndpointId,
          connectionId: photonConnId,
          runtimeGeneration: 1,
          credentialReferences: credFp,
          subject: input.userId,
        },
        handoffId,
        localResourceId,
        localResource: {
          id: localResourceId,
          controller: null,
          leaseDigest: "b".repeat(64),
          closed: true,
        },
        localClosureConfirmed: true,
        phase: "external",
        binding,
        acceptedRetirement: null,
        initialSequence: 0,
        joinedSequence: 1,
        acceptedSequence: 1,
        pending: null,
        failure: null,
      },
    });

    const writeBundle = async (key: string, pluginKey: string) => {
      const dir = path.join(catalogRoot, "distribution", key);
      await mkdir(path.join(dir, "dist"), { recursive: true });
      await writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
      );
      await writeFile(path.join(dir, "dist/manifest.js"), "export default {};");
      await writeFile(path.join(dir, "dist/worker.js"), "export {};");
      return { key, pluginKey, version: "1.0.0", directory: key, digest: distributionBundleDigest(dir) };
    };
    const catalogPlugins = [
      await writeBundle(slackCatalogKey, slackPluginKey),
      await writeBundle(photonCatalogKey, photonPluginKey),
    ];
    await writeFile(
      path.join(catalogRoot, "distribution/catalog.json"),
      JSON.stringify({ schemaVersion: 1, plugins: catalogPlugins }),
    );
    await db.insert(plugins).values([
      {
        id: slackPluginId,
        pluginKey: slackPluginKey,
        packageName: "@paperclipai/test-slack-only-broker",
        version: "1.0.0",
        apiVersion: 1,
        categories: ["connector"],
        manifestJson: {
          id: slackPluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Slack-only broker",
          description: "Slack-only webhook broker",
          author: "Tests",
          categories: ["connector"],
          capabilities: ["webhooks.broker.provide"],
          webhookBroker: { channels: ["slack-events", "slack-forms"] },
          entrypoints: { worker: "./dist/worker.js" },
        },
        status: "ready",
      },
      {
        id: photonPluginId,
        pluginKey: photonPluginKey,
        packageName: "@paperclipai/test-photon-broker",
        version: "1.0.0",
        apiVersion: 1,
        categories: ["connector"],
        manifestJson: {
          id: photonPluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Photon broker",
          description: "Photon webhook broker",
          author: "Tests",
          categories: ["connector"],
          capabilities: ["webhooks.broker.provide"],
          webhookBroker: { channels: ["photon-receiver"] },
          entrypoints: { worker: "./dist/worker.js" },
        },
        status: "ready",
      },
    ]);

    let identityRpcCount = 0;
    let rpcCallsWhileHeld = 0;
    const workerManager = {
      isRunning: (id: string) => id === slackPluginId || id === photonPluginId,
      getWorker: (id: string) => {
        if (id === slackPluginId) {
          return { pluginId: slackPluginId, processToken: slackToken, supportedMethods: ["runChannelBrokerOperation"] };
        }
        if (id === photonPluginId) {
          return { pluginId: photonPluginId, processToken: photonToken, supportedMethods: ["runChannelBrokerOperation"] };
        }
        return undefined;
      },
      call: vi.fn(async (id: string, method: string, params: unknown) => {
        if (input.isHeld?.()) {
          rpcCallsWhileHeld += 1;
          throw new Error("Worker is held for idle sleep");
        }
        if (method === "runChannelBrokerOperation" && (params as { operation?: { kind?: string } })?.operation?.kind === "identity") {
          identityRpcCount += 1;
          if (id === slackPluginId) return { instanceId: "slack-only-instance", environment: "test" };
          if (id === photonPluginId) return { instanceId: "photon-instance", environment: "test" };
        }
        return null;
      }),
    } as unknown as PluginWorkerManager;
    registerDbPluginWorkerManager(db, workerManager);
    process.env[BUNDLED_CATALOG_ROOT_ENV_VAR] = catalogRoot;
    process.env[MANAGED_CONFIG_ENV_KEY] = JSON.stringify({
      v: 1,
      mode: "cloud",
      catalogVersion: "1",
      features: {},
      plugins: { autoInstall: [slackCatalogKey, photonCatalogKey] },
    });

    return {
      pluginIds: [slackPluginId, photonPluginId],
      workerManager,
      getIdentityRpcCount: () => identityRpcCount,
      getRpcCallsWhileHeld: () => rpcCallsWhileHeld,
      binding,
      handoffId,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

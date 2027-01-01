import { HttpError } from "../../../errors.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chatEndpoints, chatPublications, chatSlackRegistrations, pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../../bundled-plugins.js";
import { distributionBundleDigest } from "../../distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "../../managed-config.js";
import { PaperclipCloudConnectorError } from "../../oauth-broker-types.js";
import * as webhookBrokerPlugin from "../../webhook-broker-plugin.js";
import type { WebhookBrokerConnector } from "../../webhook-broker-plugin.js";
import type { PluginWorkerManager } from "../../plugin-worker-manager.js";
import {
  createSlackCloudEnrollment,
  reconcilePendingSlackCloudEnrollments,
  registerSlackCloudEnrollmentOwner,
  stageSlackCloudEnrollmentIntent,
} from "./cloud-enrollment.js";
import type { InternalSetupState } from "../runtime-types.js";
import type { CredentialMutationLeaseGuard } from "../../chat-credential-mutation-lease.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
function mockPluginInstanceId(initial: string | null) {
  let current = initial;
  vi.spyOn(webhookBrokerPlugin, "hasRegisteredWebhookBrokerManager").mockReturnValue(true);
  vi.spyOn(webhookBrokerPlugin, "resolveAuthorizedWebhookBrokerPlugin").mockImplementation(async () =>
    current ? ({ pluginId: "test-slack-plugin", pluginKey: "test.slack-plugin", managed: true } as never) : null,
  );
  vi.spyOn(webhookBrokerPlugin, "probeWebhookBrokerPluginIdentityStatus").mockImplementation(async () => ({
    identity: current ? { instanceId: current, environment: "test" as const } : null,
    transientFailure: false,
  }));
  vi.spyOn(webhookBrokerPlugin, "resolveCompanyWebhookBrokerConnector").mockImplementation(async () => {
    if (!current) return null;
    const identity = { instanceId: current, environment: "test" as const };
    return {
      instanceIdentity: () => identity,
      ensureIdentity: async () => identity,
      ensureIdentityStatus: async () => ({ identity, transientFailure: false }),
    } as unknown as WebhookBrokerConnector;
  });
  return { setInstanceId: (next: string | null) => { current = next; } };
}
function jsonValues(value: unknown): unknown[] {
  if (typeof value === "string") { try { return [JSON.parse(value)]; } catch { return []; } }
  if (!value || typeof value !== "object") return [];
  const chunks = Reflect.get(value, "queryChunks");
  return Array.isArray(chunks) ? chunks.flatMap(jsonValues) : [];
}
function fixture() {
  const { setInstanceId } = mockPluginInstanceId("instance");
  const endpoint = { id: "00000000-0000-4000-8000-000000000001", companyId: "company", connectionId: "connection", publicId: "a".repeat(43),
    provider: "slack", status: "active", providerAccountId: "TTEST", setup: { runtimeGeneration: 1 } as InternalSetupState };
  const connection = { status: "active", enabled: true };
  let rejectWrite = false;
  const update = vi.fn((_table: object) => ({ set: (values: { setup: unknown }) => ({ where: () => {
    const write = () => {
      if (rejectWrite) return [];
      const priorIntent = endpoint.setup.slackCloudIntent;
      for (const value of jsonValues(values.setup)) {
        if (value && typeof value === "object" && "active" in value && "id" in value) {
          endpoint.setup.slackCloudIntent = value as NonNullable<InternalSetupState["slackCloudIntent"]>;

        }
        else if (value && typeof value === "object" && "bindingId" in value) { delete endpoint.setup.slackCloudIntent; delete endpoint.setup.slackCloudRetiredGeneration; endpoint.setup.slackCloudEvents = value as NonNullable<InternalSetupState["slackCloudEvents"]>; endpoint.setup.slackCloudInstanceId = priorIntent!.instanceId; endpoint.setup.slackCloudSubject = priorIntent!.subject; }
        else if (typeof value === "number") { delete endpoint.setup.slackCloudIntent; endpoint.setup.slackCloudRetiredGeneration = value; endpoint.setup.slackCloudInstanceId = priorIntent!.instanceId; endpoint.setup.slackCloudSubject = priorIntent!.subject; }
      }
      return [{ id: endpoint.id }];
    };
    return { then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(write()).then(resolve), returning: async () => write() };
  } }) }));
  const db = { update, select: (fields?: Record<string, unknown>) => {
    let table: object, joined = false;
    const rows = () => table === chatSlackRegistrations ? [{ appId: "ATEST" }] : joined
      ? [{ endpoint: structuredClone(endpoint), connection: structuredClone(connection) }]
      : fields?.setup ? [{ setup: structuredClone(endpoint.setup) }] : table === chatEndpoints ? [structuredClone(endpoint)] : [];
    const query = { from: (value: object) => { table = value; return query; }, innerJoin: () => { joined = true; return query; },
      where: () => query, limit: async () => rows(), then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve) };
    return query;
  }, transaction: async (work: (tx: unknown) => Promise<unknown>) => {
    const previous = structuredClone(endpoint.setup);
    try { return await work(db); } catch (error) { endpoint.setup = previous; throw error; }
  } } as unknown as Db;
  const resolveCredentials = vi.fn(async () => ({ signingSecret: "synthetic" }));
  const connector = { slackEventsAvailable: vi.fn(async () => true), slackEventEnrollment: vi.fn(async (input: { enrollment: Record<string, unknown> }): Promise<unknown> => {
    const { active: _active, signingSecret: _secret, ...identity } = input.enrollment;
    return { version: 1, instanceId: "instance", ...identity, ...(input.enrollment.active ? { bindingId: `slack-event:${"b".repeat(64)}` } : {}) };
  }) };
  const lease = { assertOwned: vi.fn(async () => {}) } as unknown as CredentialMutationLeaseGuard;
  const run = createSlackCloudEnrollment(db, { resolveCredentials, runtimeGeneration: setup => Number(setup.runtimeGeneration), connector });
  const stage = () => db.transaction(tx => stageSlackCloudEnrollmentIntent(tx as unknown as Db, endpoint.id, "original-authorized-user"));
  return { db, endpoint, connection, update, connector, resolveCredentials, lease, stage, run, setInstanceId,
    rejectWrites: () => { rejectWrite = true; } };
}

it("stages nonsecret responsibility before network and clears only an exactly confirmed current intent", async () => {
  const f = fixture(); await f.stage();
  expect(f.connector.slackEventEnrollment).not.toHaveBeenCalled();
  expect(JSON.stringify(f.endpoint.setup.slackCloudIntent)).not.toContain("synthetic");
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.endpoint.setup.slackCloudIntent).toBeUndefined();
  expect(f.endpoint.setup.slackCloudEvents?.runtimeGeneration).toBe(1);
  expect(f.connector.slackEventEnrollment).toHaveBeenCalledWith(expect.objectContaining({ subject: "original-authorized-user" }));
});

it.each(["paused", "archived"])("retains credential-free %s removal responsibility after local cleanup", async status => {
  const f = fixture(); f.endpoint.status = status; f.connection.enabled = false; f.endpoint.setup.runtimeGeneration = 2;
  await f.stage(); expect(f.endpoint.setup.slackCloudIntent?.active).toBe(false);
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.resolveCredentials).not.toHaveBeenCalled();
  expect(f.endpoint.setup.slackCloudRetiredGeneration).toBe(2);
  expect(f.endpoint.setup.slackCloudIntent).toBeUndefined();
});

it("outage preserves a bounded pending retry; current broker denial preserves visible attention debt", async () => {
  const f = fixture(); await f.stage();
  f.connector.slackEventsAvailable.mockRejectedValueOnce(new PaperclipCloudConnectorError("offline", "CONNECTOR_UNAVAILABLE"));
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.endpoint.setup.slackCloudIntent).toMatchObject({ attempts: 1, failureCode: "broker_unavailable" });
  expect(Date.parse(f.endpoint.setup.slackCloudIntent!.nextAttemptAt!)).toBeGreaterThan(Date.now());
  f.connector.slackEventEnrollment.mockRejectedValueOnce(new PaperclipCloudConnectorError("denied", "CONNECTOR_REQUEST_FAILED", 403));
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.endpoint.setup.slackCloudIntent).toMatchObject({ failureCode: "authority_required", nextAttemptAt: null });
});

it("receipt identity mismatch and failed transaction guard cannot publish a live descriptor", async () => {
  const f = fixture(); await f.stage();
  f.connector.slackEventEnrollment.mockResolvedValueOnce({ version: 1, runtimeGeneration: 999 });
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.endpoint.setup.slackCloudEvents).toBeUndefined(); expect(f.endpoint.setup.slackCloudIntent).toBeDefined();
  f.rejectWrites(); await expect(f.run(f.endpoint.id, undefined, f.lease)).rejects.toThrow("changed");
  expect(f.endpoint.setup.slackCloudEvents).toBeUndefined(); expect(f.endpoint.setup.slackCloudIntent).toBeDefined();
});

it("an absent Cloud configuration creates no new intent or background retry", async () => {
  const f = fixture(); f.setInstanceId(null);
  await f.stage(); expect(f.update).not.toHaveBeenCalled(); expect(f.endpoint.setup.slackCloudIntent).toBeUndefined();
});

it.each(["SLACK_ENROLLMENT_GENERATION_CHANGED", "SLACK_ENROLLMENT_DISABLED"])("closed broker reason %s distinguishes permanent authority from rollout retry", async reason => {
  const f = fixture(); await f.stage();
  f.connector.slackEventEnrollment.mockRejectedValueOnce(new PaperclipCloudConnectorError("rejected", "REAUTHORIZATION_REQUIRED", 409, undefined, reason));
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.endpoint.setup.slackCloudEvents).toBeUndefined();
  expect(f.endpoint.setup.slackCloudIntent!.nextAttemptAt === null).toBe(reason === "SLACK_ENROLLMENT_GENERATION_CHANGED");
  expect(f.endpoint.setup.slackCloudIntent!.failureCode).toBe(reason === "SLACK_ENROLLMENT_DISABLED" ? "enrollment_disabled" : "authority_required");
});

it("losing Cloud identity retains configured retirement responsibility as attention without an empty retry", async () => {
  const f = fixture(); await f.stage(); await f.run(f.endpoint.id, undefined, f.lease);
  f.endpoint.status = "archived"; f.connection.enabled = false; f.endpoint.setup.runtimeGeneration = 2;
  f.setInstanceId(null);
  await f.stage();
  expect(f.endpoint.setup.slackCloudIntent).toMatchObject({ active: false, instanceId: "instance", runtimeGeneration: 2,
    failureCode: "connector_configuration_unavailable", nextAttemptAt: null });
  expect(f.connector.slackEventEnrollment).toHaveBeenCalledOnce();
});

it.each([404, 422])("unavailable signing credential %s becomes retained attention instead of broker retry", async status => {
  const f = fixture(); await f.stage();
  f.resolveCredentials.mockRejectedValueOnce(new HttpError(status, "synthetic credential failure"));
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.endpoint.setup.slackCloudIntent).toMatchObject({ failureCode: "signing_credential_unavailable", nextAttemptAt: null });
  expect(f.connector.slackEventEnrollment).not.toHaveBeenCalled();
  expect(f.endpoint.setup.slackCloudEvents).toBeUndefined();
});

it("temporary signing-credential store failure keeps the bounded retry", async () => {
  const f = fixture(); await f.stage();
  f.resolveCredentials.mockRejectedValueOnce(new Error("temporary database failure"));
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.endpoint.setup.slackCloudIntent?.failureCode).toBe("broker_unavailable");
  expect(Date.parse(f.endpoint.setup.slackCloudIntent!.nextAttemptAt!)).toBeGreaterThan(Date.now());
  expect(f.connector.slackEventEnrollment).not.toHaveBeenCalled();
});

it("only positive old retirement and an explicit new generation can stage a replacement instance", async () => {
  const f = fixture(); await f.stage(); await f.run(f.endpoint.id, undefined, f.lease);
  const oldDescriptor = structuredClone(f.endpoint.setup.slackCloudEvents);
  f.setInstanceId("replacement");
  f.endpoint.setup.runtimeGeneration = 2;
  await f.stage();
  expect(f.endpoint.setup.slackCloudIntent).toMatchObject({ instanceId: "instance", subject: "original-authorized-user",
    failureCode: "instance_replacement_requires_retirement", nextAttemptAt: null });
  expect(f.endpoint.setup.slackCloudEvents).toEqual(oldDescriptor);
  f.setInstanceId("instance");
  f.endpoint.status = "paused"; f.connection.enabled = false; f.endpoint.setup.runtimeGeneration = 3;
  await f.stage(); await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.endpoint.setup.slackCloudRetiredGeneration).toBe(3);
  f.setInstanceId("replacement");
  f.endpoint.status = "active"; f.connection.enabled = true; f.endpoint.setup.runtimeGeneration = 4;
  await f.stage();
  expect(f.endpoint.setup.slackCloudIntent).toMatchObject({ instanceId: "replacement", runtimeGeneration: 4 });
  expect(f.endpoint.setup.slackCloudInstanceId).toBe("instance");
  expect(f.endpoint.setup.slackCloudSubject).toBe("original-authorized-user");
  expect(f.endpoint.setup.slackCloudEvents).toEqual(oldDescriptor);
  f.connector.slackEventEnrollment.mockImplementationOnce(async input => {
    const { active: _active, signingSecret: _secret, ...identity } = input.enrollment;
    return { version: 1, instanceId: "replacement", ...identity, bindingId: `slack-event:${"c".repeat(64)}` };
  });
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.endpoint.setup.slackCloudInstanceId).toBe("replacement");
  expect(f.endpoint.setup.slackCloudIntent).toBeUndefined();
  expect(f.endpoint.setup.slackCloudRetiredGeneration).toBeUndefined();
  expect(f.endpoint.setup.slackCloudEvents?.runtimeGeneration).toBe(4);
});

it("a new config without an explicit actor cannot adopt even a retired old instance", async () => {
  const f = fixture(); await f.stage(); await f.run(f.endpoint.id, undefined, f.lease);
  f.endpoint.status = "paused"; f.connection.enabled = false; f.endpoint.setup.runtimeGeneration = 2;
  await f.stage(); await f.run(f.endpoint.id, undefined, f.lease);
  f.setInstanceId("replacement");
  f.endpoint.status = "active"; f.connection.enabled = true; f.endpoint.setup.runtimeGeneration = 3;
  await stageSlackCloudEnrollmentIntent(f.db, f.endpoint.id, undefined);
  expect(f.endpoint.setup.slackCloudIntent).toMatchObject({ instanceId: "instance", subject: "original-authorized-user",
    nextAttemptAt: null, failureCode: "instance_replacement_requires_retirement" });
});

it("removal after an unconfirmed replacement targets its pending instance without new credentials", async () => {
  const f = fixture(); await f.stage(); await f.run(f.endpoint.id, undefined, f.lease);
  f.endpoint.status = "paused"; f.connection.enabled = false; f.endpoint.setup.runtimeGeneration = 2;
  await f.stage(); await f.run(f.endpoint.id, undefined, f.lease);
  f.setInstanceId("replacement");
  f.endpoint.status = "active"; f.connection.enabled = true; f.endpoint.setup.runtimeGeneration = 3;
  await f.stage();
  expect(f.endpoint.setup.slackCloudInstanceId).toBe("instance");
  f.endpoint.status = "archived"; f.connection.enabled = false; f.endpoint.setup.runtimeGeneration = 4;
  await f.stage();
  expect(f.endpoint.setup.slackCloudIntent).toMatchObject({ active: false, instanceId: "replacement", runtimeGeneration: 4 });
  f.resolveCredentials.mockClear();
  f.connector.slackEventEnrollment.mockImplementationOnce(async input => {
    const { active: _active, ...identity } = input.enrollment;
    return { version: 1, instanceId: "replacement", ...identity };
  });
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.resolveCredentials).not.toHaveBeenCalled();
  expect(f.endpoint.setup.slackCloudIntent).toBeUndefined();
  expect(f.endpoint.setup.slackCloudInstanceId).toBe("replacement");
  expect(f.endpoint.setup.slackCloudRetiredGeneration).toBe(4);
});

it("wakes waiting form publications on attention and retirement transitions without waking on transient retry", async () => {
  const f = fixture();
  await f.stage();
  f.update.mockClear();

  f.connector.slackEventsAvailable.mockRejectedValueOnce(new PaperclipCloudConnectorError("offline", "CONNECTOR_UNAVAILABLE"));
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.update.mock.calls.some(([table]) => table === chatPublications)).toBe(false);

  f.update.mockClear();
  f.connector.slackEventEnrollment.mockRejectedValueOnce(new PaperclipCloudConnectorError("denied", "CONNECTOR_REQUEST_FAILED", 403));
  await f.run(f.endpoint.id, undefined, f.lease);
  expect(f.update.mock.calls.some(([table]) => table === chatPublications)).toBe(true);
});

it("preserves a bounded retry deadline for a pending plugin-only slackCloudIntent when the broker identity probe transiently fails, then completes on recovery", async () => {
  for (const key of ["BASE_URL", "INSTANCE_ID", "SIGN_PRIVATE_KEY", "SEAL_PRIVATE_KEY", "ENVIRONMENT"]) {
    vi.stubEnv(`PAPERCLIP_CLOUD_CONNECTOR_${key}`, "");
  }
  const root = await mkdtemp(path.join(tmpdir(), "slack-enrollment-retry-"));
  const catalogKey = "cloud-slack-broker";
  const pluginKey = "paperclip.cloud-slack-broker";
  try {
    const dir = path.join(root, "distribution", catalogKey);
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
        plugins: [{ key: catalogKey, pluginKey, version: "1.0.0", directory: catalogKey, digest: distributionBundleDigest(dir) }],
      }),
    );

    const companyId = "11111111-1111-4111-8111-111111111111";
    const endpointId = "22222222-2222-4222-8222-222222222222";
    const connectionId = "33333333-3333-4333-8333-333333333333";
    let t = Date.parse("2099-08-15T00:00:00.000Z");

    const pluginRow = {
      id: "plug-slack-managed",
      pluginKey,
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: pluginKey,
        description: "Slack broker",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["webhooks.broker.provide"],
        webhookBroker: { channels: ["slack-events"] },
        entrypoints: { worker: "dist/worker.js" },
      } satisfies PaperclipPluginManifestV1,
    };

    const endpoint = {
      id: endpointId,
      companyId,
      connectionId,
      publicId: "p".repeat(43),
      provider: "slack",
      status: "active",
      setup: {
        runtimeGeneration: 1,
        slackCloudIntent: {
          version: 1,
          id: "intent-retry-1",
          subject: "user-1",
          instanceId: "inst-slack-plugin",
          companyId,
          endpointId,
          publicId: "p".repeat(43),
          connectionId,
          runtimeGeneration: 1,
          active: true,
          appId: "ATEST",
          teamId: "TTEST",
          attempts: 0,
          nextAttemptAt: new Date(t).toISOString(),
        },
      } as InternalSetupState,
    };

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) return { where: () => ({ orderBy: async () => [pluginRow] }) };
          if (table === pluginCompanySettings || table === pluginConfig) return { where: async () => [] };
          if (table === chatEndpoints) {
            const list = () => (endpoint.setup.slackCloudIntent ? [structuredClone(endpoint)] : []);
            return {
              where: () => Object.assign(Promise.resolve(list()), {
                limit: async () => [structuredClone(endpoint)],
                orderBy: () => Object.assign(Promise.resolve(list()), { limit: async (n: number) => list().slice(0, n) }),
              }),
            };
          }
          return { where: async () => [] };
        },
      }),
    } as unknown as Db;

    let probeCalls = 0;
    const token = Symbol("slack-worker");
    const workerManager = {
      isRunning: (id: string) => id === pluginRow.id,
      getWorker: (id: string) => id === pluginRow.id ? { pluginId: id, status: "running", processToken: token } : undefined,
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "runChannelBrokerOperation") {
          probeCalls += 1;
          if (probeCalls === 1) {
            throw new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
              message: "transient identity probe timeout",
            });
          }
          return { instanceId: "inst-slack-plugin", environment: "production" };
        }
        throw new Error(`unexpected ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const env: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [catalogKey] },
      }),
    };

    const enrolledEndpoints: string[] = [];
    const unregisterOwner = registerSlackCloudEnrollmentOwner(db, async (id) => {
      enrolledEndpoints.push(id);
      delete endpoint.setup.slackCloudIntent;
    });
    try {
      // Pass 1: transient identity probe timeout MUST preserve a bounded retry deadline instead of returning null
      const retryDeadline = await reconcilePendingSlackCloudEnrollments(db, new Date(t), { workerManager, env });
      expect(probeCalls).toBe(1);
      expect(enrolledEndpoints).toEqual([]);
      expect(retryDeadline).not.toBeNull();
      expect(retryDeadline!).toBeGreaterThan(t);
      expect(retryDeadline!).toBeLessThanOrEqual(t + 60_000);

      // Pass 2 at the retry deadline: probe recovers, owner runs and completes enrollment, then settles to null
      t = retryDeadline!;
      const settledDeadline = await reconcilePendingSlackCloudEnrollments(db, new Date(t), { workerManager, env });
      expect(probeCalls).toBe(2);
      expect(enrolledEndpoints).toEqual([endpointId]);
      expect(settledDeadline).toBeNull();

      // Pass 3 with no pending intent: idle (no extra probe, returns null)
      const idleDeadline = await reconcilePendingSlackCloudEnrollments(db, new Date(t + 60_000), { workerManager, env });
      expect(probeCalls).toBe(2);
      expect(idleDeadline).toBeNull();
    } finally {
      unregisterOwner();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

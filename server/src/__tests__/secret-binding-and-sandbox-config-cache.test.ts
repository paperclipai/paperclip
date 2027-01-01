import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  companies,
  companySecretBindings,
  companySecretProviderConfigs,
  createDb,
  environmentLeases,
  environments,
  plugins,
  secretAccessEvents,
} from "@paperclipai/db";
import type { Environment, EnvironmentLease } from "@paperclipai/shared";
import { cacheInvalidationBus } from "../services/cache-invalidation-bus.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { secretService } from "../services/secrets.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("secret binding cache and plugin sandbox runtime config cache", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-secret-sandbox-cache-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  async function seedCompanyAndDaytonaPlugin() {
    const companyId = randomUUID();
    const pluginId = randomUUID();
    const environmentId = randomUUID();
    const leaseId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: `Cache Test ${companyId.slice(0, 8)}`,
      issuePrefix: `C${companyId.replaceAll("-", "").slice(0, 7).toUpperCase()}`,
    });

    const pluginKey = `daytona-test-${pluginId.slice(0, 8)}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: `@paperclipai/${pluginKey}`,
      version: "0.1.0",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Daytona Test",
        description: "Test Daytona plugin",
        author: "test",
        categories: ["connector"],
        capabilities: ["environment.drivers.register"],
        entrypoints: { worker: "./dist/worker.js" },
        environmentDrivers: [
          {
            driverKey: "daytona",
            kind: "sandbox_provider",
            label: "Daytona",
            configSchema: {
              type: "object",
              properties: {
                apiKey: { type: "string", format: "secret-ref" },
                apiUrl: { type: "string" },
              },
            },
          },
        ],
      } as any,
      status: "ready",
      installOrder: 1,
    });

    const secrets = secretService(db);
    const secret = await secrets.create(companyId, {
      name: `daytona-api-key-${randomUUID().slice(0, 8)}`,
      provider: "local_encrypted",
      value: "daytona-key-v1",
    });

    await db.insert(environments).values({
      id: environmentId,
      name: `Daytona Env ${environmentId.slice(0, 8)}`,
      driver: "sandbox",
      status: "active",
      config: {
        provider: "daytona",
        apiKey: secret.id,
        apiUrl: "https://app.daytona.io/api",
        reuseLease: false,
      },
    });

    await db.insert(companySecretBindings).values({
      companyId,
      secretId: secret.id,
      targetType: "environment",
      targetId: environmentId,
      configPath: "apiKey",
    });

    await db.insert(environmentLeases).values({
      id: leaseId,
      companyId,
      environmentId,
      status: "active",
      leasePolicy: "ephemeral",
      provider: "daytona",
      providerLeaseId: `sb-${leaseId.slice(0, 8)}`,
      metadata: {
        provider: "daytona",
        apiKey: secret.id,
        apiUrl: "https://app.daytona.io/api",
        reuseLease: false,
        sandboxProviderPlugin: true,
        pluginId,
      },
    });

    const [envRow] = await db.select().from(environments).where(eq(environments.id, environmentId));
    const [leaseRow] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));

    return {
      companyId,
      pluginId,
      environmentId,
      leaseId,
      secret,
      environment: envRow as unknown as Environment,
      lease: leaseRow as unknown as EnvironmentLease,
    };
  }

  it("caches secret and binding reads and invalidates immediately on rotate, delete, and peer invalidation", async () => {
    const { companyId, environmentId, secret } = await seedCompanyAndDaytonaPlugin();
    const secrets = secretService(db);
    const bindingCtx = {
      consumerType: "environment" as const,
      consumerId: environmentId,
      actorType: "system" as const,
      actorId: null,
      configPath: "apiKey",
    };

    const selectSpy = vi.spyOn(db, "select");

    // First read populates both secret/version and binding caches.
    const first = await secrets.resolveSecretValue(companyId, secret.id, "latest", bindingCtx);
    expect(first).toBe("daytona-key-v1");
    const firstSelects = selectSpy.mock.calls.length;
    expect(firstSelects).toBeGreaterThanOrEqual(2);

    // Second read hits both caches — zero new company_secrets or company_secret_bindings SELECTs.
    selectSpy.mockClear();
    const second = await secrets.resolveSecretValue(companyId, secret.id, "latest", bindingCtx);
    expect(second).toBe("daytona-key-v1");
    expect(selectSpy.mock.calls.length).toBe(0);

    // Peer invalidation forces a fresh DB read on the next resolution.
    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: `peer-${randomUUID()}`,
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "company_secrets",
      companyId,
      reason: "test:peer_rotate",
    });
    selectSpy.mockClear();
    const afterPeer = await secrets.resolveSecretValue(companyId, secret.id, "latest", bindingCtx);
    expect(afterPeer).toBe("daytona-key-v1");
    expect(selectSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Rotating the secret invalidates immediately and serves the new version.
    await secrets.rotate(secret.id, { value: "daytona-key-v2" });
    const rotated = await secrets.resolveSecretValue(companyId, secret.id, "latest", bindingCtx);
    expect(rotated).toBe("daytona-key-v2");

    // Deleting the binding invalidates immediately and fails closed.
    await db
      .delete(companySecretBindings)
      .where(
        and(
          eq(companySecretBindings.companyId, companyId),
          eq(companySecretBindings.secretId, secret.id),
          eq(companySecretBindings.targetId, environmentId),
        ),
      );
    await expect(
      secrets.resolveSecretValue(companyId, secret.id, "latest", bindingCtx),
    ).rejects.toThrow(/not bound/i);
  });

  it("caches resolved plugin sandbox runtime config across repeated execute calls and invalidates on rotation or unbinding", async () => {
    const { companyId, pluginId, environmentId, secret, environment, lease } =
      await seedCompanyAndDaytonaPlugin();
    const secrets = secretService(db);

    const observedApiKeys: string[] = [];
    const pluginWorkerManager = {
      isRunning: vi.fn(() => true),
      getWorker: vi.fn(() => ({
        status: "running",
        supportedMethods: ["environmentExecute", "environmentReleaseLease"],
      })),
      call: vi.fn(async (_pluginId: string, _method: string, params: { config?: { apiKey?: string } }) => {
        observedApiKeys.push(String(params.config?.apiKey ?? ""));
        return { exitCode: 0, timedOut: false, stdout: "ok", stderr: "" };
      }),
    };

    const runtime = environmentRuntimeService(db, {
      pluginWorkerManager: pluginWorkerManager as any,
    });

    await db.delete(secretAccessEvents).where(eq(secretAccessEvents.companyId, companyId));

    // Five consecutive execute calls on the same active lease resolve the secret once.
    for (let i = 0; i < 5; i += 1) {
      await runtime.execute({
        environment,
        lease,
        command: "echo",
        args: [`cmd-${i}`],
      });
    }

    expect(observedApiKeys).toEqual([
      "daytona-key-v1",
      "daytona-key-v1",
      "daytona-key-v1",
      "daytona-key-v1",
      "daytona-key-v1",
    ]);
    const auditAfterFive = await db
      .select()
      .from(secretAccessEvents)
      .where(and(eq(secretAccessEvents.companyId, companyId), eq(secretAccessEvents.secretId, secret.id)));
    expect(auditAfterFive).toHaveLength(1);

    // Rotating the secret invalidates the cached runtime config immediately.
    await secrets.rotate(secret.id, { value: "daytona-key-v2" });
    await runtime.execute({
      environment,
      lease,
      command: "echo",
      args: ["after-rotate"],
    });
    expect(observedApiKeys.at(-1)).toBe("daytona-key-v2");

    // Mutating companySecretProviderConfigs (e.g., disabling a provider vault)
    // invalidates the cached runtime config and publishes a peer invalidation.
    const broadcasted: unknown[] = [];
    const detachPeer = cacheInvalidationBus.attachPeerTransport({
      localBootId: `local-${randomUUID()}`,
      broadcast: (envelope) => {
        broadcasted.push(envelope);
      },
    });
    try {
      const providerConfigId = randomUUID();
      await db.insert(companySecretProviderConfigs).values({
        id: providerConfigId,
        companyId,
        provider: "aws_secrets_manager",
        displayName: `vault-${providerConfigId.slice(0, 8)}`,
        status: "active",
        config: { region: "us-east-1" },
      });
      await db
        .update(companySecretProviderConfigs)
        .set({ status: "disabled" })
        .where(eq(companySecretProviderConfigs.id, providerConfigId));

      await runtime.execute({
        environment,
        lease,
        command: "echo",
        args: ["after-vault-disable"],
      });
      const auditAfterVaultDisable = await db
        .select()
        .from(secretAccessEvents)
        .where(and(eq(secretAccessEvents.companyId, companyId), eq(secretAccessEvents.secretId, secret.id)));
      expect(auditAfterVaultDisable).toHaveLength(3);
      expect(
        broadcasted.some(
          (envelope) =>
            typeof envelope === "object" &&
            envelope !== null &&
            (envelope as { scope?: string }).scope === "company_secrets",
        ),
      ).toBe(true);
    } finally {
      detachPeer();
    }

    // Removing the binding invalidates the cached runtime config and fails closed.
    await db
      .delete(companySecretBindings)
      .where(
        and(
          eq(companySecretBindings.companyId, companyId),
          eq(companySecretBindings.secretId, secret.id),
          eq(companySecretBindings.targetId, environmentId),
        ),
      );
    await expect(
      runtime.execute({
        environment,
        lease,
        command: "echo",
        args: ["after-unbind"],
      }),
    ).rejects.toThrow(/not bound/i);
    expect(pluginWorkerManager.call).toHaveBeenCalledTimes(7);
    expect(pluginId).toBeTruthy();
  });
});

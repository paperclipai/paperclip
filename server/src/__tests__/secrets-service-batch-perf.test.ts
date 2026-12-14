import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  companies,
  companySecretBindings,
  companySecrets,
  createDb,
  secretAccessEvents,
} from "@paperclipai/db";
import type { AgentEnvConfig } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { awsSecretsManagerProvider } from "../secrets/aws-secrets-manager-provider.js";
import { secretService } from "../services/secrets.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type QueryCounts = {
  total: number;
  companySecretsSelects: number;
  companySecretVersionsSelects: number;
  companySecretBindingsSelects: number;
  secretAccessEventsInserts: number;
  queries: string[];
};

function countQueries(queries: string[]): QueryCounts {
  let companySecretsSelects = 0;
  let companySecretVersionsSelects = 0;
  let companySecretBindingsSelects = 0;
  let secretAccessEventsInserts = 0;
  for (const query of queries) {
    const normalized = query.toLowerCase();
    if (normalized.startsWith("select ") && normalized.includes('"company_secrets"')) {
      companySecretsSelects += 1;
    } else if (normalized.startsWith("select ") && normalized.includes('"company_secret_versions"')) {
      companySecretVersionsSelects += 1;
    }
    if (normalized.startsWith("select ") && normalized.includes('"company_secret_bindings"')) {
      companySecretBindingsSelects += 1;
    }
    if (normalized.startsWith("insert into \"secret_access_events\"")) {
      secretAccessEventsInserts += 1;
    }
  }
  return {
    total: queries.length,
    companySecretsSelects,
    companySecretVersionsSelects,
    companySecretBindingsSelects,
    secretAccessEventsInserts,
    queries,
  };
}

describeEmbeddedPostgres("secrets service batching and query reduction", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let masterKeyDir = "";
  const prevMasterKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const prevMasterKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;

  async function measureQueries<T>(fn: () => Promise<T>): Promise<{ result: T; counts: QueryCounts; durationMs: number }> {
    const queries: string[] = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => {
      queries.push(query);
    };
    const start = performance.now();
    try {
      const result = await fn();
      const durationMs = performance.now() - start;
      return { result, counts: countQueries(queries), durationMs };
    } finally {
      db.$client.options.debug = previousDebug;
    }
  }

  async function createFixture(companySecretCount: number, userSecretCount: number) {
    const svc = secretService(db);
    const [company] = await db.insert(companies).values({
      name: `Secrets Perf ${randomUUID().slice(0, 8)}`,
      issuePrefix: `SP${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Perf Agent",
      role: "engineer",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
    }).returning();
    const userId = `user-${randomUUID()}`;

    const envConfig: AgentEnvConfig = {};
    const expectedEnv: Record<string, string> = {};
    const companySecretIds: string[] = [];
    const userDefinitionKeys: string[] = [];

    for (let i = 0; i < companySecretCount; i += 1) {
      const envKey = `COMP_SECRET_${i}`;
      const value = `company-secret-val-${i}-${randomUUID().slice(0, 8)}`;
      const created = await svc.create(company.id, {
        name: `Company Secret ${i}`,
        key: `company_secret_${i}`,
        provider: "local_encrypted",
        value,
      }, { userId });
      companySecretIds.push(created.id);
      envConfig[envKey] = { type: "secret_ref", secretId: created.id, version: "latest" };
      expectedEnv[envKey] = value;
    }

    for (let i = 0; i < userSecretCount; i += 1) {
      const envKey = `USER_SECRET_${i}`;
      const defKey = `USER_DEF_${i}`;
      const value = `user-secret-val-${i}-${randomUUID().slice(0, 8)}`;
      const def = await svc.createUserSecretDefinition(company.id, {
        name: `User Secret ${i}`,
        key: defKey,
        provider: "local_encrypted",
      }, { userId });
      await svc.createCurrentUserSecretValue(company.id, userId, {
        definitionId: def.id,
        value,
      }, { userId });
      userDefinitionKeys.push(defKey);
      envConfig[envKey] = { type: "user_secret_ref", key: defKey, version: "latest", required: true };
      expectedEnv[envKey] = value;
    }

    await svc.syncEnvBindingsForTarget(company.id, {
      targetType: "agent",
      targetId: agent.id,
    }, envConfig);

    return { svc, company, agent, userId, envConfig, expectedEnv, companySecretIds, userDefinitionKeys };
  }

  beforeAll(async () => {
    masterKeyDir = path.join(os.tmpdir(), `paperclip-secrets-perf-${randomUUID()}`);
    mkdirSync(masterKeyDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(masterKeyDir, "master.key");
    delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-secrets-perf-");
    db = createDb(tempDb.connectionString);
    await Promise.all([
      db.select().from(companies).limit(1),
      db.select().from(companies).limit(1),
      db.select().from(companies).limit(1),
    ]);
  }, 60_000);

  afterAll(async () => {
    if (tempDb) await tempDb.cleanup();
    if (masterKeyDir) rmSync(masterKeyDir, { recursive: true, force: true });
    if (prevMasterKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = prevMasterKeyFile;
    if (prevMasterKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY = prevMasterKey;
  });

  it("batches resolveEnvBindings for 10 company secrets and 4 user secrets", async () => {
    const { svc, company, agent, userId, envConfig, expectedEnv } = await createFixture(10, 4);

    const { result, counts, durationMs } = await measureQueries(() =>
      svc.resolveEnvBindings(company.id, envConfig, {
        consumerType: "agent",
        consumerId: agent.id,
        actorType: "agent",
        actorId: agent.id,
        responsibleUserId: userId,
      }),
    );

    process.stdout.write(JSON.stringify({
      benchmark: "resolveEnvBindings_10c_4u",
      total: counts.total,
      companySecretsSelects: counts.companySecretsSelects,
      companySecretVersionsSelects: counts.companySecretVersionsSelects,
      companySecretBindingsSelects: counts.companySecretBindingsSelects,
      secretAccessEventsInserts: counts.secretAccessEventsInserts,
      durationMs: Number(durationMs.toFixed(2)),
    }) + "\n");

    expect(result.env).toEqual(expectedEnv);
    expect(result.manifest).toHaveLength(14);
    expect(result.secretKeys.size).toBe(14);

    const events = await db.select().from(secretAccessEvents).where(eq(secretAccessEvents.companyId, company.id));
    expect(events).toHaveLength(14);
    expect(events.every((e) => e.outcome === "success")).toBe(true);

    expect(counts.companySecretsSelects).toBeLessThanOrEqual(2);
    expect(counts.companySecretBindingsSelects).toBeLessThanOrEqual(1);
    expect(counts.companySecretVersionsSelects).toBeLessThanOrEqual(1);
    expect(counts.secretAccessEventsInserts).toBe(1);
    expect(counts.total).toBeLessThanOrEqual(7);
  });

  it("batches resolveAdapterConfigForRuntime for env company and user secrets", async () => {
    const { svc, company, agent, userId, envConfig, expectedEnv } = await createFixture(8, 3);

    const { result, counts, durationMs } = await measureQueries(() =>
      svc.resolveAdapterConfigForRuntime(
        company.id,
        { env: envConfig, model: "claude-sonnet-4-5" },
        {
          consumerType: "agent",
          consumerId: agent.id,
          actorType: "agent",
          actorId: agent.id,
          responsibleUserId: userId,
        },
        { adapterType: "claude_local" },
      ),
    );

    process.stdout.write(JSON.stringify({
      benchmark: "resolveAdapterConfigForRuntime_8c_3u",
      total: counts.total,
      companySecretsSelects: counts.companySecretsSelects,
      companySecretVersionsSelects: counts.companySecretVersionsSelects,
      companySecretBindingsSelects: counts.companySecretBindingsSelects,
      secretAccessEventsInserts: counts.secretAccessEventsInserts,
      durationMs: Number(durationMs.toFixed(2)),
    }) + "\n");

    expect(result.config.env).toEqual(expectedEnv);
    expect(result.manifest).toHaveLength(11);
    expect(counts.companySecretsSelects).toBeLessThanOrEqual(2);
    expect(counts.companySecretBindingsSelects).toBeLessThanOrEqual(1);
    expect(counts.companySecretVersionsSelects).toBeLessThanOrEqual(1);
    expect(counts.secretAccessEventsInserts).toBe(1);
    expect(counts.total).toBeLessThanOrEqual(7);
  });

  it("batches collectMissingRuntimeBindings for company and user secrets", async () => {
    const { svc, company, agent, userId, envConfig } = await createFixture(8, 4);
    const unboundSecret = await svc.create(company.id, {
      name: "Unbound Secret",
      key: "unbound_secret",
      provider: "local_encrypted",
      value: "unbound-val",
    }, { userId });
    const envWithMissing: AgentEnvConfig = {
      ...envConfig,
      UNBOUND_VAR: { type: "secret_ref", secretId: unboundSecret.id, version: "latest" },
    };

    const { result, counts, durationMs } = await measureQueries(() =>
      svc.collectMissingRuntimeBindings(company.id, envWithMissing, {
        consumerType: "agent",
        consumerId: agent.id,
        responsibleUserId: userId,
      }),
    );

    process.stdout.write(JSON.stringify({
      benchmark: "collectMissingRuntimeBindings_9c_4u",
      total: counts.total,
      companySecretsSelects: counts.companySecretsSelects,
      companySecretBindingsSelects: counts.companySecretBindingsSelects,
      durationMs: Number(durationMs.toFixed(2)),
    }) + "\n");

    expect(result).toHaveLength(1);
    expect(result[0]?.secretId).toBe(unboundSecret.id);
    expect(result[0]?.secretName).toBe("Unbound Secret");
    expect(counts.companySecretBindingsSelects).toBeLessThanOrEqual(1);
    expect(counts.companySecretsSelects).toBeLessThanOrEqual(2);
    expect(counts.total).toBeLessThanOrEqual(6);
  });

  it("avoids duplicate company_secrets queries in standalone resolveSecretValue and resolveUserSecretValue", async () => {
    const { svc, company, agent, userId, companySecretIds, userDefinitionKeys } = await createFixture(1, 1);

    const singleCompany = await measureQueries(() =>
      svc.resolveSecretValue(company.id, companySecretIds[0]!, "latest", {
        consumerType: "agent",
        consumerId: agent.id,
        configPath: "env.COMP_SECRET_0",
        actorType: "agent",
        actorId: agent.id,
      }),
    );
    expect(singleCompany.counts.companySecretsSelects).toBe(1);
    expect(singleCompany.counts.companySecretVersionsSelects).toBe(0);

    const singleUser = await measureQueries(() =>
      svc.resolveUserSecretValue(company.id, {
        definitionKey: userDefinitionKeys[0]!,
        responsibleUserId: userId,
        required: true,
      }, {
        consumerType: "agent",
        consumerId: agent.id,
        configPath: "env.USER_SECRET_0",
        actorType: "agent",
        actorId: agent.id,
        responsibleUserId: userId,
      }),
    );
    expect(singleUser.result?.value).toBeTruthy();
    expect(singleUser.counts.companySecretsSelects).toBe(1);
    expect(singleUser.counts.companySecretVersionsSelects).toBe(0);
  });

  it("preserves cross-company isolation, rotation, revocation, and partial-failure audit logging", async () => {
    const { svc, company, agent, userId, envConfig, companySecretIds } = await createFixture(3, 1);
    const [otherCompany] = await db.insert(companies).values({
      name: `Other ${randomUUID().slice(0, 8)}`,
      issuePrefix: `OT${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`,
    }).returning();
    const foreignSecret = await svc.create(otherCompany.id, {
      name: "Foreign Secret",
      key: "foreign_secret",
      provider: "local_encrypted",
      value: "foreign-secret-value-never-leak",
    }, { userId });

    await expect(
      svc.resolveEnvBindings(company.id, {
        ...envConfig,
        FOREIGN: { type: "secret_ref", secretId: foreignSecret.id, version: "latest" },
      }, {
        consumerType: "agent",
        consumerId: agent.id,
        actorType: "agent",
        actorId: agent.id,
        responsibleUserId: userId,
      }),
    ).rejects.toThrow("Secret must belong to same company");

    await svc.rotate(companySecretIds[0]!, { value: "rotated-value-v2" }, { userId });
    const afterRotate = await svc.resolveEnvBindings(company.id, envConfig, {
      consumerType: "agent",
      consumerId: agent.id,
      actorType: "agent",
      actorId: agent.id,
      responsibleUserId: userId,
    });
    expect(afterRotate.env.COMP_SECRET_0).toBe("rotated-value-v2");
    expect(afterRotate.manifest.find((m) => m.secretId === companySecretIds[0])?.version).toBe(2);

    await db.delete(secretAccessEvents).where(eq(secretAccessEvents.companyId, company.id));
    await svc.update(companySecretIds[1]!, { status: "disabled" });

    await expect(
      svc.resolveEnvBindings(company.id, envConfig, {
        consumerType: "agent",
        consumerId: agent.id,
        actorType: "agent",
        actorId: agent.id,
        responsibleUserId: userId,
      }),
    ).rejects.toThrow("Secret is not active");

    const auditRows = await db.select().from(secretAccessEvents).where(eq(secretAccessEvents.companyId, company.id));
    expect(auditRows.some((r) => r.secretId === companySecretIds[0] && r.outcome === "success")).toBe(true);
    expect(auditRows.some((r) => r.secretId === companySecretIds[1] && r.outcome === "failure" && r.errorCode === "secret_inactive")).toBe(true);
    expect(auditRows.some((r) => r.secretId === companySecretIds[2])).toBe(false);
  });

  it("batches resolveSecretVersionIdentities in 2 queries and preserves per-item errors", async () => {
    const { svc, company, companySecretIds } = await createFixture(6, 0);
    await svc.rotate(companySecretIds[0]!, { value: "v2" });
    await svc.update(companySecretIds[5]!, { status: "disabled" });

    const { result, counts } = await measureQueries(() =>
      svc.resolveSecretVersionIdentities(
        company.id,
        [
          ...companySecretIds.map((secretId) => ({ secretId, version: "latest" as const })),
          { secretId: randomUUID(), version: "latest" as const },
        ],
      ),
    );

    expect(result).toHaveLength(7);
    expect(result[0]).toMatchObject({ ok: true, version: 2 });
    expect(result[1]).toMatchObject({ ok: true, version: 1 });
    expect(result[5]?.ok).toBe(false);
    expect(result[6]?.ok).toBe(false);
    expect(counts.companySecretsSelects).toBe(1);
    expect(counts.companySecretVersionsSelects).toBe(1);
    expect(counts.total).toBe(2);
  });

  it("enforces allowedBindingIds and owner_scoped boundaries in batched runtime resolution", async () => {
    const { svc, company, agent, userId, envConfig, expectedEnv } = await createFixture(2, 1);

    await expect(
      svc.resolveEnvBindings(company.id, envConfig, {
        consumerType: "agent",
        consumerId: agent.id,
        actorType: "agent",
        actorId: agent.id,
        responsibleUserId: userId,
        allowedBindingIds: [],
      }),
    ).rejects.toThrow("Secret binding is outside the active low-trust boundary");

    await expect(
      svc.resolveAdapterConfigForRuntime(
        company.id,
        { env: envConfig },
        {
          consumerType: "agent",
          consumerId: agent.id,
          actorType: "agent",
          actorId: agent.id,
          responsibleUserId: userId,
          allowedBindingIds: [],
        },
        { adapterType: "claude_local", userSecretMediation: "owner_scoped" },
      ),
    ).rejects.toThrow("allowedBindingIds is not supported with owner_scoped user-secret mediation");

    const ownerScoped = await measureQueries(() =>
      svc.resolveAdapterConfigForRuntime(
        company.id,
        { env: envConfig },
        {
          consumerType: "agent",
          consumerId: agent.id,
          actorType: "user",
          actorId: userId,
          responsibleUserId: userId,
        },
        { adapterType: "claude_local", userSecretMediation: "owner_scoped" },
      ),
    );
    expect(ownerScoped.result.config.env).toEqual(expectedEnv);
    expect(ownerScoped.counts.companySecretBindingsSelects).toBe(0);
  });

  it("handles uppercase UUID secret references across batched lookup paths", async () => {
    const { svc, company, agent, userId, companySecretIds, expectedEnv } = await createFixture(2, 0);
    const upperId0 = companySecretIds[0]!.toUpperCase();
    const upperId1 = companySecretIds[1]!.toUpperCase();
    const upperEnv: AgentEnvConfig = {
      COMP_SECRET_0: { type: "secret_ref", secretId: upperId0, version: "latest" },
      COMP_SECRET_1: { type: "secret_ref", secretId: upperId1, version: "latest" },
    };

    const resolvedEnv = await svc.resolveEnvBindings(company.id, upperEnv, {
      consumerType: "agent",
      consumerId: agent.id,
      actorType: "agent",
      actorId: agent.id,
      responsibleUserId: userId,
    });
    expect(resolvedEnv.env).toEqual(expectedEnv);

    const resolvedConfig = await svc.resolveAdapterConfigForRuntime(
      company.id,
      { env: upperEnv },
      {
        consumerType: "agent",
        consumerId: agent.id,
        actorType: "agent",
        actorId: agent.id,
        responsibleUserId: userId,
      },
      { adapterType: "claude_local" },
    );
    expect(resolvedConfig.config.env).toEqual(expectedEnv);

    const missing = await svc.collectMissingRuntimeBindings(company.id, upperEnv, {
      consumerType: "agent",
      consumerId: agent.id,
      responsibleUserId: userId,
    });
    expect(missing).toEqual([]);

    const identities = await svc.resolveSecretVersionIdentities(company.id, [
      { secretId: upperId0, version: "latest" },
      { secretId: upperId1, version: "latest" },
    ]);
    expect(identities).toEqual([
      { ok: true, version: 1, identityEpoch: 0 },
      { ok: true, version: 1, identityEpoch: 0 },
    ]);
  });

  it("rechecks bindings after a remote provider wait and preserves surviving access events on concurrent deletion", async () => {
    const { svc, company, agent, userId, companySecretIds } = await createFixture(2, 0);
    const linkSpy = vi.spyOn(awsSecretsManagerProvider, "linkExternalSecret").mockResolvedValueOnce({
      material: { secretId: "arn:aws:secretsmanager:us-east-1:123456789012:secret:test" },
      valueSha256: "sha256-remote",
      fingerprintSha256: "sha256-remote",
      externalRef: "arn:aws:secretsmanager:us-east-1:123456789012:secret:test",
      providerVersionRef: "AWSCURRENT",
    });
    let remoteSecret: Awaited<ReturnType<typeof svc.create>>;
    try {
      remoteSecret = await svc.create(company.id, {
        name: "Remote AWS Secret",
        key: "remote_aws_secret",
        provider: "aws_secrets_manager",
        managedMode: "external_reference",
        externalRef: "arn:aws:secretsmanager:us-east-1:123456789012:secret:test",
      }, { userId });
    } finally {
      linkSpy.mockRestore();
    }

    const envConfig: AgentEnvConfig = {
      REMOTE_FIRST: { type: "secret_ref", secretId: remoteSecret.id, version: "latest" },
      LOCAL_SECOND: { type: "secret_ref", secretId: companySecretIds[0]!, version: "latest" },
    };
    await svc.syncEnvBindingsForTarget(company.id, {
      targetType: "agent",
      targetId: agent.id,
    }, envConfig);

    const resolveSpy = vi.spyOn(awsSecretsManagerProvider, "resolveVersion").mockImplementationOnce(async () => {
      await db.delete(companySecretBindings).where(and(
        eq(companySecretBindings.companyId, company.id),
        eq(companySecretBindings.secretId, companySecretIds[0]!),
        eq(companySecretBindings.targetType, "agent"),
        eq(companySecretBindings.targetId, agent.id),
      ));
      return "remote-secret-value";
    });

    try {
      await expect(
        svc.resolveEnvBindings(company.id, envConfig, {
          consumerType: "agent",
          consumerId: agent.id,
          actorType: "agent",
          actorId: agent.id,
          responsibleUserId: userId,
        }),
      ).rejects.toThrow("Secret is not bound");
    } finally {
      resolveSpy.mockRestore();
    }

    const envForDeleteRecovery: AgentEnvConfig = {
      LOCAL_FIRST: { type: "secret_ref", secretId: companySecretIds[1]!, version: "latest" },
      REMOTE_SECOND: { type: "secret_ref", secretId: remoteSecret.id, version: "latest" },
    };
    await svc.syncEnvBindingsForTarget(company.id, {
      targetType: "agent",
      targetId: agent.id,
    }, envForDeleteRecovery);
    await db.delete(secretAccessEvents).where(eq(secretAccessEvents.companyId, company.id));

    const deleteSpy = vi.spyOn(awsSecretsManagerProvider, "resolveVersion").mockImplementationOnce(async () => {
      await db.delete(companySecrets).where(eq(companySecrets.id, companySecretIds[1]!));
      return "remote-secret-value-2";
    });

    try {
      const result = await svc.resolveEnvBindings(company.id, envForDeleteRecovery, {
        consumerType: "agent",
        consumerId: agent.id,
        actorType: "agent",
        actorId: agent.id,
        responsibleUserId: userId,
      });
      expect(result.env.REMOTE_SECOND).toBe("remote-secret-value-2");
    } finally {
      deleteSpy.mockRestore();
    }

    const recordedEvents = await db.select().from(secretAccessEvents).where(eq(secretAccessEvents.companyId, company.id));
    expect(recordedEvents.some((row) => row.secretId === remoteSecret.id && row.outcome === "success")).toBe(true);
  });
});

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  companySecrets,
  connectionGrants,
  createDb,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { secretService, systemPurposeAllowsResolution } from "../services/secrets.js";
import { resolveConnectionGrantSecret, writeConnectionCredential } from "../services/connection-credentials.js";
import { tagConnectionOAuthTokenSecrets } from "../services/connection-oauth-secret-purpose.js";
import { createOAuthCredentialStore } from "../services/tool-access/oauth/credential-store.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

describe("systemPurposeAllowsResolution", () => {
  const tool = { consumerType: "tool_connection", consumerId: "connection-1" };
  const gitCredential = { consumerType: "system", consumerId: "workspace-git-credential" };
  const probe = { consumerType: "system", consumerId: "environment-probe-config" };
  const agent = { consumerType: "agent", consumerId: "agent-1" };
  const agentApi = { consumerType: "agent_api", consumerId: "agent-1" };
  it.each([
    [null, null, [undefined], true],
    ["tailscale_network", "tailscale_network", [probe], true],
    ["tailscale_network", null, [probe], false],
    ["connection_oauth", null, [tool], true],
    ["connection_oauth", null, [tool, tool], true],
    ["connection_oauth", null, [gitCredential], true],
    ["connection_oauth", null, [probe], false],
    ["connection_oauth", null, [agent, agentApi], false],
    ["connection_oauth", null, [tool, agentApi], false],
    ["connection_oauth", null, [{ consumerType: "environment", consumerId: "env-1" }], false],
    ["connection_oauth", null, [undefined, undefined], false],
  ] as const)("secret %s, requested %s, consumers %j -> %s", (secretPurpose, requested, consumers, expected) => {
    expect(systemPurposeAllowsResolution(secretPurpose, requested, consumers)).toBe(expected);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("connection OAuth token secrets", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const secretsTmpDir = path.join(os.tmpdir(), `paperclip-connection-oauth-binding-${randomUUID()}`);

  beforeAll(async () => {
    mkdirSync(secretsTmpDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsTmpDir, "master.key");
    const started = await startEmbeddedPostgresTestDatabase("connection-oauth-binding");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  });

  afterAll(async () => {
    await stopDb?.();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    rmSync(secretsTmpDir, { recursive: true, force: true });
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Connection OAuth", issuePrefix: `C${companyId.slice(0, 7)}`.toUpperCase(), status: "active",
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Worker", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, permissions: {}, status: "idle",
    });
    const [application] = await db.insert(toolApplications).values({
      companyId, name: "Workspace app", type: "rest_api",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId, applicationId: application!.id, name: "Workspace", uid: `workspace-${randomUUID()}`,
      transport: "rest_api", authKind: "api_key",
    }).returning();
    return { companyId, agentId, connectionId: connection!.id };
  }

  it("refuses to bind an organization grant's OAuth tokens to an agent", async () => {
    const { companyId, agentId, connectionId } = await seed();
    const svc = secretService(db);
    const access = await svc.create(companyId, { name: "Access", key: `access_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-access-value" });
    const refresh = await svc.create(companyId, { name: "Refresh", key: `refresh_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-refresh-value" });
    const ordinary = await svc.create(companyId, { name: "Ordinary", key: `ordinary_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-ordinary-value" });
    await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "organization", isDefault: true,
      credentialSecretRefs: [
        { secretId: access.id, versionSelector: "latest", configPath: "oauth.access_token", required: true },
        { secretId: refresh.id, versionSelector: "latest", configPath: "oauth.refresh_token", required: false },
      ],
    });

    for (const secret of [access, refresh]) {
      await expect(svc.createBinding({ companyId, secretId: secret.id, targetType: "agent", targetId: agentId,
        configPath: "env.SIGN_IN_TOKEN" })).rejects.toMatchObject({ status: 403 });
      await expect(svc.normalizeAdapterConfigForPersistence(companyId, {
        env: { SIGN_IN_TOKEN: { type: "secret_ref", secretId: secret.id, version: "latest" } },
      })).rejects.toMatchObject({ status: 403 });
    }
    await expect(svc.createBinding({ companyId, secretId: ordinary.id, targetType: "agent", targetId: agentId,
      configPath: "env.ORDINARY" })).resolves.toBeTruthy();
  });

  it("refuses to bind OAuth tokens that a connection stores directly", async () => {
    const { companyId, agentId, connectionId } = await seed();
    const svc = secretService(db);
    const access = await svc.create(companyId, { name: "Direct access", key: `direct_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-direct-value" });
    await db.update(toolConnections).set({
      credentialSecretRefs: [{ secretId: access.id, versionSelector: "latest", configPath: "oauth.access_token", required: true }],
    }).where(eq(toolConnections.id, connectionId));
    await expect(svc.createBinding({ companyId, secretId: access.id, targetType: "agent", targetId: agentId,
      configPath: "env.SIGN_IN_TOKEN" })).rejects.toMatchObject({ status: 403 });
  });

  it("resolves a connection_oauth secret only for the connection's server-side consumers", async () => {
    const { companyId, agentId, connectionId } = await seed();
    const svc = secretService(db);
    const access = await svc.create(companyId, { name: "Tagged access", key: `tagged_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-tagged-value" });
    await db.update(companySecrets).set({ systemPurpose: "connection_oauth" }).where(eq(companySecrets.id, access.id));

    await expect(svc.resolveSecretValue(companyId, access.id, "latest", {
      accessContext: { consumerType: "tool_connection", consumerId: connectionId, configPath: "oauth.access_token", actorType: "system", actorId: null },
    })).resolves.toBe("fixture-tagged-value");
    await expect(svc.resolveSecretValue(companyId, access.id, "latest")).rejects.toMatchObject({ status: 403 });
    await expect(svc.resolveSecretValue(companyId, access.id, "latest", {
      accessContext: { consumerType: "agent", consumerId: agentId, configPath: "env.SIGN_IN_TOKEN", actorType: "agent", actorId: agentId },
    })).rejects.toMatchObject({ status: 403 });
    await expect(svc.resolveAdapterConfigForRuntime(companyId, {
      env: { SIGN_IN_TOKEN: { type: "secret_ref", secretId: access.id, version: "latest" } },
    })).rejects.toMatchObject({ status: 403 });
    await expect(svc.createBinding({ companyId, secretId: access.id, targetType: "agent", targetId: agentId,
      configPath: "env.SIGN_IN_TOKEN" })).rejects.toMatchObject({ status: 403 });
  });
  it("refuses user-directed system reads of a connection's OAuth token", async () => {
    const { companyId, connectionId } = await seed();
    const svc = secretService(db);
    const access = await svc.create(companyId, { name: "Probe access", key: `probe_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-probe-value" });
    const ordinary = await svc.create(companyId, { name: "Probe ordinary", key: `probe_ord_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-probe-ordinary" });
    await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "organization",
      credentialSecretRefs: [{ secretId: access.id, versionSelector: "latest", configPath: "oauth.access_token" }],
    });
    const probeContext = { consumerType: "system" as const, consumerId: "environment-probe-config", actorType: "system" as const, actorId: null };
    await expect(svc.resolveSecretValue(companyId, access.id, "latest", { accessContext: probeContext }))
      .rejects.toMatchObject({ status: 403 });
    await expect(svc.resolveSecretValue(companyId, ordinary.id, "latest", { accessContext: probeContext }))
      .resolves.toBe("fixture-probe-ordinary");
    await expect(svc.resolveSecretValue(companyId, access.id, "latest", {
      accessContext: { consumerType: "system", consumerId: "workspace-git-credential", actorType: "system", actorId: null },
    })).resolves.toBe("fixture-probe-value");
    await expect(svc.resolveSecretValue(companyId, access.id, "latest", {
      accessContext: { consumerType: "tool_connection", consumerId: connectionId, configPath: "oauth.access_token", actorType: "system", actorId: null },
    })).resolves.toBe("fixture-probe-value");
  });
  it("refuses a draft environment probe that names a connection's OAuth token", async () => {
    const { companyId, connectionId } = await seed();
    const svc = secretService(db);
    const userId = `probe-owner-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner",
    });
    const access = await svc.create(companyId, { name: "Draft probe", key: `draft_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-draft-value" });
    const ordinary = await svc.create(companyId, { name: "Draft ordinary", key: `draft_ord_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-draft-ordinary" });
    await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "organization",
      credentialSecretRefs: [{ secretId: access.id, versionSelector: "latest", configPath: "oauth.access_token" }],
    });
    const probe = {
      consumerType: "system" as const, consumerId: "environment-probe-config", configPath: "config.apiKey",
      actorType: "user" as const, actorId: userId, actorSource: "session" as const,
    };
    await expect(svc.resolveSecretValueForEphemeralAccess(companyId, ordinary.id, "latest", probe)).resolves.toBe("fixture-draft-ordinary");
    await expect(svc.resolveSecretValueForEphemeralAccess(companyId, access.id, "latest", probe)).rejects.toMatchObject({ status: 403 });
  });

  it("keeps tokens saved through the OAuth credential store with their connection only", async () => {
    const { companyId, agentId, connectionId } = await seed();
    const svc = secretService(db);
    const store = createOAuthCredentialStore(db, svc);
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    const ref = await store.createOrRotateOAuthSecret({
      companyId, connection: connection!, configPath: "oauth.access_token", label: "Access token", value: "fixture-store-access",
    });
    const [grant] = await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "organization", isDefault: true, credentialSecretRefs: [ref],
    }).returning();
    await store.syncCredentialBindings(connection!, [ref]);

    await expect(svc.createBinding({ companyId, secretId: ref.secretId, targetType: "agent", targetId: agentId,
      configPath: "env.SIGN_IN_TOKEN" })).rejects.toMatchObject({ status: 403 });
    await expect(svc.replaceSecretRefsForInstanceTarget({ targetType: "environment", targetId: randomUUID() },
      [{ secretId: ref.secretId, configPath: "config.apiKey" }])).rejects.toMatchObject({ status: 403 });
    const resolved = await resolveConnectionGrantSecret(db, connection!, grant!, ref, {
      consumerType: "tool_connection", consumerId: connectionId, actorType: "system", actorId: null,
    });
    expect(resolved.value).toBe("fixture-store-access");
  });

  it("tags new organization OAuth tokens and hides them from the secrets list", async () => {
    const { companyId, agentId, connectionId } = await seed();
    const svc = secretService(db);
    const access = await writeConnectionCredential(db, {
      companyId, connectionName: "Workspace", configPath: "oauth.access_token", label: "Access token", value: "fixture-new-access",
    });
    const clientSecret = await writeConnectionCredential(db, {
      companyId, connectionName: "Workspace", configPath: "oauth.client_secret", label: "Client secret", value: "fixture-client-secret",
    });
    expect(access.secret.systemPurpose).toBe("connection_oauth");
    expect(clientSecret.secret.systemPurpose).toBeNull();
    const listed = (await svc.list(companyId)).map((secret) => secret.id);
    expect(listed).not.toContain(access.secret.id);
    expect(listed).toContain(clientSecret.secret.id);
    await expect(svc.resolveSecretValue(companyId, access.secret.id, "latest", {
      accessContext: { consumerType: "tool_connection", consumerId: connectionId, configPath: "oauth.access_token", actorType: "system", actorId: null },
    })).resolves.toBe("fixture-new-access");
    await expect(svc.createBinding({ companyId, secretId: access.secret.id, targetType: "agent", targetId: agentId,
      configPath: "env.SIGN_IN_TOKEN" })).rejects.toMatchObject({ status: 403 });
    await svc.rotate(access.secret.id, { value: "fixture-rotated-access" });
    expect((await svc.getById(access.secret.id))?.systemPurpose).toBe("connection_oauth");
  });

  it("backfills the purpose on existing connection OAuth token rows only", async () => {
    const { companyId, connectionId } = await seed();
    const svc = secretService(db);
    const access = await svc.create(companyId, { name: "Old access", key: `old_access_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-old-access" });
    const direct = await svc.create(companyId, { name: "Old direct", key: `old_direct_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-old-direct" });
    const clientSecret = await svc.create(companyId, { name: "Old client", key: `old_client_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-old-client" });
    const unrelated = await svc.create(companyId, { name: "Unrelated", key: `unrelated_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-unrelated" });
    await db.insert(connectionGrants).values({
      companyId, connectionId, kind: "organization",
      credentialSecretRefs: [
        { secretId: access.id, versionSelector: "latest", configPath: "oauth.refresh_token" },
        { secretId: clientSecret.id, versionSelector: "latest", configPath: "oauth.client_secret" },
      ],
    });
    await db.update(toolConnections).set({
      credentialSecretRefs: [{ secretId: direct.id, versionSelector: "latest", configPath: "oauth.access_token" }],
    }).where(eq(toolConnections.id, connectionId));
    const migration = readFileSync(fileURLToPath(new URL(
      "../../../packages/db/src/migrations/0526_connection_oauth_secret_purpose.sql", import.meta.url)), "utf8");
    await db.execute(sql.raw(migration));
    const purposeOf = async (id: string) => (await svc.getById(id))?.systemPurpose ?? null;
    expect(await purposeOf(access.id)).toBe("connection_oauth");
    expect(await purposeOf(direct.id)).toBe("connection_oauth");
    expect(await purposeOf(clientSecret.id)).toBeNull();
    expect(await purposeOf(unrelated.id)).toBeNull();
  });

  it("labels tokens a previous release writes after the migration ran", async () => {
    const { companyId, connectionId } = await seed();
    const svc = secretService(db);
    // A release without the label creates tokens with the plain create path.
    const refreshed = await svc.create(companyId, { name: "Late access", key: `late_access_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-late-access" });
    const unused = await svc.create(companyId, { name: "Late refresh", key: `late_refresh_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-late-refresh" });
    const clientSecret = await svc.create(companyId, { name: "Late client", key: `late_client_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-late-client" });
    await db.update(toolConnections).set({
      credentialSecretRefs: [
        { secretId: refreshed.id, versionSelector: "latest", configPath: "oauth.access_token" },
        { secretId: unused.id, versionSelector: "latest", configPath: "oauth.refresh_token" },
        { secretId: clientSecret.id, versionSelector: "latest", configPath: "oauth.client_secret" },
        { secretId: "not-a-secret-id", versionSelector: "latest", configPath: "oauth.access_token" },
      ],
    }).where(eq(toolConnections.id, connectionId));
    const purposeOf = async (id: string) => (await svc.getById(id))?.systemPurpose ?? null;

    // The new release labels a token when it refreshes it.
    const rotated = await writeConnectionCredential(db, {
      companyId, connectionName: "Workspace", configPath: "oauth.access_token", label: "Access token", value: "fixture-refreshed",
      existingRef: { secretId: refreshed.id, versionSelector: "latest", configPath: "oauth.access_token" },
    });
    expect(rotated.created).toBe(false);
    expect(rotated.secret.systemPurpose).toBe("connection_oauth");
    expect(await purposeOf(refreshed.id)).toBe("connection_oauth");
    expect(await purposeOf(unused.id)).toBeNull();

    // The new release labels a token the first time its connection reads it.
    const readFirst = await svc.create(companyId, { name: "Late read", key: `late_read_${randomUUID().slice(0, 8)}`, provider: "local_encrypted", value: "fixture-late-read" });
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    await db.update(toolConnections).set({
      credentialSecretRefs: [...connection!.credentialSecretRefs,
        { secretId: readFirst.id, versionSelector: "latest", configPath: "oauth.access_token" }],
    }).where(eq(toolConnections.id, connectionId));
    await expect(svc.resolveSecretValue(companyId, readFirst.id, "latest", {
      accessContext: { consumerType: "tool_connection", consumerId: connectionId, configPath: "oauth.access_token", actorType: "system", actorId: null },
    })).resolves.toBe("fixture-late-read");
    expect(await purposeOf(readFirst.id)).toBe("connection_oauth");
    await expect(svc.resolveSecretValue(companyId, clientSecret.id, "latest", {
      accessContext: { consumerType: "tool_connection", consumerId: connectionId, configPath: "oauth.access_token", actorType: "system", actorId: null },
    })).resolves.toBe("fixture-late-client");
    expect(await purposeOf(clientSecret.id)).toBeNull();

    // The boot repair labels the rest once the old writers are gone.
    expect(await tagConnectionOAuthTokenSecrets(db)).toBe(1);
    expect(await purposeOf(unused.id)).toBe("connection_oauth");
    expect(await purposeOf(clientSecret.id)).toBeNull();
    expect(await tagConnectionOAuthTokenSecrets(db)).toBe(0);
  });
});

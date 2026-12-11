import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companySecrets,
  connectionGrants,
  createDb,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { secretService, systemPurposeAllowsResolution } from "../services/secrets.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

describe("systemPurposeAllowsResolution", () => {
  it.each([
    [null, null, [undefined], true],
    ["tailscale_network", "tailscale_network", ["system"], true],
    ["tailscale_network", null, ["system"], false],
    ["connection_oauth", null, ["tool_connection"], true],
    ["connection_oauth", null, ["tool_connection", "tool_connection"], true],
    ["connection_oauth", null, ["system"], true],
    ["connection_oauth", null, ["agent", "agent_api"], false],
    ["connection_oauth", null, ["tool_connection", "agent_api"], false],
    ["connection_oauth", null, ["environment"], false],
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
});

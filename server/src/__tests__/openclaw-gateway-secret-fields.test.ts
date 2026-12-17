import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  companySecretBindings,
  companySecretVersions,
  companySecrets,
} from "@paperclipai/db";
import { createLocalEncryptedCipher } from "../secrets/local-encrypted-provider.js";
import { secretService } from "../services/secrets.js";

function createMockSecretDb(options: {
  secrets?: Array<Record<string, unknown>>;
  versions?: Array<Record<string, unknown>>;
  bindings?: Array<Record<string, unknown>>;
}) {
  const secretsList = options.secrets ?? [];
  const versionsList = options.versions ?? [];
  const bindingsList = options.bindings ?? [];

  const rowsForTable = (table: unknown) => {
    if (table === companySecrets) return secretsList;
    if (table === companySecretVersions) return versionsList;
    if (table === companySecretBindings) return bindingsList;
    return [];
  };

  return {
    select: () => ({
      from: (table: unknown) => {
        const rows = rowsForTable(table);
        const query = Object.assign(Promise.resolve(rows), {
          where: () => query,
          innerJoin: () => query,
          leftJoin: () => query,
          orderBy: () => query,
          for: () => Promise.resolve(rows),
          limit: () => Promise.resolve(rows.slice(0, 1)),
          then: (
            onFulfilled: (value: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) => Promise.resolve(rows).then(onFulfilled, onRejected),
        });
        return query;
      },
    }),
    insert: () => ({
      values: async () => [],
    }),
  };
}

describe("openclaw_gateway schema secret field normalization and resolution", () => {
  const prevMasterKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;

  beforeEach(() => {
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = randomBytes(32).toString("hex");
  });

  afterEach(() => {
    if (prevMasterKey === undefined) {
      delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    } else {
      process.env.PAPERCLIP_SECRETS_MASTER_KEY = prevMasterKey;
    }
  });

  it("rejects malformed authToken bindings and missing referenced secrets during persistence normalization", async () => {
    const companyId = randomUUID();
    const svc = secretService(createMockSecretDb({}) as never);

    await expect(
      svc.normalizeAdapterConfigForPersistence(
        companyId,
        { url: "wss://gateway.example/ws", authToken: { invalid: true } },
        { adapterType: "openclaw_gateway" },
      ),
    ).rejects.toThrow(/authToken must be a string, plain binding, or secret reference/);

    await expect(
      svc.normalizeAdapterConfigForPersistence(
        companyId,
        {
          url: "wss://gateway.example/ws",
          authToken: { type: "user_secret_ref", key: "gateway_token" },
        },
        { adapterType: "openclaw_gateway" },
      ),
    ).rejects.toThrow(/authToken must be a string, plain binding, or company secret reference/);

    await expect(
      svc.normalizeAdapterConfigForPersistence(
        companyId,
        {
          url: "wss://gateway.example/ws",
          authToken: { type: "secret_ref", secretId: randomUUID(), version: "latest" },
        },
        { adapterType: "openclaw_gateway" },
      ),
    ).rejects.toThrow(/Secret not found/);
  });

  it("resolves authToken and password secret_ref fields to plaintext for runtime execution", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const tokenSecretId = randomUUID();
    const passwordSecretId = randomUUID();
    const cipher = createLocalEncryptedCipher("write");

    const mockDb = createMockSecretDb({
      secrets: [
        {
          id: tokenSecretId,
          companyId,
          scope: "company",
          name: "openclaw-token",
          key: "openclaw_token",
          provider: "local_encrypted",
          providerConfigId: null,
          externalRef: null,
          latestVersion: 1,
          status: "active",
          systemPurpose: null,
        },
        {
          id: passwordSecretId,
          companyId,
          scope: "company",
          name: "openclaw-password",
          key: "openclaw_password",
          provider: "local_encrypted",
          providerConfigId: null,
          externalRef: null,
          latestVersion: 1,
          status: "active",
          systemPurpose: null,
        },
      ],
      versions: [
        {
          id: randomUUID(),
          secretId: tokenSecretId,
          version: 1,
          status: "active",
          revokedAt: null,
          providerVersionRef: null,
          material: cipher.encrypt("gw-token-secret-123"),
        },
        {
          id: randomUUID(),
          secretId: passwordSecretId,
          version: 1,
          status: "active",
          revokedAt: null,
          providerVersionRef: null,
          material: cipher.encrypt("gw-pass-secret-456"),
        },
      ],
      bindings: [
        {
          id: randomUUID(),
          companyId,
          secretId: tokenSecretId,
          targetType: "agent",
          targetId: agentId,
          configPath: "authToken",
          versionSelector: "latest",
          required: true,
        },
        {
          id: randomUUID(),
          companyId,
          secretId: passwordSecretId,
          targetType: "agent",
          targetId: agentId,
          configPath: "password",
          versionSelector: "latest",
          required: true,
        },
      ],
    });

    const svc = secretService(mockDb as never);
    const resolved = await svc.resolveAdapterConfigForRuntime(
      companyId,
      {
        url: "wss://gateway.example/ws",
        authToken: { type: "secret_ref", secretId: tokenSecretId, version: "latest" },
        password: { type: "secret_ref", secretId: passwordSecretId, version: "latest" },
      },
      { consumerType: "agent", consumerId: agentId },
      { adapterType: "openclaw_gateway" },
    );

    expect(resolved.config.authToken).toBe("gw-token-secret-123");
    expect(resolved.config.password).toBe("gw-pass-secret-456");
    expect(resolved.secretKeys.has("authToken")).toBe(true);
    expect(resolved.secretKeys.has("password")).toBe(true);
  });

  it("throws when an openclaw_gateway authToken secret reference cannot be resolved", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const svc = secretService(createMockSecretDb({}) as never);

    await expect(
      svc.resolveAdapterConfigForRuntime(
        companyId,
        {
          url: "wss://gateway.example/ws",
          authToken: { type: "secret_ref", secretId: randomUUID(), version: "latest" },
        },
        { consumerType: "agent", consumerId: agentId },
        { adapterType: "openclaw_gateway" },
      ),
    ).rejects.toThrow(/Secret not found/);
  });
});

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { companyMemberships, companySecretBindings, companySecrets, type Db } from "@paperclipai/db";
import { createConnectionCredentialValidation } from "../services/tool-access/connections/credential-validation.js";

type SecretRow = {
  id: string;
  companyId: string;
  scope: string;
  ownerUserId: string | null;
  createdByUserId: string | null;
  systemPurpose: string | null;
  key: string;
  deletedAt: Date | null;
};

type BindingRow = {
  companyId: string;
  secretId: string;
  targetType: string;
  targetId: string;
};

type MembershipRow = {
  companyId: string;
  principalType: string;
  principalId: string;
  membershipRole: string | null;
  status: string;
};

function makeFakeDb(state: {
  secrets: SecretRow[];
  bindings?: BindingRow[];
  memberships?: MembershipRow[];
}): Db {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => {
          if (table === companySecrets) return state.secrets.filter((s) => s.deletedAt === null);
          if (table === companySecretBindings) return state.bindings ?? [];
          if (table === companyMemberships) return state.memberships ?? [];
          return [];
        },
      }),
    }),
  } as unknown as Db;
}

describe("createConnectionCredentialValidation caller secret authorization", () => {
  const companyId = randomUUID();
  const aliceId = "user-alice";
  const bobId = "user-bob";
  const adminId = "user-admin";
  const agentId = randomUUID();
  const aliceSecretId = randomUUID();
  const userScopedSecretId = randomUUID();
  const systemSecretId = randomUUID();
  const instanceSecretId = randomUUID();

  const baseSecrets: SecretRow[] = [
    {
      id: aliceSecretId,
      companyId,
      scope: "company",
      ownerUserId: null,
      createdByUserId: aliceId,
      systemPurpose: null,
      key: "stripe_live_key",
      deletedAt: null,
    },
    {
      id: userScopedSecretId,
      companyId,
      scope: "user",
      ownerUserId: aliceId,
      createdByUserId: aliceId,
      systemPurpose: null,
      key: "personal_token",
      deletedAt: null,
    },
    {
      id: systemSecretId,
      companyId,
      scope: "company",
      ownerUserId: null,
      createdByUserId: aliceId,
      systemPurpose: "connection_oauth",
      key: "tool_app.123.oauth_client_secret",
      deletedAt: null,
    },
    {
      id: instanceSecretId,
      companyId,
      scope: "instance",
      ownerUserId: null,
      createdByUserId: aliceId,
      systemPurpose: null,
      key: "plugin_internal_secret",
      deletedAt: null,
    },
  ];

  const memberships: MembershipRow[] = [
    { companyId, principalType: "user", principalId: aliceId, membershipRole: "operator", status: "active" },
    { companyId, principalType: "user", principalId: bobId, membershipRole: "operator", status: "active" },
    { companyId, principalType: "user", principalId: adminId, membershipRole: "admin", status: "active" },
  ];

  it("blocks a non-admin member from binding a company secret created by another user", async () => {
    const assertSecretRefs = createConnectionCredentialValidation(
      makeFakeDb({ secrets: [baseSecrets[0]!], memberships: [memberships[1]!] }),
    );
    await expect(
      assertSecretRefs(companyId, [{ secretId: aliceSecretId }], {
        actor: { actorType: "user", actorId: bobId },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("blocks an agent from binding an ungranted company secret to a tool connection", async () => {
    const assertSecretRefs = createConnectionCredentialValidation(
      makeFakeDb({ secrets: [baseSecrets[0]!], bindings: [], memberships }),
    );
    await expect(
      assertSecretRefs(companyId, [{ secretId: aliceSecretId }], {
        actor: { actorType: "agent", actorId: agentId, agentId },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("blocks non-owners from binding user-scoped secrets and blocks system/instance secrets", async () => {
    const assertUser = createConnectionCredentialValidation(
      makeFakeDb({ secrets: [baseSecrets[1]!], memberships }),
    );
    await expect(
      assertUser(companyId, [{ secretId: userScopedSecretId }], {
        actor: { actorType: "user", actorId: bobId },
      }),
    ).rejects.toMatchObject({ status: 403 });

    const assertSystem = createConnectionCredentialValidation(
      makeFakeDb({ secrets: [baseSecrets[2]!], memberships }),
    );
    await expect(
      assertSystem(companyId, [{ secretId: systemSecretId }], {
        actor: { actorType: "user", actorId: adminId },
      }),
    ).rejects.toMatchObject({ status: 403 });

    const assertInstance = createConnectionCredentialValidation(
      makeFakeDb({ secrets: [baseSecrets[3]!], memberships }),
    );
    await expect(
      assertInstance(companyId, [{ secretId: instanceSecretId }], {
        actor: { actorType: "user", actorId: adminId },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("allows admins, secret creators, granted agents, secret owners, and retained existing refs", async () => {
    const assertAdmin = createConnectionCredentialValidation(
      makeFakeDb({ secrets: [baseSecrets[0]!], memberships }),
    );
    await expect(
      assertAdmin(companyId, [{ secretId: aliceSecretId }], {
        actor: { actorType: "user", actorId: adminId },
      }),
    ).resolves.toBeUndefined();

    await expect(
      assertAdmin(companyId, [{ secretId: aliceSecretId }], {
        actor: { actorType: "user", actorId: aliceId },
      }),
    ).resolves.toBeUndefined();

    const assertGrantedAgent = createConnectionCredentialValidation(
      makeFakeDb({
        secrets: [baseSecrets[0]!],
        bindings: [{ companyId, secretId: aliceSecretId, targetType: "agent", targetId: agentId }],
        memberships,
      }),
    );
    await expect(
      assertGrantedAgent(companyId, [{ secretId: aliceSecretId }], {
        actor: { actorType: "agent", actorId: agentId, agentId },
      }),
    ).resolves.toBeUndefined();

    const assertOwner = createConnectionCredentialValidation(
      makeFakeDb({ secrets: [baseSecrets[1]!], memberships }),
    );
    await expect(
      assertOwner(companyId, [{ secretId: userScopedSecretId }], {
        actor: { actorType: "user", actorId: aliceId },
      }),
    ).resolves.toBeUndefined();

    const assertRetained = createConnectionCredentialValidation(
      makeFakeDb({ secrets: [baseSecrets[2]!], memberships }),
    );
    await expect(
      assertRetained(companyId, [{ secretId: systemSecretId }], {
        actor: { actorType: "user", actorId: bobId },
        existingSecretIds: [systemSecretId],
      }),
    ).resolves.toBeUndefined();
  });
});

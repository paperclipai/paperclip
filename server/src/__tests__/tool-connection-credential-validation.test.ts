import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySecretBindings,
  companySecrets,
  createDb,
  plugins,
  userSecretDefinitions,
  type Db,
} from "@paperclipai/db";
import type { ConnectionManagementContext } from "../services/connection-management.js";
import { createConnectionCredentialValidation } from "../services/tool-access/connections/credential-validation.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`tool-connection-credential-validation tests skipped: ${support.reason}`);
}

describeDatabase("createConnectionCredentialValidation caller secret authorization (postgres)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;
  let seq = 0;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-cred-val-");
    db = createDb(database.connectionString, { maxConnections: 6 });
  }, 60_000);

  afterEach(async () => {
    await db.delete(companySecretBindings);
    await db.delete(companySecrets);
    await db.delete(userSecretDefinitions);
    await db.delete(plugins);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  }, 60_000);

  async function seedFixture() {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: `Cred Co ${++seq}`, issuePrefix: `CV${seq}` },
      { id: otherCompanyId, name: `Other Co ${++seq}`, issuePrefix: `CO${seq}` },
    ]);

    const now = new Date();
    const aliceId = `alice-${seq}`;
    const bobId = `bob-${seq}`;
    const adminId = `admin-${seq}`;
    await db.insert(authUsers).values([
      { id: aliceId, name: "Alice", email: `${aliceId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: bobId, name: "Bob", email: `${bobId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: adminId, name: "Admin", email: `${adminId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: aliceId, status: "active", membershipRole: "operator" },
      { companyId, principalType: "user", principalId: bobId, status: "active", membershipRole: "operator" },
      { companyId, principalType: "user", principalId: adminId, status: "active", membershipRole: "admin" },
    ]);

    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: `Agent ${seq}`,
        role: "engineer",
        adapterType: "process",
        status: "idle",
      })
      .returning();

    const [plugin] = await db
      .insert(plugins)
      .values({
        pluginKey: `test-plugin-${seq}`,
        packageName: `@test/plugin-${seq}`,
        version: "1.0.0",
        status: "ready",
        manifestJson: { id: `test-plugin-${seq}`, apiVersion: 1, version: "1.0.0", displayName: "Test Plugin", description: "Test", author: "Test", categories: ["automation"], capabilities: [], entrypoints: { worker: "dist/worker.js" } } as any,
      })
      .returning();

    const [aliceDef, bobDef] = await db
      .insert(userSecretDefinitions)
      .values([
        { companyId, key: `ALICE_PERSONAL_${seq}`, name: "Alice Personal Token" },
        { companyId, key: `BOB_PERSONAL_${seq}`, name: "Bob Personal Token" },
      ])
      .returning();

    const [
      aliceCompanySecret,
      alicePersonalSecret,
      bobPersonalSecret,
      systemOAuthSecret,
      instanceSecret,
      foreignCompanySecret,
    ] = await db
      .insert(companySecrets)
      .values([
        {
          companyId,
          name: "Stripe Live Key",
          key: `stripe_live_key_${seq}`,
          scope: "company",
          provider: "local_encrypted",
          createdByUserId: aliceId,
        },
        {
          companyId,
          name: "Alice Personal Token",
          key: `alice_personal_${seq}`,
          scope: "user",
          ownerUserId: aliceId,
          userSecretDefinitionId: aliceDef!.id,
          createdByUserId: aliceId,
          provider: "local_encrypted",
        },
        {
          companyId,
          name: "Bob Personal Token",
          key: `bob_personal_${seq}`,
          scope: "user",
          ownerUserId: bobId,
          userSecretDefinitionId: bobDef!.id,
          createdByUserId: bobId,
          provider: "local_encrypted",
        },
        {
          companyId,
          name: "OAuth Client Secret",
          key: `tool_app.${seq}.oauth_client_secret`,
          scope: "company",
          systemPurpose: "connection_oauth",
          createdByUserId: aliceId,
          provider: "local_encrypted",
        },
        {
          companyId,
          name: "Instance Secret",
          key: `instance_secret_${seq}`,
          scope: "instance",
          ownerAgentId: agent!.id,
          ownerPluginId: plugin!.id,
          createdByUserId: adminId,
          provider: "local_encrypted",
        },
        {
          companyId: otherCompanyId,
          name: "Foreign Secret",
          key: `foreign_secret_${seq}`,
          scope: "company",
          provider: "local_encrypted",
          createdByUserId: aliceId,
        },
      ])
      .returning();

    return {
      companyId,
      otherCompanyId,
      aliceId,
      bobId,
      adminId,
      agentId: agent!.id,
      aliceCompanySecret: aliceCompanySecret!,
      alicePersonalSecret: alicePersonalSecret!,
      bobPersonalSecret: bobPersonalSecret!,
      systemOAuthSecret: systemOAuthSecret!,
      instanceSecret: instanceSecret!,
      foreignCompanySecret: foreignCompanySecret!,
    };
  }

  function makeBoardManagementContext(
    companyId: string,
    userId: string,
    role: "admin" | "operator",
    opts: { source?: "session" | "local_implicit"; isInstanceAdmin?: boolean } = {},
  ): ConnectionManagementContext {
    return {
      actor: {
        type: "board",
        userId,
        source: opts.source ?? "session",
        isInstanceAdmin: opts.isInstanceAdmin ?? false,
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: role, status: "active" }],
      },
      responsibleUserId: userId,
      resource: { type: "connection_management", companyId, operation: "connections:configure" },
      workContext: { runId: null, issueId: null, projectId: null },
      decision: {
        allowed: true,
        action: "tools:manage_connections",
        reason: "allow_company_member",
        explanation: "Allowed by test fixture.",
      },
      audit: {
        actorType: "user",
        actorId: userId,
        agentId: null,
        runId: null,
      },
      reauthorize: async () => undefined,
    };
  }

  function makeAgentManagementContext(
    companyId: string,
    agentId: string,
    responsibleUserId: string | null,
  ): ConnectionManagementContext {
    return {
      actor: {
        type: "agent",
        agentId,
        companyId,
        onBehalfOfUserId: responsibleUserId,
        source: "agent_jwt",
      },
      responsibleUserId,
      resource: { type: "connection_management", companyId, operation: "connections:configure" },
      workContext: { runId: null, issueId: null, projectId: null },
      decision: {
        allowed: true,
        action: "tools:manage_connections",
        reason: "allow_company_agent",
        explanation: "Allowed by test fixture.",
      },
      audit: {
        actorType: "agent",
        actorId: agentId,
        agentId,
        runId: null,
      },
      reauthorize: async () => undefined,
    };
  }

  it("enforces company scoping, non-admin creator/admin rules, system/instance denial, and fail-closed actor checks", async () => {
    const f = await seedFixture();
    const assertSecretRefs = createConnectionCredentialValidation(db);

    // Cross-company secret rejected with 422
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.foreignCompanySecret.id }], {
        managementContext: makeBoardManagementContext(f.companyId, f.adminId, "admin"),
      }),
    ).rejects.toMatchObject({ status: 422 });

    // Non-admin operator Bob cannot attach Alice's company secret
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id }], {
        managementContext: makeBoardManagementContext(f.companyId, f.bobId, "operator"),
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Admin, creator Alice, and local_implicit board caller can attach Alice's company secret
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id }], {
        managementContext: makeBoardManagementContext(f.companyId, f.adminId, "admin"),
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id }], {
        managementContext: makeBoardManagementContext(f.companyId, f.aliceId, "operator"),
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id }], {
        actor: { actorType: "user", actorId: "local-board", actorSource: "local_implicit" },
      }),
    ).resolves.toBeUndefined();

    // System-managed and instance-scoped secrets rejected even for admins
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.systemOAuthSecret.id }], {
        managementContext: makeBoardManagementContext(f.companyId, f.adminId, "admin"),
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.instanceSecret.id }], {
        managementContext: makeBoardManagementContext(f.companyId, f.adminId, "admin"),
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Retained / same-request trusted secret IDs remain allowed
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.systemOAuthSecret.id }], {
        managementContext: makeBoardManagementContext(f.companyId, f.bobId, "operator"),
        existingSecretIds: [f.systemOAuthSecret.id],
      }),
    ).resolves.toBeUndefined();

    // Uppercase UUID input is normalized to match Postgres lowercase UUIDs
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id.toUpperCase() }], {
        managementContext: makeBoardManagementContext(f.companyId, f.aliceId, "operator"),
      }),
    ).resolves.toBeUndefined();

    // Fail-closed for non-board/non-agent/non-system plugin actors; internal/system calls allowed
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id }]),
    ).resolves.toBeUndefined();
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id }], {
        actor: { actorType: "plugin", actorId: "plugin-1" },
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id }], {
        actor: { actorType: "system", actorId: "system" },
      }),
    ).resolves.toBeUndefined();
  });

  it("enforces agent company-secret bindings and responsible-user ownership for personal secrets", async () => {
    const f = await seedFixture();
    const assertSecretRefs = createConnectionCredentialValidation(db);
    const agentCtxForAlice = makeAgentManagementContext(f.companyId, f.agentId, f.aliceId);

    // Ungranted company secret is blocked for agent
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id }], {
        managementContext: agentCtxForAlice,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Another user's personal secret (Bob's) is blocked for Alice's delegated agent
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.bobPersonalSecret.id }], {
        managementContext: agentCtxForAlice,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Responsible user's own personal secret (Alice's) is allowed for Alice's delegated agent
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.alicePersonalSecret.id }], {
        managementContext: agentCtxForAlice,
      }),
    ).resolves.toBeUndefined();

    // Once explicitly bound in company_secret_bindings, the agent can attach the company secret
    await db.insert(companySecretBindings).values({
      companyId: f.companyId,
      secretId: f.aliceCompanySecret.id,
      targetType: "agent",
      targetId: f.agentId,
      configPath: "adapterConfig.env.STRIPE_KEY",
    });
    await expect(
      assertSecretRefs(f.companyId, [{ secretId: f.aliceCompanySecret.id }], {
        managementContext: agentCtxForAlice,
      }),
    ).resolves.toBeUndefined();
  });
});

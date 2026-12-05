import { withPluginInteractionOrigin } from "../services/plugin-interaction-context.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  invites,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import { createHostClientHandlers } from "../../../packages/plugins/sdk/src/host-client-factory.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const pluginId = "plugin-record-id";

function createEventBusStub() {
  return {
    forPlugin() {
      return {
        emit: vi.fn(),
        subscribe: vi.fn(),
        clear: vi.fn(),
      };
    },
  } as any;
}

async function createCompany(db: ReturnType<typeof createDb>, prefix: string) {
  return db
    .insert(companies)
    .values({
      name: `${prefix} ${randomUUID()}`,
      issuePrefix: `${prefix}${randomUUID().slice(0, 6).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);
}

describeEmbeddedPostgres("plugin access and authorization host services", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-access-authz-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(principalPermissionGrants);
    await db.delete(invites);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("projects routing fields only for records visible to a company-scoped plugin", async () => {
    const company = await createCompany(db, "RTA");
    const other = await createCompany(db, "RTB");
    const [manager] = await db.insert(agents).values({
      companyId: company.id, name: "Manager", adapterType: "process",
    }).returning();
    const [member, foreign] = await db.insert(agents).values([
      { companyId: company.id, name: "Member", reportsTo: manager!.id, adapterType: "process" },
      { companyId: other.id, name: "Foreign member", adapterType: "process" },
    ]).returning();
    const [project, foreignProject] = await db.insert(projects).values([
      { companyId: company.id, name: "Project", leadAgentId: manager!.id },
      { companyId: other.id, name: "Foreign project" },
    ]).returning();
    const services = buildHostServices(db, pluginId, "routing-extension", createEventBusStub());
    const handlers = createHostClientHandlers({ pluginId, capabilities: ["agents.read", "projects.read"], services });
    const denied = createHostClientHandlers({ pluginId, capabilities: [], services });
    const context = { invocationScope: { companyId: company.id } };
    const memberParams = { companyId: company.id, agentId: member!.id };
    const projectParams = { companyId: company.id, projectId: project!.id };
    try {
      await expect(handlers["agents.getRoutingIdentity"](memberParams, context)).resolves.toEqual({
        id: member!.id, companyId: company.id, reportsTo: manager!.id,
      });
      await expect(handlers["agents.getRoutingIdentity"]({ ...memberParams, agentId: manager!.id }, context))
        .resolves.toEqual({ id: manager!.id, companyId: company.id, reportsTo: null });
      await expect(handlers["projects.getRoutingIdentity"](projectParams, context)).resolves.toEqual({
        id: project!.id, companyId: company.id, leadAgentId: manager!.id,
      });
      await expect(handlers["agents.getRoutingIdentity"]({ ...memberParams, agentId: foreign!.id }, context))
        .resolves.toBeNull();
      await expect(handlers["projects.getRoutingIdentity"]({ ...projectParams, projectId: foreignProject!.id }, context))
        .resolves.toBeNull();
      await expect(handlers["projects.getRoutingIdentity"]({ ...projectParams, companyId: other.id }, context))
        .rejects.toThrow("current invocation is scoped to company");
      await expect(handlers["agents.getRoutingIdentity"](memberParams)).rejects.toThrow("company context is required");
      await expect(denied["agents.getRoutingIdentity"](memberParams, context)).rejects.toThrow("agents.read");
      await expect(denied["projects.getRoutingIdentity"](projectParams, context)).rejects.toThrow("projects.read");
    } finally {
      services.dispose();
    }
  });

  it("keeps agent tool invocation origin when a plugin tries to invoke a protected peer", async () => {
    const company = await createCompany(db, "PIO");
    const [sender, recipient] = await db.insert(agents).values([
      { companyId: company.id, name: "Sender", adapterType: "process" },
      { companyId: company.id, name: "Protected", adapterType: "process", permissions: { interactions: { canReceiveAssignmentsFromAgents: false } } },
    ]).returning();
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());
    try {
      await expect(withPluginInteractionOrigin({ companyId: company.id, agentId: sender!.id, runId: randomUUID() }, () =>
        services.agents.invoke({ companyId: company.id, agentId: recipient!.id, prompt: "Start work" })))
        .rejects.toMatchObject({ status: 403, details: { permission: "canReceiveAssignmentsFromAgents", actorAgentId: sender!.id } });
      expect(await db.select().from(agentWakeupRequests)).toEqual([]);
    } finally { services.dispose(); }
  });

  it("rejects grant writes for principals outside the requested company", async () => {
    const targetCompany = await createCompany(db, "PAX");
    const otherCompany = await createCompany(db, "PAY");
    const otherAgent = await db
      .insert(agents)
      .values({
        companyId: otherCompany.id,
        name: "Other agent",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        permissions: {},
      })
      .returning()
      .then((rows) => rows[0]!);
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    await expect(
      services.authorization.setGrants({
        companyId: targetCompany.id,
        principalType: "agent",
        principalId: otherAgent.id,
        grants: [{ permissionKey: "tasks:assign" }],
      }),
    ).rejects.toThrow("Agent not found");

    const rows = await db.select().from(principalPermissionGrants);
    expect(rows).toEqual([]);
    services.dispose();
  });

  it("redacts invite token hashes and sensitive defaults from plugin invite reads", async () => {
    const company = await createCompany(db, "PAZ");
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const created = await services.access.createInvite({
      companyId: company.id,
      allowedJoinTypes: "human",
      defaultsPayload: {
        human: { role: "operator", apiKey: "secret-value" },
        secret: "top-secret",
      },
    });

    expect(created.token).toMatch(/^pcp_invite_/);
    expect("tokenHash" in created).toBe(false);
    expect(created.defaultsPayload).toMatchObject({
      human: { role: "operator", apiKey: "***REDACTED***" },
      secret: "***REDACTED***",
    });

    const listed = await services.access.listInvites({ companyId: company.id });
    expect(listed.invites).toHaveLength(1);
    expect("token" in listed.invites[0]!).toBe(false);
    expect("tokenHash" in listed.invites[0]!).toBe(false);
    services.dispose();
  });

  it("filters authorization audit entries by allow or deny decision details", async () => {
    const company = await createCompany(db, "PAU");
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());
    await db.insert(activityLog).values([
      {
        companyId: company.id,
        actorType: "agent",
        actorId: "agent-1",
        action: "authorization.assignment_preview",
        entityType: "issue",
        entityId: "issue-1",
        details: { decision: "allow", secret: "do-not-leak" },
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        companyId: company.id,
        actorType: "agent",
        actorId: "agent-1",
        action: "authorization.assignment_preview",
        entityType: "issue",
        entityId: "issue-2",
        details: { reason: "deny_scope" },
        createdAt: new Date("2026-01-03T00:00:00Z"),
      },
    ]);

    const [allowed, denied] = await Promise.all([
      services.authorization.searchAudit({
        companyId: company.id,
        action: "authorization.assignment_preview",
        decision: "allow",
        limit: 1,
      }),
      services.authorization.searchAudit({
        companyId: company.id,
        action: "authorization.assignment_preview",
        decision: "deny",
      }),
    ]);

    expect(allowed).toHaveLength(1);
    expect(allowed[0]!.entityId).toBe("issue-1");
    expect(allowed[0]!.details).toMatchObject({ decision: "allow", secret: "***REDACTED***" });
    expect(denied).toHaveLength(1);
    expect(denied[0]!.entityId).toBe("issue-2");
    services.dispose();
  });

  it("uses persisted agent policy for plugin assignment preview and explanation", async () => {
    const company = await createCompany(db, "PAP");
    const [actorAgent, targetAgent] = await db
      .insert(agents)
      .values([
        {
          companyId: company.id,
          name: "Actor agent",
          role: "engineer",
          adapterType: "process",
          adapterConfig: {},
          permissions: {},
        },
        {
          companyId: company.id,
          name: "Protected target",
          role: "engineer",
          adapterType: "process",
          adapterConfig: {},
          permissions: {},
        },
      ])
      .returning();
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "agent",
      principalId: actorAgent!.id,
      status: "active",
      membershipRole: "member",
    });

    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());
    const updatedPolicy = await services.authorization.updatePolicy({
      companyId: company.id,
      resourceType: "agent",
      resourceId: targetAgent!.id,
      policy: {
        assignmentPolicy: {
          mode: "protected",
        },
        protectedAgent: {
          blockAssignment: true,
          blockReason: "Protected assignment",
        },
        managedBy: "permissions-extension",
      },
    });
    const input = {
      companyId: company.id,
      actor: {
        type: "agent" as const,
        agentId: actorAgent!.id,
        companyId: company.id,
        source: "agent_key" as const,
      },
      target: { assigneeAgentId: targetAgent!.id },
    };
    const [policy, preview, explanation] = await Promise.all([
      Promise.resolve(updatedPolicy),
      services.authorization.previewAssignment(input),
      services.authorization.explainAssignment(input),
    ]);

    expect(policy.policy).toMatchObject({
      protectedAgent: { blockAssignment: true },
    });
    expect(preview).toMatchObject({
      allowed: false,
      reason: "deny_policy_restricted",
    });
    expect(preview.explanation).toContain("assignment is blocked");
    expect(preview.explanation).toContain("company administrator");
    expect(preview.explanation).not.toContain("approval");
    expect(explanation).toMatchObject(preview);

    const injectedBoardPreview = await services.authorization.previewAssignment({
      companyId: company.id,
      actor: {
        type: "board",
        userId: "operator",
        companyIds: [company.id],
        source: "local_implicit",
        isInstanceAdmin: true,
      } as any,
      target: { assigneeAgentId: targetAgent!.id },
    });
    expect(injectedBoardPreview).toMatchObject({
      allowed: false,
      reason: "deny_policy_restricted",
    });
    services.dispose();
  });

  it("sanitizes plugin authorization policy updates and records audit activity", async () => {
    const company = await createCompany(db, "PAS");
    const targetAgent = await db
      .insert(agents)
      .values({
        companyId: company.id,
        name: "Policy target",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        permissions: {},
      })
      .returning()
      .then((rows) => rows[0]!);
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const updatedPolicy = await services.authorization.updatePolicy({
      companyId: company.id,
      resourceType: "agent",
      resourceId: targetAgent.id,
      policy: {
        assignmentPolicy: { mode: "protected" },
        apiKey: "sk-test-secret",
        nested: {
          authorization: "Bearer should-not-persist",
          safeLabel: "kept",
        },
      },
    });

    expect(updatedPolicy.policy).toMatchObject({
      assignmentPolicy: { mode: "protected" },
      apiKey: "***REDACTED***",
      nested: {
        authorization: "***REDACTED***",
        safeLabel: "kept",
      },
    });

    const rows = await db.select().from(activityLog);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: company.id,
      actorType: "plugin",
      actorId: pluginId,
      action: "authorization.policy_updated_by_plugin",
      entityType: "agent",
      entityId: targetAgent.id,
    });
    expect(rows[0]!.details).toMatchObject({
      hasPolicy: true,
      sourcePluginId: pluginId,
      sourcePluginKey: "permissions-extension",
    });
    expect(JSON.stringify(rows[0]!.details)).not.toContain("sk-test-secret");
    expect(JSON.stringify(rows[0]!.details)).not.toContain("should-not-persist");
    services.dispose();
  });
});

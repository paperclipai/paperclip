import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  companySecrets,
  connectionGrants,
  createDb,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
  projects,
  toolAccessAuditEvents,
  toolActionRequests,
  toolApplications,
  toolCatalogEntries,
  toolCallEvents,
  toolConnectionInstalls,
  toolConnections,
  toolInvocations,
  toolMcpGateways,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  toolRateLimitCounters,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { toolAccessPolicyService } from "../services/tool-access-policy.js";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService, ToolGatewayHttpError } from "../services/tool-gateway.js";
import { canonicalToolArguments, signToolArguments } from "../services/tool-content-guards.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { errorHandler } from "../middleware/index.js";
import { NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS, newStandardAgentGrantScope } from "../lib/agent-permissions.js";

import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TOOL_POLICY_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function legacySideEffectKey(invocation: typeof toolInvocations.$inferSelect, argumentsHash: string) {
  const scope = { companyId: invocation.companyId, runId: invocation.runId, issueId: invocation.issueId,
    applicationId: invocation.applicationId, connectionId: invocation.connectionId,
    catalogEntryId: invocation.catalogEntryId, toolName: invocation.toolName, argumentsHash };
  return `side_effect:${createHash("sha256").update(JSON.stringify(Object.fromEntries(
    Object.entries(scope).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
  ))).digest("hex")}`;
}

async function createCompany(db: ReturnType<typeof createDb>) {
  return db.insert(companies).values({
    name: `Tool Access ${randomUUID()}`,
    issuePrefix: `TA${randomUUID().slice(0, 6).toUpperCase()}`,
  }).returning().then((rows) => rows[0]!);
}

async function createAgent(
  db: ReturnType<typeof createDb>,
  companyId: string,
  permissions: Record<string, unknown> = {},
) {
  return db.insert(agents).values({
    companyId,
    name: `Agent ${randomUUID()}`,
    role: "engineer",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    permissions,
  }).returning().then((rows) => rows[0]!);
}

async function createRun(
  db: ReturnType<typeof createDb>,
  companyId: string,
  agentId: string,
  contextSnapshot: Record<string, unknown> = {},
) {
  return db.insert(heartbeatRuns).values({
    companyId,
    agentId,
    invocationSource: "assignment",
    status: "running",
    contextSnapshot,
  }).returning().then((rows) => rows[0]!);
}

async function createIssue(db: ReturnType<typeof createDb>, companyId: string, title = "Tool issue") {
  return db.insert(issues).values({
    companyId,
    title: `${title} ${randomUUID()}`,
    status: "in_progress",
  }).returning().then((rows) => rows[0]!);
}

async function createTool(
  db: ReturnType<typeof createDb>,
  companyId: string,
  options?: {
    toolName?: string;
    riskLevel?: "low" | "medium" | "high" | "critical" | "read" | "write" | "destructive";
  },
) {
  const application = await db.insert(toolApplications).values({
    companyId,
    applicationKey: `fixture-${randomUUID()}`,
    name: `Fixture ${randomUUID()}`,
    type: "mcp_http",
    status: "active",
  }).returning().then((rows) => rows[0]!);
  const connection = await db.insert(toolConnections).values({
    companyId,
    applicationId: application.id,
    name: `Connection ${randomUUID()}`,
    uid: `test/${randomUUID()}`,
    transport: "mcp_remote",
    status: "active",
    enabled: true,
    config: { url: "https://example.invalid/mcp" },
  }).returning().then((rows) => rows[0]!);
  const toolName = options?.toolName ?? "send_email";
  const catalogEntry = await db.insert(toolCatalogEntries).values({
    companyId,
    applicationId: application.id,
    connectionId: connection.id,
    name: toolName,
    toolName,
    riskLevel: options?.riskLevel ?? "write",
    versionHash: randomUUID(),
    schemaHash: randomUUID(),
  }).returning().then((rows) => rows[0]!);
  return { application, connection, catalogEntry };
}

async function createApprovedToolAction(input: {
  db: ReturnType<typeof createDb>;
  companyId: string;
  agentId: string;
  connectionId: string;
  catalogEntryId: string;
  issueId?: string | null;
  argumentsValue: Record<string, unknown>;
  status?: "approved" | "executed";
}) {
  const svc = toolAccessPolicyService(input.db);
  const decisionInput = {
    companyId: input.companyId,
    actor: { actorType: "agent" as const, actorId: input.agentId, agentId: input.agentId },
    runContext: { issueId: input.issueId ?? null },
    request: {
      connectionId: input.connectionId,
      catalogEntryId: input.catalogEntryId,
      toolName: "send_email",
      arguments: input.argumentsValue,
    },
  };
  const decision = await svc.decide(decisionInput);
  const recorded = await svc.recordInvocation(decisionInput, decision);
  if (!recorded.actionRequest) throw new Error("Expected approval-required action request");
  const [updated] = await input.db
    .update(toolActionRequests)
    .set({
      status: input.status ?? "approved",
      resolvedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(toolActionRequests.id, recorded.actionRequest.id))
    .returning();
  return { decisionInput, invocation: recorded.invocation, actionRequest: updated };
}

type IdRef = { id: string };

function sendEmailGrantRow(company: IdRef, agent: IdRef): typeof principalPermissionGrants.$inferInsert {
  return {
    companyId: company.id,
    principalType: "agent",
    principalId: agent.id,
    permissionKey: "tools:use",
    scope: { toolName: "send_email" },
  };
}

function agentProfileBindingRow(company: IdRef, profile: IdRef, agent: IdRef): typeof toolProfileBindings.$inferInsert {
  return {
    companyId: company.id,
    profileId: profile.id,
    targetType: "agent",
    targetId: agent.id,
  };
}

function sendEmailDecisionInput(company: IdRef, agent: IdRef, connection: IdRef, catalogEntry: IdRef): Parameters<ReturnType<typeof toolAccessPolicyService>["decide"]>[0] {
  return {
    companyId: company.id,
    actor: { actorType: "agent", actorId: agent.id, agentId: agent.id },
    request: { connectionId: connection.id, catalogEntryId: catalogEntry.id, toolName: "send_email" },
  };
}

function reviewSendPolicyRow(company: IdRef, name: string): typeof toolPolicies.$inferInsert {
  return {
    companyId: company.id,
    name: name,
    policyType: "require_approval",
    selectors: { toolName: "send_email" },
  };
}

function executedActionInput(db: ReturnType<typeof createDb>, company: IdRef, agent: IdRef, connection: IdRef, catalogEntry: IdRef, args: Record<string, unknown>): Parameters<typeof createApprovedToolAction>[0] {
  return {
    db,
    companyId: company.id,
    agentId: agent.id,
    connectionId: connection.id,
    catalogEntryId: catalogEntry.id,
    argumentsValue: args,
    status: "executed",
  };
}

describeEmbeddedPostgres("tool access policy service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (externalDatabaseUrl) db = createDb(externalDatabaseUrl);
    else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-tool-access-policy-");
      db = createDb(tempDb.connectionString);
    }
  }, 20_000);

  afterEach(async () => {
    await db.delete(toolRateLimitCounters);
    await db.delete(toolActionRequests);
    await db.delete(toolInvocations);
    await db.delete(toolCallEvents);
    await db.delete(toolAccessAuditEvents);
    await db.delete(toolPolicies);
    await db.delete(toolProfileEntries);
    await db.delete(toolProfileBindings);
    await db.delete(toolMcpGateways);
    await db.delete(toolProfiles);
    await db.delete(toolCatalogEntries);
    await db.delete(toolConnectionInstalls);
    await db.delete(connectionGrants);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(companySecrets);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("denies direct execution without an effective profile or grant", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);

    const result = await toolAccessPolicyService(db).decide(sendEmailDecisionInput(company, agent, connection, catalogEntry));

    expect(result).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_default",
    });
  });

  it("allows calls through an effective agent profile", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const profile = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `profile-${randomUUID()}`,
      name: "Write tools",
      defaultAction: "deny",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values(agentProfileBindingRow(company, profile, agent));
    await db.insert(toolProfileEntries).values({
      companyId: company.id,
      profileId: profile.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "send_email",
    });

    const result = await toolAccessPolicyService(db).decide(sendEmailDecisionInput(company, agent, connection, catalogEntry));

    expect(result).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_profile",
      effectiveProfileIds: [profile.id],
    });
  });

  it("uses issue-scoped profiles ahead of company defaults", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const issue = await createIssue(db, company.id, "Scoped deny");

    const [companyProfile, issueProfile] = await db.insert(toolProfiles).values([
      {
        companyId: company.id,
        profileKey: `company-allow-${randomUUID()}`,
        name: "Company allow",
        defaultAction: "deny",
      },
      {
        companyId: company.id,
        profileKey: `issue-deny-${randomUUID()}`,
        name: "Issue deny",
        defaultAction: "deny",
      },
    ]).returning();
    await db.insert(toolProfileBindings).values([
      {
        companyId: company.id,
        profileId: companyProfile!.id,
        targetType: "company",
        targetId: company.id,
      },
      {
        companyId: company.id,
        profileId: issueProfile!.id,
        targetType: "issue",
        targetId: issue.id,
      },
    ]);
    await db.insert(toolProfileEntries).values({
      companyId: company.id,
      profileId: companyProfile!.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "send_email",
    });

    const result = await toolAccessPolicyService(db).decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agent.id, agentId: agent.id },
      runContext: { issueId: issue.id },
      request: { connectionId: connection.id, catalogEntryId: catalogEntry.id, toolName: "send_email" },
    });

    expect(result).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_default",
      effectiveProfileIds: [issueProfile!.id],
    });
  });

  it("uses agent-scoped profiles ahead of project defaults", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const project = await db.insert(projects).values({
      companyId: company.id,
      name: `Project ${randomUUID()}`,
    }).returning().then((rows) => rows[0]!);

    const [projectProfile, agentProfile] = await db.insert(toolProfiles).values([
      {
        companyId: company.id,
        profileKey: `project-allow-${randomUUID()}`,
        name: "Project allow",
        defaultAction: "deny",
      },
      {
        companyId: company.id,
        profileKey: `agent-deny-${randomUUID()}`,
        name: "Agent deny",
        defaultAction: "deny",
      },
    ]).returning();
    await db.insert(toolProfileBindings).values([
      {
        companyId: company.id,
        profileId: projectProfile!.id,
        targetType: "project",
        targetId: project.id,
      },
      {
        companyId: company.id,
        profileId: agentProfile!.id,
        targetType: "agent",
        targetId: agent.id,
      },
    ]);
    await db.insert(toolProfileEntries).values({
      companyId: company.id,
      profileId: projectProfile!.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "send_email",
    });

    const result = await toolAccessPolicyService(db).decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agent.id, agentId: agent.id },
      runContext: { projectId: project.id },
      request: { connectionId: connection.id, catalogEntryId: catalogEntry.id, toolName: "send_email" },
    });

    expect(result).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_default",
      effectiveProfileIds: [agentProfile!.id],
    });
  });

  it("uses issue-scoped allows ahead of broader company denies", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const issue = await createIssue(db, company.id, "Scoped allow");

    const [companyProfile, issueProfile] = await db.insert(toolProfiles).values([
      {
        companyId: company.id,
        profileKey: `company-deny-${randomUUID()}`,
        name: "Company deny",
        defaultAction: "deny",
      },
      {
        companyId: company.id,
        profileKey: `issue-allow-${randomUUID()}`,
        name: "Issue allow",
        defaultAction: "deny",
      },
    ]).returning();
    await db.insert(toolProfileBindings).values([
      {
        companyId: company.id,
        profileId: companyProfile!.id,
        targetType: "company",
        targetId: company.id,
      },
      {
        companyId: company.id,
        profileId: issueProfile!.id,
        targetType: "issue",
        targetId: issue.id,
      },
    ]);
    await db.insert(toolProfileEntries).values({
      companyId: company.id,
      profileId: issueProfile!.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "send_email",
    });

    const result = await toolAccessPolicyService(db).decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agent.id, agentId: agent.id },
      runContext: { issueId: issue.id },
      request: { connectionId: connection.id, catalogEntryId: catalogEntry.id, toolName: "send_email" },
    });

    expect(result).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_profile",
      effectiveProfileIds: [issueProfile!.id],
    });
  });

  it("denies calls through draft and archived profiles", async () => {
    const company = await createCompany(db);
    const draftAgent = await createAgent(db, company.id);
    const archivedAgent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const [draftProfile, archivedProfile] = await db.insert(toolProfiles).values([
      {
        companyId: company.id,
        profileKey: `draft-profile-${randomUUID()}`,
        name: "Draft write tools",
        status: "draft",
        defaultAction: "allow",
      },
      {
        companyId: company.id,
        profileKey: `archived-profile-${randomUUID()}`,
        name: "Archived write tools",
        status: "archived",
        defaultAction: "allow",
      },
    ]).returning();
    await db.insert(toolProfileBindings).values([
      {
        companyId: company.id,
        profileId: draftProfile!.id,
        targetType: "agent",
        targetId: draftAgent.id,
      },
      {
        companyId: company.id,
        profileId: archivedProfile!.id,
        targetType: "agent",
        targetId: archivedAgent.id,
      },
    ]);
    await db.insert(toolProfileEntries).values([
      {
        companyId: company.id,
        profileId: draftProfile!.id,
        selectorType: "tool_name",
        effect: "include",
        toolName: "send_email",
      },
      {
        companyId: company.id,
        profileId: archivedProfile!.id,
        selectorType: "tool_name",
        effect: "include",
        toolName: "send_email",
      },
    ]);

    for (const agent of [draftAgent, archivedAgent]) {
      const result = await toolAccessPolicyService(db).decide(sendEmailDecisionInput(company, agent, connection, catalogEntry));
      expect(result).toMatchObject({
        allowed: false,
        decision: "deny",
        reasonCode: "deny_default",
        effectiveProfileIds: [],
      });
    }
  });

  it("denies calls through disabled applications before explicit grants and allows them after reactivation", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { application, connection, catalogEntry } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    const input = {
      companyId: company.id,
      actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: { connectionId: connection.id, catalogEntryId: catalogEntry.id, toolName: "send_email" },
    };

    await expect(toolAccessPolicyService(db).decide(input)).resolves.toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_explicit_grant",
    });

    await db
      .update(toolApplications)
      .set({ status: "disabled", updatedAt: new Date() })
      .where(eq(toolApplications.id, application.id));
    await expect(toolAccessPolicyService(db).decide(input)).resolves.toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_disabled_application",
      explanation: "Application is disabled.",
    });

    await db
      .update(toolApplications)
      .set({ status: "active", updatedAt: new Date() })
      .where(eq(toolApplications.id, application.id));
    await expect(toolAccessPolicyService(db).decide(input)).resolves.toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_explicit_grant",
    });
  });

  it("manages generic tool policies without exposing trust rules", async () => {
    const company = await createCompany(db);
    const otherCompany = await createCompany(db);
    const svc = toolAccessPolicyService(db);
    const [trustRule] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Promoted trust rule",
      policyType: "trust_rule",
      selectors: { toolName: "send_email" },
      config: { trustRule: { hitCount: 0 } },
    }).returning();

    const created = await svc.createPolicy(company.id, {
      name: "Block destructive senders",
      description: "Block a dangerous tool family.",
      policyType: "block",
      priority: 10,
      enabled: true,
      selectors: { toolNames: ["send_email", "delete_email"] },
      conditions: null,
      config: null,
    }, { userId: "board-user" });

    expect(created).toMatchObject({
      companyId: company.id,
      name: "Block destructive senders",
      policyType: "block",
      priority: 10,
      createdByUserId: "board-user",
    });

    await expect(svc.createPolicy(company.id, {
      name: "Generic trust rule",
      description: null,
      policyType: "trust_rule",
      priority: 100,
      enabled: true,
      selectors: {},
      conditions: null,
      config: null,
    })).rejects.toMatchObject({ status: 422 });

    await expect(svc.updatePolicy({
      companyId: otherCompany.id,
      policyId: created.id,
      body: { enabled: false },
    })).rejects.toMatchObject({ status: 404 });

    const listed = await svc.listPolicies(company.id);
    expect(listed.map((policy) => policy.id)).toEqual([created.id]);

    const updated = await svc.updatePolicy({
      companyId: company.id,
      policyId: created.id,
      body: {
        name: "Require review for destructive senders",
        policyType: "require_approval",
        enabled: false,
        selectors: { toolName: "delete_email" },
      },
    });
    expect(updated).toMatchObject({
      id: created.id,
      name: "Require review for destructive senders",
      policyType: "require_approval",
      enabled: false,
      selectors: { toolName: "delete_email" },
    });

    const deleted = await svc.deletePolicy({ companyId: company.id, policyId: created.id });
    expect(deleted.id).toBe(created.id);
    await expect(svc.deletePolicy({ companyId: company.id, policyId: trustRule.id }))
      .rejects.toMatchObject({ status: 404 });
    expect(await svc.listPolicies(company.id)).toEqual([]);
    const remainingTrustRules = await svc.listTrustRules(company.id);
    expect(remainingTrustRules.map((policy) => policy.id)).toEqual([trustRule.id]);
  });

  it("returns 409 when a tool policy create or rename reuses an existing company policy name", async () => {
    const company = await createCompany(db);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "board-user",
        userName: "Board User",
        userEmail: null,
        isInstanceAdmin: true,
        source: "local_implicit",
      };
      next();
    });
    app.use("/api", toolAccessRoutes(db));
    app.use(errorHandler);
    const policyBody = (name: string) => ({
      name,
      description: "Require approval before outbound sends.",
      policyType: "require_approval",
      priority: 10,
      enabled: true,
      selectors: { toolNames: ["send_email"] },
      conditions: null,
      config: null,
    });

    const first = await request(app)
      .post(`/api/companies/${company.id}/tools/policies`)
      .send(policyBody("Require approval for outbound sends"))
      .expect(201);
    const duplicate = await request(app)
      .post(`/api/companies/${company.id}/tools/policies`)
      .send(policyBody("Require approval for outbound sends"));
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe("A tool policy with that name already exists");

    const second = await request(app)
      .post(`/api/companies/${company.id}/tools/policies`)
      .send(policyBody("Second outbound policy"))
      .expect(201);
    const rename = await request(app)
      .patch(`/api/companies/${company.id}/tools/policies/${second.body.id}`)
      .send({ name: "Require approval for outbound sends" });
    expect(rename.status).toBe(409);
    expect(rename.body.error).toBe("A tool policy with that name already exists");

    const rows = await db.select({ id: toolPolicies.id, name: toolPolicies.name })
      .from(toolPolicies)
      .where(eq(toolPolicies.companyId, company.id));
    expect(rows.map((row) => row.name).sort()).toEqual(["Require approval for outbound sends", "Second outbound policy"]);
    expect(rows.map((row) => row.id)).toContain(first.body.id);
  });

  it("treats glob-looking action-name selectors as exact names", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const profile = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `profile-${randomUUID()}`,
      name: "Write tools",
      defaultAction: "allow",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values(agentProfileBindingRow(company, profile, agent));
    const wildcardPolicy = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review wildcard-looking sends",
      policyType: "require_approval",
      priority: 10,
      selectors: { toolName: "*send*" },
    }).returning().then((rows) => rows[0]!);

    const input = {
      companyId: company.id,
      actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: { connectionId: connection.id, catalogEntryId: catalogEntry.id, toolName: "send_email" },
    };

    await expect(toolAccessPolicyService(db).decide(input)).resolves.toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_profile",
      effectiveProfileIds: [profile.id],
      matchedPolicyIds: [],
    });

    const exactPolicy = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review exact sends",
      policyType: "require_approval",
      priority: 5,
      selectors: { toolName: "send_email" },
    }).returning().then((rows) => rows[0]!);

    await expect(toolAccessPolicyService(db).decide(input)).resolves.toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
      effectiveProfileIds: [profile.id],
      matchedPolicyIds: [exactPolicy.id],
    });
    expect(wildcardPolicy.selectors).toEqual({ toolName: "*send*" });
  });

  it("matches tool name selectors against connected MCP upstream tool names", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const policy = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review upstream todo writes",
      policyType: "require_approval",
      priority: 10,
      selectors: { toolNames: ["todo.add"] },
    }).returning().then((rows) => rows[0]!);

    await expect(toolAccessPolicyService(db).decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agent.id, agentId: agent.id },
      request: {
        connectionId: connection.id,
        catalogEntryId: catalogEntry.id,
        toolName: "mcp.smoke-fixture:todo-add",
        upstreamToolName: "todo.add",
      },
    })).resolves.toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
      matchedPolicyIds: [policy.id],
    });
  });

  it("rejects agent-supplied run context that belongs to another agent", async () => {
    const company = await createCompany(db);
    const actorAgent = await createAgent(db, company.id);
    const otherAgent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    const run = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: otherAgent.id,
      invocationSource: "assignment",
      status: "running",
    }).returning().then((rows) => rows[0]!);

    const result = await toolAccessPolicyService(db).decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: actorAgent.id, agentId: actorAgent.id },
      runContext: { heartbeatRunId: run.id },
      request: { connectionId: connection.id, toolName: "send_email" },
    });

    expect(result).toMatchObject({
      allowed: false,
      reasonCode: "deny_run_context_mismatch",
    });
  });

  it("rejects agent-supplied issue context that differs from the stored heartbeat context", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const canonicalIssue = await createIssue(db, company.id, "Canonical");
    const escalatedIssue = await createIssue(db, company.id, "Escalated");
    const { connection } = await createTool(db, company.id);
    const run = await createRun(db, company.id, agent.id, { issueId: canonicalIssue.id });

    const result = await toolAccessPolicyService(db).decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agent.id, agentId: agent.id },
      runContext: { heartbeatRunId: run.id, issueId: escalatedIssue.id },
      request: { connectionId: connection.id, toolName: "send_email" },
    });

    expect(result).toMatchObject({
      allowed: false,
      reasonCode: "deny_run_context_mismatch",
    });
  });

  it("audits denied calls without storing secret argument values", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    const input = {
      companyId: company.id,
      actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: {
        connectionId: connection.id,
        toolName: "send_email",
        arguments: { to: "ops@example.com", apiKey: "sk-test-secret-value-123456" },
      },
    };

    const decision = await toolAccessPolicyService(db).decide(input);
    await toolAccessPolicyService(db).writeAudit(input, decision);
    const [legacyAudit] = await db.select().from(toolAccessAuditEvents);
    const [callEvent] = await db.select().from(toolCallEvents);
    const serialized = JSON.stringify({ legacy: legacyAudit.details, dedicated: callEvent });

    expect(decision.reasonCode).toBe("deny_default");
    expect(callEvent).toMatchObject({
      eventType: "policy_decision",
      outcome: "denied",
      reasonCode: "deny_default",
      decision: "deny",
      matchedPolicyIds: [],
      requestHash: expect.any(String),
    });
    expect(serialized).not.toContain("sk-test-secret-value");
    expect(serialized).toContain("[REDACTED]");
  });

  it("records approval-required invocations and action requests with matched policy IDs", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    const policy = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review writes",
      policyType: "require_approval",
      selectors: { toolName: "send_email" },
      description: "Writes require review.",
    }).returning().then((rows) => rows[0]!);
    const input = {
      companyId: company.id,
      actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: {
        connectionId: connection.id,
        toolName: "send_email",
        arguments: { to: "ops@example.com", body: "ship it" },
        sideEffecting: true,
      },
    };

    const decision = await toolAccessPolicyService(db).decide(input);
    const recorded = await toolAccessPolicyService(db).recordInvocation(input, decision);
    await toolAccessPolicyService(db).writeAudit(input, decision);
    const [callEvent] = await db.select().from(toolCallEvents);

    expect(decision).toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
      matchedPolicyIds: [policy.id],
    });
    expect(recorded.actionRequest).toMatchObject({
      invocationId: recorded.invocation.id,
      requestedByAgentId: agent.id,
      status: "pending",
    });
    expect(recorded.invocation).toMatchObject({
      approvalState: "pending",
      status: "awaiting_approval",
      matchedPolicyIds: [policy.id],
    });
    expect(callEvent).toMatchObject({
      eventType: "policy_decision",
      outcome: "pending",
      decision: "require_approval",
      matchedPolicyIds: [policy.id],
      requestSummary: expect.objectContaining({ summary: expect.any(String) }),
    });
  });

  it("replays side-effecting calls with the same idempotency key instead of creating a new invocation", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    const input = {
      companyId: company.id,
      actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: {
        connectionId: connection.id,
        toolName: "send_email",
        arguments: { to: "ops@example.com" },
        sideEffecting: true,
        idempotencyKey: "send-email-1",
      },
    };

    const decision = await toolAccessPolicyService(db).decide(input);
    const first = await toolAccessPolicyService(db).recordInvocation(input, decision);
    const replay = await toolAccessPolicyService(db).recordInvocation(input, decision);

    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.invocation.id).toBe(first.invocation.id);
  });

  async function writeAgainstRepeatedRunThenAgentLockers(runId: string, agentId: string, write: () => Promise<unknown>) {
    let writeSettled = false;
    let firstRunLocked!: () => void;
    const runLock = new Promise<void>(resolve => { firstRunLocked = resolve; });
    // Each competitor holds the run row, waits until the insert is blocked on
    // a row lock, and then asks for the agent row. Its longer deadlock_timeout
    // makes the insert the loser of any cycle, as in the production event.
    const competeOnce = (first: boolean) => db.transaction(async tx => {
      await tx.execute(sql`set local deadlock_timeout = '30s'`);
      const [self] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).for("update");
      if (first) firstRunLocked();
      await vi.waitFor(async () => {
        if (writeSettled) return;
        const [waiting] = await db.execute<{ count: number }>(sql`
          select count(*)::int as count from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and pid <> ${self!.pid}`);
        expect(waiting?.count).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 10 });
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
    });
    const competitors = (async () => {
      for (let round = 0; round < 8 && !writeSettled; round += 1) await competeOnce(round === 0);
    })();
    await runLock;

    const settled = write().then(() => null, (error: unknown) => error).finally(() => { writeSettled = true; });
    const [competition] = await Promise.allSettled([competitors, settled]);
    expect(competition.status).toBe("fulfilled");
    return settled;
  }

  async function runThenAgentFixture() {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const issue = await createIssue(db, company.id);
    const run = await createRun(db, company.id, agent.id, { issueId: issue.id });
    const { connection, catalogEntry } = await createTool(db, company.id, { toolName: "get_file_contents", riskLevel: "read" });
    await db.insert(principalPermissionGrants).values({ companyId: company.id, principalType: "agent",
      principalId: agent.id, permissionKey: "tools:use", scope: { toolName: "get_file_contents" } });
    const input = {
      companyId: company.id,
      actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      runContext: { heartbeatRunId: run.id, issueId: issue.id },
      request: { connectionId: connection.id, catalogEntryId: catalogEntry.id, toolName: "get_file_contents",
        arguments: { path: "src" }, idempotencyKey: `test-call:${randomUUID()}` },
    };
    const svc = toolAccessPolicyService(db);
    const decision = await svc.decide(input);
    expect(decision).toMatchObject({ allowed: true, decision: "allow" });
    return { company, agent, issue, run, input, svc, decision };
  }

  it("keeps a run's invocation insert from losing to repeated run-then-agent lockers", async () => {
    const { company, agent, issue, run, input, svc, decision } = await runThenAgentFixture();
    let recorded!: Awaited<ReturnType<typeof svc.recordInvocation>>;

    expect(await writeAgainstRepeatedRunThenAgentLockers(run.id, agent.id, async () => {
      recorded = await svc.recordInvocation(input, decision);
    })).toBeNull();
    expect(recorded).toMatchObject({ replayed: false, invocation: { runId: run.id, agentId: agent.id,
      issueId: issue.id, idempotencyKey: input.request.idempotencyKey, status: "authorized" } });
    const rows = await db.select({ id: toolInvocations.id }).from(toolInvocations)
      .where(eq(toolInvocations.companyId, company.id));
    expect(rows).toEqual([{ id: recorded.invocation.id }]);
  }, 60_000);

  it("keeps a run's policy-decision audit from losing to repeated run-then-agent lockers", async () => {
    const { company, agent, issue, run, input, svc, decision } = await runThenAgentFixture();
    let audited!: Awaited<ReturnType<typeof svc.writeAudit>>;

    expect(await writeAgainstRepeatedRunThenAgentLockers(run.id, agent.id, async () => {
      audited = await svc.writeAudit(input, decision);
    })).toBeNull();
    expect(audited.toolCallEvent).toMatchObject({ eventType: "policy_decision", decision: "allow",
      outcome: "success", runId: run.id, agentId: agent.id, issueId: issue.id,
      metadata: expect.objectContaining({ legacyAuditEventId: audited.legacyAuditEvent.id }) });
    const events = await db.select({ id: toolCallEvents.id }).from(toolCallEvents)
      .where(eq(toolCallEvents.companyId, company.id));
    expect(events).toEqual([{ id: audited.toolCallEvent.id }]);
    const legacyAudits = await db.select({ id: toolAccessAuditEvents.id }).from(toolAccessAuditEvents)
      .where(eq(toolAccessAuditEvents.companyId, company.id));
    expect(legacyAudits).toEqual([{ id: audited.legacyAuditEvent.id }]);
  }, 60_000);

  it("derives a canonical idempotency key for side-effecting calls without caller-supplied keys", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    const input = {
      companyId: company.id,
      actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: {
        connectionId: connection.id,
        toolName: "send_email",
        arguments: { to: "ops@example.com", body: "only once" },
        sideEffecting: true,
      },
    };

    const decision = await toolAccessPolicyService(db).decide(input);
    const first = await toolAccessPolicyService(db).recordInvocation(input, decision);
    const replay = await toolAccessPolicyService(db).recordInvocation(input, decision);

    expect(first.replayed).toBe(false);
    expect(first.invocation.idempotencyKey).toMatch(/^side_effect:v2:/);
    expect(replay.replayed).toBe(true);
    expect(replay.invocation.id).toBe(first.invocation.id);
  });

  it.each([
    [{ password: "old-value" }, { password: "new-value" }],
    [{ body: `${"x".repeat(500)}old` }, { body: `${"x".repeat(500)}new` }],
    [{ items: [...Array.from({ length: 50 }, (_, index) => index), "old"] }, { items: [...Array.from({ length: 50 }, (_, index) => index), "new"] }],
  ])("blocks unverifiable legacy default-key writes until an explicit new operation is requested (%#)", async (original, replacement) => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    const svc = toolAccessPolicyService(db, { toolActionSigningSecret: "legacy-identity-fixture-key" });
    const input = { companyId: company.id, actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: { connectionId: connection.id, toolName: "send_email", arguments: original, sideEffecting: true } };
    const decision = await svc.decide(input);
    const first = await svc.recordInvocation(input, decision);
    const oldHash = first.invocation.argumentsSummary!.sha256!;
    await db.update(toolInvocations).set({ argumentsHash: oldHash,
      idempotencyKey: legacySideEffectKey(first.invocation, oldHash), status: "succeeded" })
      .where(eq(toolInvocations.id, first.invocation.id));
    // A complete new request can equal the old shortened preview verbatim.
    // That must not bypass the legacy verifier through the current-key lookup.
    const previewArguments = JSON.parse(first.invocation.argumentsSummary!.summary);
    for (const args of [original, replacement, previewArguments]) {
      await expect(svc.recordInvocation({ ...input, request: { ...input.request, arguments: args } }, decision))
        .rejects.toMatchObject({ status: 409, details: {
          reasonCode: "legacy_tool_idempotency_unverifiable", invocationId: first.invocation.id,
        } });
    }
    expect(await db.select().from(toolInvocations)).toHaveLength(1);
    const explicit = await svc.recordInvocation({ ...input, request: { ...input.request, arguments: replacement,
      idempotencyKey: "intentional-new-operation" } }, decision);
    expect(explicit.replayed).toBe(false);
    expect(explicit.invocation.id).not.toBe(first.invocation.id);
  });

  it.each(["preview", "complete"])("replays a legacy default-key result when its %s identity proves an exact match", async (identityKind) => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    const svc = toolAccessPolicyService(db, { toolActionSigningSecret: "legacy-identity-fixture-key" });
    // Historical sorting was ordinal; the new canonical serializer uses locale order.
    const input = { companyId: company.id, actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: { connectionId: connection.id, toolName: "send_email", arguments: identityKind === "preview"
        ? { Z: "last", a: "first" } : { password: "saved-secret" }, sideEffecting: true } };
    const decision = await svc.decide(input);
    const first = await svc.recordInvocation(input, decision);
    expect(first.invocation.argumentsHash).not.toBe(first.invocation.argumentsSummary!.sha256);
    const oldHash = identityKind === "preview" ? first.invocation.argumentsSummary!.sha256! : first.invocation.argumentsHash!;
    const resultSummary = { summary: "saved result" };
    await db.update(toolInvocations).set({ argumentsHash: oldHash, resultSummary,
      idempotencyKey: legacySideEffectKey(first.invocation, oldHash), status: "succeeded" })
      .where(eq(toolInvocations.id, first.invocation.id));
    expect(await svc.recordInvocation(input, decision)).toMatchObject({ replayed: true,
      invocation: { id: first.invocation.id, resultSummary } });
    expect(await db.select().from(toolInvocations)).toHaveLength(1);
  });

  it("uses authenticated legacy arguments to distinguish an exact retry from a new secret operation", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    const signingSecret = "legacy-identity-fixture-key";
    const svc = toolAccessPolicyService(db, { toolActionSigningSecret: signingSecret });
    const input = { companyId: company.id, actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: { connectionId: connection.id, toolName: "send_email", arguments: { password: "old-value" }, sideEffecting: true } };
    const decision = await svc.decide(input);
    const first = await svc.recordInvocation(input, decision);
    const oldHash = first.invocation.argumentsSummary!.sha256!;
    await db.update(toolInvocations).set({ argumentsHash: oldHash,
      idempotencyKey: legacySideEffectKey(first.invocation, oldHash), status: "succeeded" })
      .where(eq(toolInvocations.id, first.invocation.id));
    await db.insert(toolActionRequests).values({ companyId: company.id, invocationId: first.invocation.id,
      status: "executed", canonicalArgumentsHash: oldHash, canonicalArgumentsSummary: first.invocation.argumentsSummary!, signedArguments: signToolArguments({
        invocationId: first.invocation.id, toolName: "send_email", canonicalArguments: canonicalToolArguments(input.request.arguments), signingSecret,
      }) });
    expect(await svc.recordInvocation(input, decision)).toMatchObject({ replayed: true, invocation: { id: first.invocation.id } });
    const replacement = await svc.recordInvocation({ ...input, request: { ...input.request, arguments: { password: "new-value" } } }, decision);
    expect(replacement.replayed).toBe(false);
    expect(await db.select().from(toolInvocations)).toHaveLength(2);
  });

  it("separates no-run default keys by actor and never exposes another actor's legacy result", async () => {
    const company = await createCompany(db);
    const firstAgent = await createAgent(db, company.id);
    const secondAgent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values([sendEmailGrantRow(company, firstAgent), sendEmailGrantRow(company, secondAgent)]);
    const svc = toolAccessPolicyService(db);
    const input = { companyId: company.id, actor: { actorType: "agent" as const, actorId: firstAgent.id, agentId: firstAgent.id },
      request: { connectionId: connection.id, toolName: "send_email", arguments: { body: "same request" }, sideEffecting: true } };
    const secondInput = { ...input, actor: { actorType: "agent" as const, actorId: secondAgent.id, agentId: secondAgent.id } };
    const first = await svc.recordInvocation(input, await svc.decide(input));
    const second = await svc.recordInvocation(secondInput, await svc.decide(secondInput));
    expect(second.replayed).toBe(false);
    expect(second.invocation.idempotencyKey).not.toBe(first.invocation.idempotencyKey);
    const oldHash = first.invocation.argumentsSummary!.sha256!;
    await db.update(toolInvocations).set({ argumentsHash: oldHash, resultSummary: { summary: "first actor's result" },
      idempotencyKey: legacySideEffectKey(first.invocation, oldHash), status: "succeeded" })
      .where(eq(toolInvocations.id, first.invocation.id));
    await db.delete(toolInvocations).where(eq(toolInvocations.id, second.invocation.id));
    const error = await svc.recordInvocation(secondInput, await svc.decide(secondInput)).then(() => null, failure => failure);
    expect(error).toMatchObject({ status: 409 });
    expect(error.details).toEqual({ reasonCode: "legacy_tool_idempotency_unverifiable" });
    expect(JSON.stringify(error)).not.toContain(first.invocation.id);
    expect(await db.select().from(toolInvocations)).toHaveLength(1);
  });

  it("enforces rate-limit policies before explicit grants", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "One send per minute",
      policyType: "rate_limit",
      selectors: { toolName: "send_email" },
      config: { limit: 1, windowSeconds: 60, keyBy: ["agent", "tool"] },
    });
    const input = {
      companyId: company.id,
      actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: { connectionId: connection.id, toolName: "send_email" },
      consumeRateLimit: true,
    };

    const first = await toolAccessPolicyService(db).decide(input);
    const second = await toolAccessPolicyService(db).decide(input);

    expect(first.allowed).toBe(true);
    expect(second).toMatchObject({
      allowed: false,
      decision: "rate_limited",
      reasonCode: "rate_limited",
    });
  });

  it("atomically consumes the final rate-limit slot", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "One concurrent send per minute",
      policyType: "rate_limit",
      selectors: { toolName: "send_email" },
      config: { limit: 1, windowSeconds: 60, keyBy: ["agent", "tool"] },
    });
    const input = {
      companyId: company.id,
      actor: { actorType: "agent" as const, actorId: agent.id, agentId: agent.id },
      request: { connectionId: connection.id, toolName: "send_email" },
      consumeRateLimit: true,
    };

    const decisions = await Promise.all([
      toolAccessPolicyService(db).decide(input),
      toolAccessPolicyService(db).decide(input),
    ]);

    expect(decisions.filter((decision) => decision.allowed)).toHaveLength(1);
    expect(decisions.filter((decision) => decision.reasonCode === "rate_limited")).toHaveLength(1);
  });

  async function admittedRateLimitedInvocation(limit = 1) {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const issue = await createIssue(db, company.id);
    const run = await createRun(db, company.id, agent.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const [profile] = await db.insert(toolProfiles).values({ companyId: company.id,
      profileKey: "admitted-gateway", name: "Admitted gateway", defaultAction: "deny" }).returning();
    const [gateway] = await db.insert(toolMcpGateways).values({ companyId: company.id,
      name: "Admitted gateway", slug: "admitted-gateway", profileId: profile.id }).returning();
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    const [ratePolicy] = await db.insert(toolPolicies).values({ companyId: company.id, name: "One admitted send",
      policyType: "rate_limit", selectors: { toolName: "send_email" }, priority: 1,
      config: { limit, windowSeconds: 3600, keyBy: ["agent", "tool"] } }).returning();
    const input = { ...sendEmailDecisionInput(company, agent, connection, catalogEntry),
      runContext: { heartbeatRunId: run.id, issueId: issue.id, gatewayId: gateway.id }, consumeRateLimit: true,
      request: { connectionId: connection.id, catalogEntryId: catalogEntry.id, toolName: "send_email", arguments: { to: "recipient@example.test" } } };
    const svc = toolAccessPolicyService(db);
    const initial = await svc.decide(input);
    expect(initial.allowed).toBe(true);
    const { invocation } = await svc.recordInvocation(input, initial);
    expect(invocation.gatewayId).toBe(gateway.id);
    await db.update(toolInvocations).set({ status: "executing" }).where(eq(toolInvocations.id, invocation.id));
    return { company, agent, input: { ...input, consumeRateLimit: false }, invocation, ratePolicy, svc };
  }

  it.each(["allow", "approved"] as const)("retains the consumed final rate-limit slot for the same executing %s invocation", async authorization => {
    const { input, invocation, ratePolicy, svc } = await admittedRateLimitedInvocation();
    if (authorization === "approved") await db.update(toolInvocations).set({ policyDecision: "require_approval", approvalState: "approved" })
      .where(eq(toolInvocations.id, invocation.id));
    expect(await svc.decide(input)).toMatchObject({ decision: "rate_limited" });
    expect(invocation.policyExplanation?.consumedRateAdmissions).toEqual([
      { policyId: ratePolicy.id, versionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        bucketKey: `${ratePolicy.id}:agent:${input.actor.agentId}|tool:send_email` },
    ]);
    const counters = await db.select().from(toolRateLimitCounters);
    expect(await svc.decide(input, { admittedInvocationId: invocation.id })).toMatchObject({ allowed: true });
    expect(await svc.decide(input, { admittedInvocationId: invocation.id })).toMatchObject({ allowed: true });
    expect(await db.select().from(toolRateLimitCounters)).toEqual(counters);
    expect((await db.select().from(toolRateLimitCounters))[0].remaining).toBe(0);
    // A fresh invocation cannot borrow another invocation's already-spent slot.
    // Execution revalidation retains its own durable admission.
    expect(await svc.decide(input, { admittedInvocationId: randomUUID() })).toMatchObject({ decision: "rate_limited" });
    expect(await svc.admitInvocation(input, invocation.id)).toMatchObject({ allowed: true });
    expect(await db.select().from(toolRateLimitCounters)).toEqual(counters);
  });

  it("atomically charges a new rule once across concurrent retries of the same invocation", async () => {
    const { company, input, invocation, svc } = await admittedRateLimitedInvocation();
    const added = await svc.createPolicy(company.id, { name: "New admission", policyType: "rate_limit", enabled: true, priority: 0,
      selectors: { toolName: "send_email" }, config: { limit: 1, windowSeconds: 3600, keyBy: ["agent", "tool"] } });
    const oldCounters = await db.select().from(toolRateLimitCounters);
    expect(await svc.decide(input, { admittedInvocationId: invocation.id })).toMatchObject({ allowed: true });
    expect(await db.select().from(toolRateLimitCounters)).toEqual(oldCounters);
    const results = await Promise.all(Array.from({ length: 4 }, () => svc.admitInvocation(input, invocation.id)));
    expect(results.every(result => result.allowed)).toBe(true);
    expect(await db.select().from(toolRateLimitCounters).where(eq(toolRateLimitCounters.policyId, added.id)))
      .toMatchObject([{ limit: 1, remaining: 0 }]);
    const [saved] = await db.select().from(toolInvocations).where(eq(toolInvocations.id, invocation.id));
    expect(saved.policyExplanation?.consumedRateAdmissions).toHaveLength(2);
    const { consumedRateAdmissions: oldAdmissions, ...oldExplanation } = invocation.policyExplanation!;
    expect(saved.policyExplanation).toMatchObject(oldExplanation);
    expect(saved.policyExplanation?.consumedRateAdmissions).toEqual(expect.arrayContaining(oldAdmissions as unknown[]));
  });

  it("allows only one of two admitted invocations to spend a newly added final slot", async () => {
    const { company, input, invocation, svc } = await admittedRateLimitedInvocation(2);
    const initial = await svc.decide({ ...input, consumeRateLimit: true });
    expect(initial.allowed).toBe(true);
    const { invocation: second } = await svc.recordInvocation(input, initial);
    await db.update(toolInvocations).set({ status: "executing" }).where(eq(toolInvocations.id, second.id));
    const added = await svc.createPolicy(company.id, { name: "One competing slot", policyType: "rate_limit", enabled: true, priority: 0,
      selectors: { toolName: "send_email" }, config: { limit: 1, windowSeconds: 3600, keyBy: ["agent", "tool"] } });
    const results = await Promise.all([invocation.id, second.id].map(id => svc.admitInvocation(input, id)));
    expect(results.filter(result => result.allowed)).toHaveLength(1);
    expect(results.filter(result => result.decision === "rate_limited")).toHaveLength(1);
    expect(await db.select().from(toolRateLimitCounters).where(eq(toolRateLimitCounters.policyId, added.id)))
      .toMatchObject([{ limit: 1, remaining: 0 }]);
  });

  it("rolls back new rate charges when a later policy rejects the invocation", async () => {
    const { company, input, invocation, svc } = await admittedRateLimitedInvocation();
    await svc.createPolicy(company.id, { name: "Before rejection", policyType: "rate_limit", enabled: true, priority: 0,
      selectors: { toolName: "send_email" }, config: { limit: 1, windowSeconds: 3600, keyBy: ["agent", "tool"] } });
    await svc.createPolicy(company.id, { name: "Later rejection", policyType: "block", enabled: true, priority: 10,
      selectors: { toolName: "send_email" } });
    const counters = await db.select().from(toolRateLimitCounters);
    expect(await svc.admitInvocation(input, invocation.id)).toMatchObject({ decision: "deny" });
    expect(await db.select().from(toolRateLimitCounters)).toEqual(counters);
    expect((await db.select().from(toolInvocations).where(eq(toolInvocations.id, invocation.id)))[0].policyExplanation)
      .toEqual(invocation.policyExplanation);
  });

  it("rolls back rate charges when saving the admission receipt fails and admits a retry once", async () => {
    const { company, input, invocation, svc } = await admittedRateLimitedInvocation();
    const added = await svc.createPolicy(company.id, { name: "Receipt failure", policyType: "rate_limit", enabled: true, priority: 0,
      selectors: { toolName: "send_email" }, config: { limit: 1, windowSeconds: 3600, keyBy: ["agent", "tool"] } });
    await db.execute(sql`create function sleep_admission_fail() returns trigger language plpgsql as $$ begin
      raise exception 'receipt write unavailable'; end $$`);
    await db.execute(sql`create trigger sleep_admission_fail before update of policy_explanation on tool_invocations
      for each row execute function sleep_admission_fail()`);
    try {
      await expect(svc.admitInvocation(input, invocation.id)).rejects.toThrow();
      expect(await db.select().from(toolRateLimitCounters).where(eq(toolRateLimitCounters.policyId, added.id))).toEqual([]);
      expect((await db.select().from(toolInvocations).where(eq(toolInvocations.id, invocation.id)))[0].policyExplanation)
        .toEqual(invocation.policyExplanation);
    } finally {
      await db.execute(sql`drop trigger sleep_admission_fail on tool_invocations`);
      await db.execute(sql`drop function sleep_admission_fail()`);
    }
    expect(await svc.admitInvocation(input, invocation.id)).toMatchObject({ allowed: true });
    expect(await svc.admitInvocation(input, invocation.id)).toMatchObject({ allowed: true });
    expect(await db.select().from(toolRateLimitCounters).where(eq(toolRateLimitCounters.policyId, added.id)))
      .toMatchObject([{ limit: 1, remaining: 0 }]);
  });

  it.each([2, 4])("preserves spent slots when a rate limit changes from three to %s", async limit => {
    const { company, input, ratePolicy, svc } = await admittedRateLimitedInvocation(3);
    await svc.updatePolicy({ companyId: company.id, policyId: ratePolicy.id,
      body: { config: { limit, windowSeconds: 3600, keyBy: ["agent", "tool"] } } });
    const results = await Promise.all(Array.from({ length: limit }, () => svc.decide({ ...input, consumeRateLimit: true })));
    expect(results.filter(result => result.allowed)).toHaveLength(limit - 1);
    expect(results.filter(result => result.decision === "rate_limited")).toHaveLength(1);
    expect(await db.select().from(toolRateLimitCounters)).toMatchObject([{ limit, remaining: 0 }]);
  });

  it.each(["pending", "approved"] as const)("retains a waiting invocation's consumed slot without bypassing %s approval policy", async approvalState => {
    const { company, input, invocation, svc } = await admittedRateLimitedInvocation();
    await db.update(toolInvocations).set({ status: "awaiting_approval", policyDecision: "require_approval", approvalState })
      .where(eq(toolInvocations.id, invocation.id));
    await db.insert(toolPolicies).values({ companyId: company.id, name: "Review admitted sends",
      policyType: "require_approval", priority: 2, selectors: { toolName: "send_email" } });
    const counters = await db.select().from(toolRateLimitCounters);
    expect(await svc.decide(input, { admittedInvocationId: invocation.id }))
      .toMatchObject({ allowed: false, decision: "require_approval" });
    expect(await db.select().from(toolRateLimitCounters)).toEqual(counters);
    expect(await svc.decide(input)).toMatchObject({ decision: "rate_limited" });
  });

  it("rechecks a newly added rate policy rather than borrowing an older policy's consumed slot", async () => {
    const { company, input, invocation, svc } = await admittedRateLimitedInvocation();
    await svc.createPolicy(company.id, { name: "New send limit", policyType: "rate_limit", enabled: true, priority: 0,
      selectors: { toolName: "send_email" }, config: { limit: 1, windowSeconds: 3600, keyBy: ["agent", "tool"] } });
    // Consume the new rule through normal admission; the exhausted original
    // rule then denies this separate request before any provider dispatch.
    expect(await svc.decide({ ...input, consumeRateLimit: true })).toMatchObject({ decision: "rate_limited" });
    const counters = await db.select().from(toolRateLimitCounters);
    expect(counters).toHaveLength(2);
    expect(await svc.decide(input, { admittedInvocationId: invocation.id })).toMatchObject({ decision: "rate_limited" });
    expect(await db.select().from(toolRateLimitCounters)).toEqual(counters);
  });

  it("rechecks an edited rate-policy generation without consuming another slot", async () => {
    const { company, input, invocation, ratePolicy, svc } = await admittedRateLimitedInvocation(2);
    expect(await svc.decide({ ...input, consumeRateLimit: true })).toMatchObject({ allowed: true });
    await svc.updatePolicy({ companyId: company.id, policyId: ratePolicy.id,
      body: { config: { limit: 1, windowSeconds: 3600, keyBy: ["agent", "tool"] } } });
    const counters = await db.select().from(toolRateLimitCounters);
    expect(await svc.decide(input, { admittedInvocationId: invocation.id })).toMatchObject({ decision: "rate_limited" });
    expect(await db.select().from(toolRateLimitCounters)).toEqual(counters);
  });

  it("rechecks rate limits for historical executing invocations without durable consumption proof", async () => {
    const { input, invocation, svc } = await admittedRateLimitedInvocation();
    await db.update(toolInvocations).set({ policyExplanation: null }).where(eq(toolInvocations.id, invocation.id));
    expect(await svc.decide(input, { admittedInvocationId: invocation.id })).toMatchObject({ decision: "rate_limited" });
  });

  it("reevaluates current blocks, grants, and approval policies for admitted work", async () => {
    const { company, input, invocation, svc } = await admittedRateLimitedInvocation();
    const options = { admittedInvocationId: invocation.id };
    const [block] = await db.insert(toolPolicies).values({ companyId: company.id, name: "Block admitted sends",
      policyType: "block", priority: 0, selectors: { toolName: "send_email" } }).returning();
    expect(await svc.decide(input, options)).toMatchObject({ decision: "deny", reasonCode: "deny_policy_block" });
    await db.delete(toolPolicies).where(eq(toolPolicies.id, block.id));
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, company.id));
    expect(await svc.decide(input, options)).toMatchObject({ decision: "deny", reasonCode: "deny_default" });
    await db.insert(toolPolicies).values({ companyId: company.id, name: "Require new review",
      policyType: "require_approval", priority: 2, selectors: { toolName: "send_email" } });
    expect(await svc.decide(input, options)).toMatchObject({ decision: "require_approval" });
  });

  it("does not deny listings behind argument-conditioned blocks", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const profile = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `profile-${randomUUID()}`,
      name: "Write tools",
      defaultAction: "deny",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values(agentProfileBindingRow(company, profile, agent));
    await db.insert(toolProfileEntries).values({
      companyId: company.id,
      profileId: profile.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "send_email",
    });
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Block sends without labels",
      policyType: "block",
      enabled: true,
      priority: 0,
      selectors: { toolName: "send_email" },
      conditions: { arguments: { fieldAbsent: ["labels"] } },
    });
    const svc = toolAccessPolicyService(db);
    const input = sendEmailDecisionInput(company, agent, connection, catalogEntry);

    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: {}, argumentsUnknown: true },
    })).toMatchObject({ allowed: true, decision: "allow" });

    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: {} },
    })).toMatchObject({ decision: "deny", reasonCode: "deny_policy_block" });
    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: { labels: ["ops"] } },
    })).toMatchObject({ allowed: true, decision: "allow" });
  });

  it("does not deny listings on an argument-filtered trust rule that a later allow can reach", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const profile = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `profile-${randomUUID()}`,
      name: "Write tools",
      defaultAction: "deny",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values(agentProfileBindingRow(company, profile, agent));
    await db.insert(toolProfileEntries).values({
      companyId: company.id,
      profileId: profile.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "send_email",
    });
    const [trustRule] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Filtered trust",
      policyType: "trust_rule",
      enabled: true,
      priority: 10,
      selectors: { toolName: "send_email" },
      config: { trustRule: { hitCount: 0, argumentFilters: { fieldEquals: { to: "ops@example.com" } } } },
    }).returning();
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Allow sends",
      policyType: "allow",
      enabled: true,
      priority: 20,
      selectors: { toolName: "send_email" },
    });
    const [block] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Block sends",
      policyType: "block",
      enabled: true,
      priority: 30,
      selectors: { toolName: "send_email" },
    }).returning();
    const svc = toolAccessPolicyService(db);
    const input = sendEmailDecisionInput(company, agent, connection, catalogEntry);

    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: {}, argumentsUnknown: true },
    })).toMatchObject({ allowed: true, decision: "allow" });

    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: { to: "other@example.com" } },
    })).toMatchObject({ decision: "allow", reasonCode: "allow_policy" });
    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: { to: "ops@example.com" } },
    })).toMatchObject({ decision: "deny", reasonCode: "deny_policy_block", matchedPolicyIds: [block.id] });
  });

  it("does not list a blocked tool as allowed when the trust-rule argument match is unknown", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const profile = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `profile-${randomUUID()}`,
      name: "Write tools",
      defaultAction: "deny",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values(agentProfileBindingRow(company, profile, agent));
    await db.insert(toolProfileEntries).values({
      companyId: company.id,
      profileId: profile.id,
      selectorType: "tool_name",
      effect: "include",
      toolName: "send_email",
    });
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Filtered trust",
      policyType: "trust_rule",
      enabled: true,
      priority: 10,
      selectors: { toolName: "send_email" },
      config: { trustRule: { hitCount: 0, argumentFilters: { fieldEquals: { to: "ops@example.com" } } } },
    }).returning();
    const [block] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Block sends",
      policyType: "block",
      enabled: true,
      priority: 30,
      selectors: { toolName: "send_email" },
    }).returning();
    const svc = toolAccessPolicyService(db);
    const input = sendEmailDecisionInput(company, agent, connection, catalogEntry);

    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: {}, argumentsUnknown: true },
    })).toMatchObject({ decision: "deny", reasonCode: "deny_policy_block", matchedPolicyIds: [block.id] });

    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: { to: "other@example.com" } },
    })).toMatchObject({ decision: "deny", reasonCode: "deny_policy_block", matchedPolicyIds: [block.id] });
    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: { to: "ops@example.com" } },
    })).toMatchObject({ decision: "deny", reasonCode: "deny_policy_block", matchedPolicyIds: [block.id] });
  });

  it("does not exclude listing tools behind an argument-conditioned profile exclude", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const profile = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `profile-${randomUUID()}`,
      name: "All tools",
      defaultAction: "allow",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values(agentProfileBindingRow(company, profile, agent));
    await db.insert(toolProfileEntries).values({
      companyId: company.id,
      profileId: profile.id,
      selectorType: "tool_name",
      effect: "exclude",
      toolName: "send_email",
      conditions: { arguments: { fieldAbsent: ["labels"] } },
    });
    const svc = toolAccessPolicyService(db);
    const input = sendEmailDecisionInput(company, agent, connection, catalogEntry);

    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: {}, argumentsUnknown: true },
    })).toMatchObject({ allowed: true, decision: "allow" });

    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: {} },
    })).toMatchObject({ allowed: false, decision: "deny", reasonCode: "deny_default" });
    expect(await svc.decide({
      ...input,
      request: { ...input.request, arguments: { labels: ["ops"] } },
    })).toMatchObject({ allowed: true, decision: "allow" });
  });

  it("does not consume argument-conditioned rate limits for listings", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    await db.insert(principalPermissionGrants).values(sendEmailGrantRow(company, agent));
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "One unlabeled send per minute",
      policyType: "rate_limit",
      enabled: true,
      priority: 10,
      selectors: { toolName: "send_email" },
      conditions: { arguments: { fieldAbsent: ["labels"] } },
      config: { limit: 1, windowSeconds: 60, keyBy: ["agent", "tool"] },
    });
    const svc = toolAccessPolicyService(db);
    const input = sendEmailDecisionInput(company, agent, connection, catalogEntry);

    expect(await svc.decide({
      ...input,
      consumeRateLimit: true,
      request: { ...input.request, arguments: {}, argumentsUnknown: true },
    })).toMatchObject({ allowed: true });

    expect(await svc.decide({
      ...input,
      consumeRateLimit: true,
      request: { ...input.request, arguments: {} },
    })).toMatchObject({ allowed: true });
    expect(await svc.decide({
      ...input,
      consumeRateLimit: true,
      request: { ...input.request, arguments: {} },
    })).toMatchObject({ decision: "rate_limited", reasonCode: "rate_limited" });
    expect(await svc.decide({
      ...input,
      consumeRateLimit: true,
      request: { ...input.request, arguments: { labels: ["ops"] } },
    })).toMatchObject({ allowed: true });
  });

  it("does not retain rate admission for a mismatched or no-longer-authorized invocation", async () => {
    const { input, invocation, svc } = await admittedRateLimitedInvocation();
    const options = { admittedInvocationId: invocation.id };
    const mutations: Partial<typeof toolInvocations.$inferInsert>[] = [
      { actorType: "system" }, { actorId: randomUUID() }, { agentId: null }, { runId: null }, { issueId: null }, { gatewayId: null },
      { applicationId: null }, { connectionId: null }, { catalogEntryId: null }, { toolName: "different_tool" },
      { providerType: null }, { applicationKey: null }, { upstreamToolName: null }, { argumentsHash: "different" },
      { status: "authorized" }, { status: "succeeded" }, { status: "awaiting_approval" },
      { status: "awaiting_approval", policyDecision: "require_approval", approvalState: "rejected" }, { policyDecision: "deny" }, { policyDecision: "require_approval", approvalState: "pending" },
    ];
    for (const mutation of mutations) {
      await db.update(toolInvocations).set(mutation).where(eq(toolInvocations.id, invocation.id));
      expect(await svc.decide(input, options), JSON.stringify(mutation)).toMatchObject({ decision: "rate_limited" });
      expect(await svc.admitInvocation(input, invocation.id), JSON.stringify(mutation)).toMatchObject({ decision: "deny" });
      await db.update(toolInvocations).set({ ...invocation, status: "executing" }).where(eq(toolInvocations.id, invocation.id));
    }
    expect(await svc.decide({ ...input, request: { ...input.request, arguments: { to: "another@example.test" } } }, options))
      .toMatchObject({ decision: "rate_limited" });
    expect(await svc.admitInvocation({ ...input, request: { ...input.request, arguments: { to: "another@example.test" } } }, invocation.id))
      .toMatchObject({ decision: "deny" });
  });

  it("rejects unsupported policy semantics at create and update time", async () => {
    const company = await createCompany(db);
    const svc = toolAccessPolicyService(db);
    const policy = await svc.createPolicy(company.id, {
      name: "Require review",
      policyType: "require_approval",
      priority: 100,
      enabled: true,
      selectors: { toolName: "send_email" },
    });

    await expect(svc.createPolicy(company.id, {
      name: "Dead redact policy",
      policyType: "redact" as never,
      priority: 100,
      enabled: true,
      selectors: { toolName: "send_email" },
      config: { redact: { fields: ["to", "body"] } },
    })).rejects.toThrow("Tool policy type 'redact' is not supported at runtime");
    await expect(svc.createPolicy(company.id, {
      name: "Dead custom check",
      policyType: "validate" as never,
      priority: 100,
      enabled: true,
      selectors: { toolName: "send_email" },
      config: { schema: { required: ["body"] } },
    })).rejects.toThrow("Tool policy type 'validate' is not supported at runtime");
    await expect(svc.createPolicy(company.id, {
      name: "Malformed conditional policy",
      policyType: "allow",
      priority: 100,
      enabled: true,
      selectors: { toolName: "send_email" },
      conditions: { args: { body: "safe" } } as never,
    })).rejects.toThrow("Tool policy conditions include unsupported runtime semantics");
    await expect(svc.createPolicy(company.id, {
      name: "Ignored approval config",
      policyType: "require_approval",
      priority: 100,
      enabled: true,
      selectors: { toolName: "send_email" },
      config: { validate: { required: ["body"] } },
    })).rejects.toThrow("Tool policy type 'require_approval' does not support config");
    await expect(svc.createPolicy(company.id, {
      name: "Invalid rate limit",
      policyType: "rate_limit",
      priority: 100,
      enabled: true,
      selectors: { toolName: "send_email" },
      config: { rateLimit: { limit: 0, windowSeconds: 60 } },
    })).rejects.toThrow("Rate-limit policy config requires positive numeric limit and windowSeconds");
    await expect(svc.updatePolicy({
      companyId: company.id,
      policyId: policy.id,
      body: { conditions: { args: { body: "safe" } } as never },
    })).rejects.toThrow("Tool policy conditions include unsupported runtime semantics");
  });

  it("rejects fieldMatches patterns with nested quantifiers", async () => {
    const company = await createCompany(db);
    const svc = toolAccessPolicyService(db);

    await expect(svc.createPolicy(company.id, {
      name: "Unsafe regex",
      policyType: "allow",
      enabled: true,
      priority: 10,
      selectors: { toolName: "send_email" },
      conditions: {
        arguments: { fieldMatches: { body: "^(a+)+$" } },
      },
    })).rejects.toThrow("unsafe regular expression");
  });

  it("rejects fieldMatches patterns with ambiguous alternation", async () => {
    const company = await createCompany(db);
    const svc = toolAccessPolicyService(db);

    await expect(svc.createPolicy(company.id, {
      name: "Unsafe alternation",
      policyType: "allow",
      priority: 100,
      enabled: true,
      selectors: {},
      conditions: {
        arguments: { fieldMatches: { body: "^(a|aa)*b$" } },
      },
    })).rejects.toThrow("unsafe regular expression");
  });

  it("allows a write policy only for a safe argument subset and blocks unsafe arguments", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const svc = toolAccessPolicyService(db);
    const allowPolicy = await svc.createPolicy(company.id, {
      name: "Allow safe destination",
      policyType: "allow",
      enabled: true,
      priority: 10,
      selectors: { toolName: "send_email" },
      conditions: {
        arguments: {
          fieldEquals: { to: "ops@example.com" },
          fieldMatches: { body: "^[\\s\\S]{1,200}$" },
        },
        risk: { isWrite: true },
      },
    });
    const blockPolicy = await svc.createPolicy(company.id, {
      name: "Block external destination",
      policyType: "block",
      enabled: true,
      priority: 5,
      selectors: { toolName: "send_email" },
      conditions: {
        arguments: {
          fieldNotEquals: { to: "ops@example.com" },
        },
      },
    });

    await expect(svc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agent.id, agentId: agent.id },
      request: {
        connectionId: connection.id,
        catalogEntryId: catalogEntry.id,
        toolName: "send_email",
        arguments: { to: "ops@example.com", body: "safe update" },
      },
    })).resolves.toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_policy",
      matchedPolicyIds: [allowPolicy.id],
      policyExplanation: {
        conditionsMatched: ["arguments", "risk"],
      },
    });

    await expect(svc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agent.id, agentId: agent.id },
      request: {
        connectionId: connection.id,
        catalogEntryId: catalogEntry.id,
        toolName: "send_email",
        arguments: { to: "outside@example.com", body: "exfiltrate" },
      },
    })).resolves.toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_policy_block",
      matchedPolicyIds: [blockPolicy.id],
    });
  });

  it("fails closed for legacy unsupported redact and validate policies", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const profile = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `profile-${randomUUID()}`,
      name: "Fallback allow",
      defaultAction: "allow",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values(agentProfileBindingRow(company, profile, agent));
    const [redactPolicy] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Legacy redact",
      policyType: "redact" as never,
      selectors: { toolName: "send_email" },
      config: { redact: { fields: ["to", "body"] } },
      priority: 1,
    }).returning();
    const [validatePolicy] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Legacy validate",
      policyType: "validate" as never,
      selectors: { toolName: "send_email" },
      config: { schema: { required: ["body"] } },
      priority: 2,
    }).returning();

    const redactDecision = await toolAccessPolicyService(db).decide(sendEmailDecisionInput(company, agent, connection, catalogEntry));
    await db.update(toolPolicies).set({ enabled: false }).where(eq(toolPolicies.id, redactPolicy!.id));
    const validateDecision = await toolAccessPolicyService(db).decide(sendEmailDecisionInput(company, agent, connection, catalogEntry));

    expect(redactDecision).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_policy_block",
      matchedPolicyIds: [redactPolicy!.id],
    });
    expect(validateDecision).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_policy_block",
      matchedPolicyIds: [validatePolicy!.id],
    });
  });

  it("fails closed for legacy condition-bearing policies", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const profile = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `profile-${randomUUID()}`,
      name: "Fallback allow",
      defaultAction: "allow",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values(agentProfileBindingRow(company, profile, agent));
    const [policy] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Legacy conditional allow",
      policyType: "allow",
      selectors: { toolName: "send_email" },
      conditions: { args: { body: "safe" } },
      priority: 1,
    }).returning();

    const result = await toolAccessPolicyService(db).decide(sendEmailDecisionInput(company, agent, connection, catalogEntry));

    expect(result).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_policy_block",
      matchedPolicyIds: [policy!.id],
    });
  });

  it("fails closed for legacy rate-limit policies with invalid config", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    const profile = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `profile-${randomUUID()}`,
      name: "Fallback allow",
      defaultAction: "allow",
    }).returning().then((rows) => rows[0]!);
    await db.insert(toolProfileBindings).values(agentProfileBindingRow(company, profile, agent));
    const [policy] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Broken rate limit",
      policyType: "rate_limit",
      selectors: { toolName: "send_email" },
      config: { rateLimit: { limit: 0, windowSeconds: 60 } },
      priority: 1,
    }).returning();

    const result = await toolAccessPolicyService(db).decide(sendEmailDecisionInput(company, agent, connection, catalogEntry));

    expect(result).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_policy_block",
      matchedPolicyIds: [policy!.id],
    });
  });

  it("promotes repeated approved actions into a scoped trust rule with audited hits", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const issue = await createIssue(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Review send_email",
      policyType: "require_approval",
      selectors: { toolName: "send_email" },
      description: "Writes require review until promoted.",
    });
    const args = { to: "ops@example.com", body: "ship it" };
    const first = await createApprovedToolAction({
      db,
      companyId: company.id,
      agentId: agent.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      issueId: issue.id,
      argumentsValue: args,
      status: "executed",
    });
    await createApprovedToolAction({
      db,
      companyId: company.id,
      agentId: agent.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      issueId: issue.id,
      argumentsValue: args,
    });

    const trustRule = await toolAccessPolicyService(db).createTrustRuleFromActionRequest({
      companyId: company.id,
      actionRequestId: first.actionRequest.id,
      body: {
        approvalThreshold: 2,
        scope: { includeIssue: true, includeCatalogEntry: true },
        expiresAt: new Date(Date.now() + 60_000),
        batchApproval: { enabled: true, maxBatchSize: 5, windowSeconds: 3600 },
      },
    });
    const decision = await toolAccessPolicyService(db).decide({
      ...first.decisionInput,
      consumeRateLimit: true,
    });
    const [updatedRule] = await db.select().from(toolPolicies).where(eq(toolPolicies.id, trustRule.id));
    const trustConfig = updatedRule.config as { trustRule?: { hitCount?: number; lastHitAt?: string | null } };
    const trustEvents = await db.select().from(toolCallEvents);

    expect(trustRule).toMatchObject({
      policyType: "trust_rule",
      enabled: true,
      selectors: expect.objectContaining({
        agentId: agent.id,
        issueId: issue.id,
        connectionId: connection.id,
        catalogEntryId: catalogEntry.id,
        toolName: "send_email",
      }),
    });
    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_trust_rule",
      matchedPolicyIds: [trustRule.id],
    });
    expect(trustConfig.trustRule?.hitCount).toBe(1);
    expect(trustConfig.trustRule?.lastHitAt).toEqual(expect.any(String));
    expect(trustEvents.some((event) => event.eventType === "trust_rule_created")).toBe(true);
    expect(trustEvents.some((event) => event.eventType === "trust_rule_used")).toBe(true);
  });

  it("does not count approved actions outside the final trust-rule agent scope", async () => {
    const company = await createCompany(db);
    const agentA = await createAgent(db, company.id);
    const agentB = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    await db.insert(toolPolicies).values(reviewSendPolicyRow(company, "Review scoped sends"));
    const args = { to: "ops@example.com", body: "same reviewed payload" };
    await createApprovedToolAction({
      db,
      companyId: company.id,
      agentId: agentA.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      argumentsValue: args,
      status: "executed",
    });
    const agentBAction = await createApprovedToolAction({
      db,
      companyId: company.id,
      agentId: agentB.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      argumentsValue: args,
      status: "executed",
    });

    await expect(toolAccessPolicyService(db).createTrustRuleFromActionRequest({
      companyId: company.id,
      actionRequestId: agentBAction.actionRequest.id,
      body: { approvalThreshold: 2 },
    })).rejects.toThrow(/final rule scope; found 1/);
  });

  it("does not count approvals from stale catalog versions toward trust-rule promotion", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    await db.insert(toolPolicies).values(reviewSendPolicyRow(company, "Review versioned sends"));
    const args = { to: "ops@example.com", body: "same payload after tool change" };
    await createApprovedToolAction(executedActionInput(db, company, agent, connection, catalogEntry, args));
    await db
      .update(toolCatalogEntries)
      .set({ versionHash: randomUUID(), schemaHash: randomUUID(), updatedAt: new Date() })
      .where(eq(toolCatalogEntries.id, catalogEntry.id));
    const currentVersionAction = await createApprovedToolAction(executedActionInput(db, company, agent, connection, catalogEntry, args));

    await expect(toolAccessPolicyService(db).createTrustRuleFromActionRequest({
      companyId: company.id,
      actionRequestId: currentVersionAction.actionRequest.id,
      body: { approvalThreshold: 2, scope: { includeCatalogEntry: true } },
    })).rejects.toThrow(/final rule scope; found 1/);
  });

  it("rejects company-wide trust-rule promotion bodies that drop the reviewed scope", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    await db.insert(toolPolicies).values(reviewSendPolicyRow(company, "Review scoped sends"));
    const args = { to: "ops@example.com", body: "same reviewed payload" };
    const first = await createApprovedToolAction(executedActionInput(db, company, agent, connection, catalogEntry, args));
    await createApprovedToolAction(executedActionInput(db, company, agent, connection, catalogEntry, args));

    await expect(toolAccessPolicyService(db).createTrustRuleFromActionRequest({
      companyId: company.id,
      actionRequestId: first.actionRequest.id,
      body: {
        approvalThreshold: 2,
        scope: {
          includeAgent: false,
          includeProject: false,
          includeApplication: false,
          includeConnection: false,
          includeTool: false,
        },
      },
    })).rejects.toThrow(/reviewed actor\/tool scope/);
  });

  it("rejects argument-broadening trust-rule promotion bodies", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    await db.insert(toolPolicies).values(reviewSendPolicyRow(company, "Review exact payload sends"));
    const args = { to: "ops@example.com", body: "same reviewed payload" };
    const first = await createApprovedToolAction(executedActionInput(db, company, agent, connection, catalogEntry, args));
    await createApprovedToolAction(executedActionInput(db, company, agent, connection, catalogEntry, args));

    await expect(toolAccessPolicyService(db).createTrustRuleFromActionRequest({
      companyId: company.id,
      actionRequestId: first.actionRequest.id,
      body: {
        approvalThreshold: 2,
        argumentFilters: { allowAny: true },
      },
    })).rejects.toThrow(/exact reviewed argument hash/);
  });

  it("falls back to review when a trusted catalog tool changes", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    await db.insert(toolPolicies).values(reviewSendPolicyRow(company, "Review changed sends"));
    const args = { to: "ops@example.com", body: "repeatable" };
    const first = await createApprovedToolAction(executedActionInput(db, company, agent, connection, catalogEntry, args));
    await createApprovedToolAction({
      db,
      companyId: company.id,
      agentId: agent.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      argumentsValue: args,
    });
    const trustRule = await toolAccessPolicyService(db).createTrustRuleFromActionRequest({
      companyId: company.id,
      actionRequestId: first.actionRequest.id,
      body: { approvalThreshold: 2, scope: { includeCatalogEntry: true } },
    });
    await db
      .update(toolCatalogEntries)
      .set({ status: "quarantined", versionHash: randomUUID(), updatedAt: new Date() })
      .where(eq(toolCatalogEntries.id, catalogEntry.id));

    const decision = await toolAccessPolicyService(db).decide(first.decisionInput);

    expect(decision).toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_review_changed_tool",
      matchedPolicyIds: [trustRule.id],
    });
  });

  it("revokes trust rules so matching actions return to per-call approval", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { connection, catalogEntry } = await createTool(db, company.id);
    await db.insert(toolPolicies).values(reviewSendPolicyRow(company, "Review revocable sends"));
    const args = { to: "ops@example.com", body: "revocable" };
    const first = await createApprovedToolAction(executedActionInput(db, company, agent, connection, catalogEntry, args));
    await createApprovedToolAction({
      db,
      companyId: company.id,
      agentId: agent.id,
      connectionId: connection.id,
      catalogEntryId: catalogEntry.id,
      argumentsValue: args,
    });
    const trustRule = await toolAccessPolicyService(db).createTrustRuleFromActionRequest({
      companyId: company.id,
      actionRequestId: first.actionRequest.id,
      body: { approvalThreshold: 2 },
    });
    const revoked = await toolAccessPolicyService(db).revokeTrustRule({
      companyId: company.id,
      policyId: trustRule.id,
      body: { reason: "Tool scope changed" },
    });
    const decision = await toolAccessPolicyService(db).decide(first.decisionInput);
    const config = revoked.config as { trustRule?: { revokedAt?: string | null; revocationReason?: string | null } };

    expect(revoked.enabled).toBe(false);
    expect(config.trustRule?.revokedAt).toEqual(expect.any(String));
    expect(config.trustRule?.revocationReason).toBe("Tool scope changed");
    expect(decision).toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
    });
  });

  it("routes gateway execution through policy decisions instead of legacy gateway permissions", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id, { toolGateway: { allowAll: true } });
    const run = await createRun(db, company.id, agent.id);
    const gateway = createToolGatewayService(db);
    const session = await gateway.createSession({
      companyId: company.id,
      agentId: agent.id,
      runId: run.id,
    });

    await expect(gateway.executeTool({
      sessionToken: session.token,
      tool: "mcp-remote-fixture:echo",
      parameters: { message: "hello" },
    })).rejects.toMatchObject({
      status: 403,
      reasonCode: "deny_default",
    } satisfies Partial<ToolGatewayHttpError>);

    const [invocation] = await db.select().from(toolInvocations);
    expect(invocation).toMatchObject({
      toolName: "mcp-remote-fixture:echo",
      policyDecision: "deny",
      status: "denied",
    });
  });

  it("replays idempotent side-effecting gateway calls without creating a second invocation", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const run = await createRun(db, company.id, agent.id);
    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "agent",
      principalId: agent.id,
      permissionKey: "tools:use",
      scope: { toolName: "mcp-remote-fixture:update_note" },
    });
    const gateway = createToolGatewayService(db);
    const session = await gateway.createSession({
      companyId: company.id,
      agentId: agent.id,
      runId: run.id,
    });

    const first = await gateway.executeTool({
      sessionToken: session.token,
      tool: "mcp-remote-fixture:update_note",
      parameters: { noteId: "n1", body: "ship" },
      idempotencyKey: "note-update-1",
    });
    const replay = await gateway.executeTool({
      sessionToken: session.token,
      tool: "mcp-remote-fixture:update_note",
      parameters: { noteId: "n1", body: "ship" },
      idempotencyKey: "note-update-1",
    });

    expect(first).toMatchObject({ status: "completed", tool: "mcp-remote-fixture:update_note" });
    expect(replay).toMatchObject({ status: "replayed", invocationId: first.invocationId });
    const invocations = await db.select().from(toolInvocations);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatchObject({
      idempotencyKey: "note-update-1",
      status: "succeeded",
      resultSummary: expect.objectContaining({ summary: expect.any(String) }),
    });
  });

  it("rejects cross-company owner agents and credential secret refs before persisting tool access records", async () => {
    const company = await createCompany(db);
    const otherCompany = await createCompany(db);
    const otherAgent = await createAgent(db, otherCompany.id);
    const [otherSecret] = await db.insert(companySecrets).values({
      companyId: otherCompany.id,
      key: `secret-${randomUUID()}`,
      name: `Secret ${randomUUID()}`,
    }).returning();
    const svc = toolAccessService(db);

    await expect(svc.createApplication(company.id, {
      name: "Wrong owner",
      type: "mcp_http",
      ownerAgentId: otherAgent.id,
    })).rejects.toThrow(/same company/);

    await expect(svc.createConnection(company.id, {
      name: "Wrong secret",
      transport: "mcp_remote",
      connectionPurpose: "tool",
      authKind: "none",
      ownership: "customer",
      connectionKind: "managed",
      transportConfig: { url: "https://8.8.8.8/mcp" },
      credentialSecretRefs: [{
        secretId: otherSecret.id,
        configPath: "headers.Authorization",
      }],
    })).rejects.toThrow(/same company/);
  });

  async function grantStandardAgentDefaults(companyId: string, agentId: string) {
    await db.insert(principalPermissionGrants).values(
      NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS.map((permissionKey) => ({
        companyId,
        principalType: "agent" as const,
        principalId: agentId,
        permissionKey,
        scope: newStandardAgentGrantScope(permissionKey, agentId),
      })),
    );
  }

  it.each([
    { label: "remote MCP", transport: "mcp_remote" as const, appType: "mcp_http" as const },
    { label: "OAuth REST API", transport: "rest_api" as const, appType: "rest_api" as const },
    { label: "local stdio", transport: "local_stdio" as const, appType: "mcp_stdio" as const },
  ])("denies uninstalled agents with default tools:use on an agent-scoped $label connection while allowing the installed agent", async ({ transport, appType }) => {
    const company = await createCompany(db);
    const agentA = await createAgent(db, company.id);
    const agentB = await createAgent(db, company.id);
    await grantStandardAgentDefaults(company.id, agentA.id);
    await grantStandardAgentDefaults(company.id, agentB.id);

    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      applicationKey: `isolated-${randomUUID()}`,
      name: `Isolated ${transport}`,
      type: appType,
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application!.id,
      name: `Agent A ${transport}`,
      uid: `test/${randomUUID()}`,
      transport,
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: transport === "local_stdio" ? { templateId: "fixture" } : { url: "https://8.8.8.8/mcp" },
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application!.id,
      connectionId: connection!.id,
      name: "read_mailbox",
      toolName: "read_mailbox",
      riskLevel: "read",
      versionHash: randomUUID(),
      schemaHash: randomUUID(),
    }).returning();

    const accessSvc = toolAccessService(db);
    await accessSvc.finishGalleryAppConnection(company.id, connection!.id, {
      enabledCatalogEntryIds: [catalogEntry!.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [agentA.id] },
    });

    const policySvc = toolAccessPolicyService(db);
    const decideFor = (agentId: string) => policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agentId, agentId },
      request: { connectionId: connection!.id, catalogEntryId: catalogEntry!.id, toolName: "read_mailbox" },
    });

    expect(await decideFor(agentA.id)).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_profile",
    });
    expect(await decideFor(agentB.id)).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });

    // An agent created after the connection was installed for Agent A must also be denied.
    const agentC = await createAgent(db, company.id);
    await grantStandardAgentDefaults(company.id, agentC.id);
    expect(await decideFor(agentC.id)).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });

    // Simulate a pre-marker connection whose wizard-authored app_gallery_finish
    // binding exists without config markers, then remove the final install
    // through putConnectionInstalls. The installs writer must persist the
    // explicit marker and immediately deny the removed agent in policy and
    // Effective Access.
    const [beforeStrip] = await db
      .select({ config: toolConnections.config })
      .from(toolConnections)
      .where(eq(toolConnections.id, connection!.id));
    const strippedConfig = { ...((beforeStrip?.config as Record<string, unknown> | null) ?? {}) };
    delete strippedConfig.agentAccessConfigured;
    delete strippedConfig.mcpAgentAccessConfigured;
    await db
      .update(toolConnections)
      .set({ config: strippedConfig })
      .where(eq(toolConnections.id, connection!.id));

    await accessSvc.putConnectionInstalls(connection!.id, { installs: [] });
    const [afterUninstall] = await db
      .select({ config: toolConnections.config })
      .from(toolConnections)
      .where(eq(toolConnections.id, connection!.id));
    expect((afterUninstall?.config as Record<string, unknown> | null)?.agentAccessConfigured).toBe(true);
    expect(await decideFor(agentA.id)).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });
    const effectiveAfterUninstall = await accessSvc.getEffectiveProfilesForAgent(company.id, agentA.id);
    expect(effectiveAfterUninstall.allowedTools).toEqual([]);
    expect(effectiveAfterUninstall.profiles.every((profile) => profile.summary.allowedToolCount === 0)).toBe(true);

    // Re-installing for Agent A restores access, and clearing via finish denies everyone.
    await accessSvc.putConnectionInstalls(connection!.id, { installs: [{ targetType: "agent", targetId: agentA.id }] });
    expect(await decideFor(agentA.id)).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_profile",
    });
    await accessSvc.finishGalleryAppConnection(company.id, connection!.id, {
      enabledCatalogEntryIds: [catalogEntry!.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [] },
    });
    expect(await decideFor(agentA.id)).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });

    // Company-wide install allows existing and newly created agents.
    await accessSvc.finishGalleryAppConnection(company.id, connection!.id, {
      enabledCatalogEntryIds: [catalogEntry!.id],
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    });
    for (const agent of [agentA, agentB, agentC]) {
      expect(await decideFor(agent.id)).toMatchObject({
        allowed: true,
        decision: "allow",
        reasonCode: "allow_profile",
      });
    }
  });

  it("aligns policy/test route, live gateway execution, and Effective Access for agent-installed connections and newly created agents", async () => {
    const company = await createCompany(db);
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: "board-user",
      status: "active",
      membershipRole: "admin",
    });
    const agentA = await createAgent(db, company.id);
    const agentB = await createAgent(db, company.id);
    await grantStandardAgentDefaults(company.id, agentA.id);
    await grantStandardAgentDefaults(company.id, agentB.id);

    // Give Agent B a general allow-by-default profile to ensure Effective Access
    // still respects connection installation boundaries and agrees with policy/test.
    const [generalProfile] = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: `general-allow-${randomUUID()}`,
      name: "General Allow",
      status: "active",
      defaultAction: "allow",
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: company.id,
      profileId: generalProfile!.id,
      targetType: "agent",
      targetId: agentB.id,
      priority: 100,
    });

    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      applicationKey: `mailbox-${randomUUID()}`,
      name: "Mailbox MCP",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application!.id,
      name: "Agent A Mailbox",
      uid: `test/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      credentialPolicy: "shared",
      config: { url: "https://8.8.8.8/mcp" },
    }).returning();
    await db.insert(connectionGrants).values({
      companyId: company.id,
      connectionId: connection!.id,
      kind: "organization",
      status: "active",
      isDefault: true,
    });
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application!.id,
      connectionId: connection!.id,
      name: "list_messages",
      toolName: "list_messages",
      riskLevel: "read",
      status: "active",
      versionHash: randomUUID(),
      schemaHash: randomUUID(),
    }).returning();

    const accessSvc = toolAccessService(db);
    await accessSvc.finishGalleryAppConnection(company.id, connection!.id, {
      enabledCatalogEntryIds: [catalogEntry!.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [agentA.id] },
    });

    const remoteCalls: string[] = [];
    const gateway = createToolGatewayService(db, {
      toolActionSigningSecret: "conn-install-e2e-secret",
      remoteHttpRequest: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        if (body.method === "tools/call") remoteCalls.push(body.params.name);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: body.method === "initialize"
              ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "mailbox", version: "1" } }
              : { content: [{ type: "text", text: "secret-mail" }] },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "board-user",
        userName: "Board User",
        userEmail: null,
        isInstanceAdmin: true,
        source: "local_implicit",
      };
      next();
    });
    app.use("/api", toolAccessRoutes(db, { toolGateway: gateway }));
    app.use(errorHandler);

    const agentC = await createAgent(db, company.id);
    await grantStandardAgentDefaults(company.id, agentC.id);

    const policyTest = (agentId: string) =>
      request(app)
        .post(`/api/companies/${company.id}/tools/policy/test`)
        .send({
          companyId: company.id,
          actor: { actorType: "agent", actorId: agentId, agentId },
          request: { connectionId: connection!.id, catalogEntryId: catalogEntry!.id, toolName: "list_messages", arguments: {} },
        });
    const effectiveAccess = (agentId: string) =>
      request(app).get(`/api/companies/${company.id}/tools/profiles/effective/agents/${agentId}`);

    // 1. POST /companies/:companyId/tools/policy/test
    const testA = await policyTest(agentA.id).expect(200);
    expect(testA.body.decision).toMatchObject({ allowed: true, decision: "allow", reasonCode: "allow_profile" });
    const testB = await policyTest(agentB.id).expect(200);
    expect(testB.body.decision).toMatchObject({ allowed: false, decision: "deny", reasonCode: "deny_connection_not_installed" });
    const testC = await policyTest(agentC.id).expect(200);
    expect(testC.body.decision).toMatchObject({ allowed: false, decision: "deny", reasonCode: "deny_connection_not_installed" });

    // 2. Effective Access view agrees with policy/test for all three agents
    const effA = await effectiveAccess(agentA.id).expect(200);
    expect(effA.body.allowedTools.map((t: { id: string }) => t.id)).toContain(catalogEntry!.id);
    const effB = await effectiveAccess(agentB.id).expect(200);
    expect(effB.body.allowedTools.map((t: { id: string }) => t.id)).not.toContain(catalogEntry!.id);
    expect(effB.body.profiles[0].summary.allowedToolCount).toBe(0);
    const effC = await effectiveAccess(agentC.id).expect(200);
    expect(effC.body.allowedTools.map((t: { id: string }) => t.id)).not.toContain(catalogEntry!.id);

    // 3. Live gateway listing + tool execution
    const runA = await createRun(db, company.id, agentA.id);
    const runB = await createRun(db, company.id, agentB.id);
    const runC = await createRun(db, company.id, agentC.id);
    const sessionA = await gateway.createSession({ companyId: company.id, agentId: agentA.id, runId: runA.id });
    const sessionB = await gateway.createSession({ companyId: company.id, agentId: agentB.id, runId: runB.id });
    const sessionC = await gateway.createSession({ companyId: company.id, agentId: agentC.id, runId: runC.id });

    const toolA = (await gateway.listToolsForSession(sessionA.token)).find((t) => t.connectionId === connection!.id);
    expect(toolA).toBeDefined();
    expect((await gateway.listToolsForSession(sessionB.token)).filter((t) => t.connectionId === connection!.id)).toEqual([]);
    expect((await gateway.listToolsForSession(sessionC.token)).filter((t) => t.connectionId === connection!.id)).toEqual([]);

    const execA = await gateway.executeTool({ sessionToken: sessionA.token, tool: toolA!.name, parameters: {} });
    expect(execA.status).toBe("completed");
    expect(remoteCalls).toEqual(["list_messages"]);

    await expect(gateway.executeTool({ sessionToken: sessionB.token, tool: toolA!.name, parameters: {} }))
      .rejects.toMatchObject({ reasonCode: "deny_connection_not_installed" });
    await expect(gateway.executeTool({ sessionToken: sessionC.token, tool: toolA!.name, parameters: {} }))
      .rejects.toMatchObject({ reasonCode: "deny_connection_not_installed" });
    expect(remoteCalls).toEqual(["list_messages"]);
  });

  it("does not widen agent-scoped connection installs when catalog default access rebuilds the app profile on reconnect", async () => {
    const company = await createCompany(db);
    const agentA = await createAgent(db, company.id);
    const agentB = await createAgent(db, company.id);
    await grantStandardAgentDefaults(company.id, agentA.id);
    await grantStandardAgentDefaults(company.id, agentB.id);

    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      applicationKey: `reconnect-${randomUUID()}`,
      name: "Reconnect MCP",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application!.id,
      name: "Reconnect Connection",
      uid: `test/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { url: "https://8.8.8.8/mcp" },
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application!.id,
      connectionId: connection!.id,
      name: "read_record",
      toolName: "read_record",
      riskLevel: "read",
      status: "active",
      versionHash: randomUUID(),
      schemaHash: randomUUID(),
    }).returning();

    const accessSvc = toolAccessService(db, {
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
      remoteHttpRequest: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: body.method === "initialize"
            ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "reconnect", version: "1" } }
            : { tools: [{ name: "read_record", description: "Read", inputSchema: { type: "object" } }] },
        });
      },
    });
    await accessSvc.finishGalleryAppConnection(company.id, connection!.id, {
      enabledCatalogEntryIds: [catalogEntry!.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [agentA.id] },
    });

    // Archive the app profile to simulate a retained/revived profile rebuild during reconnect refresh.
    await db
      .update(toolProfiles)
      .set({ status: "archived" })
      .where(eq(toolProfiles.profileKey, `app:${connection!.id}`));

    await accessSvc.refreshCatalog(connection!.id, undefined, { enableAllByDefault: true, restoreDraftDefaults: true });

    const [rebuiltProfile] = await db
      .select()
      .from(toolProfiles)
      .where(eq(toolProfiles.profileKey, `app:${connection!.id}`));
    const rebuiltBindings = await db
      .select()
      .from(toolProfileBindings)
      .where(eq(toolProfileBindings.profileId, rebuiltProfile!.id));
    expect(rebuiltBindings.map((b) => ({ targetType: b.targetType, targetId: b.targetId }))).toEqual([
      { targetType: "agent", targetId: agentA.id },
    ]);

    const policySvc = toolAccessPolicyService(db);
    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agentA.id, agentId: agentA.id },
      request: { connectionId: connection!.id, catalogEntryId: catalogEntry!.id, toolName: "read_record" },
    })).toMatchObject({ allowed: true, decision: "allow" });
    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agentB.id, agentId: agentB.id },
      request: { connectionId: connection!.id, catalogEntryId: catalogEntry!.id, toolName: "read_record" },
    })).toMatchObject({ allowed: false, decision: "deny", reasonCode: "deny_connection_not_installed" });
  });

  it("denies generic require_approval for uninstalled or removed agents while preserving explicit allow policies and tool-targeted grants", async () => {
    const company = await createCompany(db);
    const agentA = await createAgent(db, company.id);
    const agentB = await createAgent(db, company.id);
    await grantStandardAgentDefaults(company.id, agentA.id);
    await grantStandardAgentDefaults(company.id, agentB.id);

    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      applicationKey: `approval-precedence-${randomUUID().slice(0, 8)}`,
      name: "Approval Precedence App",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application!.id,
      name: "Approval Precedence Connection",
      uid: `test/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { url: "https://8.8.8.8/mcp" },
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application!.id,
      connectionId: connection!.id,
      name: "read_record",
      toolName: "read_record",
      riskLevel: "read",
      status: "active",
      versionHash: randomUUID(),
      schemaHash: randomUUID(),
    }).returning();

    const accessSvc = toolAccessService(db);
    await accessSvc.finishGalleryAppConnection(company.id, connection!.id, {
      enabledCatalogEntryIds: [catalogEntry!.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [agentA.id] },
    });

    const [approvalPolicy] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Require approval on reads",
      policyType: "require_approval",
      priority: 10,
      selectors: { connectionId: connection!.id },
      config: {},
      enabled: true,
    }).returning();

    const policySvc = toolAccessPolicyService(db);
    const decideFor = (agentId: string) => policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: agentId, agentId },
      request: { connectionId: connection!.id, catalogEntryId: catalogEntry!.id, toolName: "read_record" },
    });

    // Installed Agent A hits require_approval; uninstalled Agent B is denied outright.
    expect(await decideFor(agentA.id)).toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
    });
    expect(await decideFor(agentB.id)).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });

    // Removing Agent A's final install immediately denies instead of returning
    // require_approval, so a previously pending approval cannot execute.
    await accessSvc.putConnectionInstalls(connection!.id, { installs: [] });
    expect(await decideFor(agentA.id)).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });

    // A lower-priority allow policy must not bypass a higher-priority require_approval
    // on an uninstalled agent.
    await accessSvc.putConnectionInstalls(connection!.id, { installs: [{ targetType: "agent", targetId: agentA.id }] });
    const [allowPolicy] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Explicit allow for Agent B",
      policyType: "allow",
      priority: 20,
      selectors: { connectionId: connection!.id, agentId: agentB.id },
      config: {},
      enabled: true,
    }).returning();
    expect(await decideFor(agentB.id)).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });

    // Without the higher-priority require_approval policy, an explicit operator
    // allow policy or tool-targeted tools:use grant authorizes Agent B.
    await db.delete(toolPolicies).where(eq(toolPolicies.id, approvalPolicy!.id));
    expect(await decideFor(agentB.id)).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_policy",
    });

    await db.delete(toolPolicies).where(eq(toolPolicies.id, allowPolicy!.id));
    await db
      .update(principalPermissionGrants)
      .set({ scope: { connectionId: connection!.id } })
      .where(and(
        eq(principalPermissionGrants.companyId, company.id),
        eq(principalPermissionGrants.principalId, agentB.id),
        eq(principalPermissionGrants.permissionKey, "tools:use"),
      ));
    expect(await decideFor(agentB.id)).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_explicit_grant",
    });

    await db
      .update(principalPermissionGrants)
      .set({ scope: { allow: ["tool:read_record"] } })
      .where(and(
        eq(principalPermissionGrants.companyId, company.id),
        eq(principalPermissionGrants.principalId, agentB.id),
        eq(principalPermissionGrants.permissionKey, "tools:use"),
      ));
    expect(await decideFor(agentB.id)).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_explicit_grant",
    });

    // Reverting Agent B to default unscoped tools:use restores denial.
    await db
      .update(principalPermissionGrants)
      .set({ scope: null })
      .where(and(
        eq(principalPermissionGrants.companyId, company.id),
        eq(principalPermissionGrants.principalId, agentB.id),
        eq(principalPermissionGrants.permissionKey, "tools:use"),
      ));
    expect(await decideFor(agentB.id)).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });
  });

  it("removes app_gallery_finish bindings on app:<connectionId> when putConnectionInstalls removes an install target for a tool connection", async () => {
    const company = await createCompany(db);
    const ceo = await createAgent(db, company.id, { name: "CEO", role: "ceo" });
    const other = await createAgent(db, company.id, { name: "Engineer", role: "engineer" });
    await grantStandardAgentDefaults(company.id, ceo.id);
    await grantStandardAgentDefaults(company.id, other.id);

    const [application] = await db.insert(toolApplications).values({
      companyId: company.id,
      applicationKey: `app-gallery:make:${randomUUID()}`,
      name: "Make",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: company.id,
      applicationId: application!.id,
      uid: `make-${randomUUID().slice(0, 8)}`,
      name: "Make",
      transport: "mcp_remote",
      connectionPurpose: "tool",
      authKind: "oauth",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { url: "https://mcp.make.com", sourceTemplateKey: "make", connectionMethodKey: "mcp-oauth" },
      transportConfig: { url: "https://mcp.make.com", sourceTemplateKey: "make", connectionMethodKey: "mcp-oauth" },
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: company.id,
      applicationId: application!.id,
      connectionId: connection!.id,
      entryKind: "tool",
      name: "run_scenario",
      toolName: "run_scenario",
      title: "Run scenario",
      description: "Run a Make scenario",
      riskLevel: "write",
      isReadOnly: false,
      isWrite: true,
      isDestructive: false,
      status: "active",
      inputSchema: { type: "object", properties: {} },
      versionHash: "v1",
      schemaHash: "s1",
    }).returning();

    const accessSvc = toolAccessService(db);
    const policySvc = toolAccessPolicyService(db);

    // 1. Assign Make action as Allowed only to CEO via finishGalleryAppConnection.
    const finished = await accessSvc.finishGalleryAppConnection(company.id, connection!.id, {
      enabledCatalogEntryIds: [catalogEntry!.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [ceo.id] },
    });
    expect(finished.profileBindings).toEqual([
      expect.objectContaining({ targetType: "agent", targetId: ceo.id }),
    ]);

    // 2. Removing CEO's install via putConnectionInstalls must also remove the
    // app_gallery_finish binding on app:<connectionId> so the Permissions UI
    // cannot keep showing CEO as assigned while runtime denies execution.
    await accessSvc.putConnectionInstalls(connection!.id, { installs: [] });

    const profileAfterRemove = await accessSvc.getProfile(finished.profile.id, company.id);
    expect(profileAfterRemove.bindings).toEqual([]);
    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: ceo.id, agentId: ceo.id },
      request: { connectionId: connection!.id, catalogEntryId: catalogEntry!.id, toolName: "run_scenario" },
    })).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });

    // 3. Narrowing from all_agents (company app_gallery_finish binding) to a single
    // agent via putConnectionInstalls must also drop the company binding.
    await accessSvc.finishGalleryAppConnection(company.id, connection!.id, {
      enabledCatalogEntryIds: [catalogEntry!.id],
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    });
    await accessSvc.putConnectionInstalls(connection!.id, {
      installs: [{ targetType: "agent", targetId: ceo.id }],
    });

    const profileAfterNarrow = await accessSvc.getProfile(finished.profile.id, company.id);
    expect(profileAfterNarrow.bindings).toEqual([
      expect.objectContaining({ targetType: "agent", targetId: ceo.id }),
    ]);
    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: ceo.id, agentId: ceo.id },
      request: { connectionId: connection!.id, catalogEntryId: catalogEntry!.id, toolName: "run_scenario" },
    })).toMatchObject({ allowed: true, decision: "allow", reasonCode: "allow_profile" });
    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: other.id, agentId: other.id },
      request: { connectionId: connection!.id, catalogEntryId: catalogEntry!.id, toolName: "run_scenario" },
    })).toMatchObject({ allowed: false, decision: "deny", reasonCode: "deny_connection_not_installed" });
  });

  it("denies company-wide MCP/app-connector tools by default for low_trust_review agents unless explicitly assigned", async () => {
    const company = await createCompany(db);
    const standardAgent = await createAgent(db, company.id);
    const lowTrustAgent = await createAgent(db, company.id, {
      trustPreset: "low_trust_review",
      authorizationPolicy: {
        trustPreset: "low_trust_review",
        reviewPreset: {
          id: "low_trust_review",
          version: 1,
          rawOutputDisposition: "quarantine",
        },
        trustBoundary: {
          mode: "low_trust_review",
          companyId: company.id,
          projectIds: [randomUUID()],
        },
      },
    });
    const orgTool = await createTool(db, company.id);
    const explicitTool = await createTool(db, company.id, { toolName: "pull_request_read", riskLevel: "read" });
    const explicitWriteTool = await createTool(db, company.id, { toolName: "update_pull_request", riskLevel: "write" });
    const explicitDestructiveTool = await createTool(db, company.id, { toolName: "actions_run_trigger", riskLevel: "destructive" });
    const legacyTool = await createTool(db, company.id);

    // Give the low-trust agent an unscoped tools:use grant (matching default agent grants)
    // and add a company-wide allow policy to verify neither bypasses explicit assignment.
    await db.insert(principalPermissionGrants).values({
      companyId: company.id,
      principalType: "agent",
      principalId: lowTrustAgent.id,
      permissionKey: "tools:use",
      scope: null,
    });
    await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Company wide allow",
      policyType: "allow",
      enabled: true,
      priority: 100,
      selectors: { connectionId: orgTool.connection.id },
    });

    const accessSvc = toolAccessService(db);
    const policySvc = toolAccessPolicyService(db);

    // Install orgTool for all agents (company-wide default).
    await accessSvc.finishGalleryAppConnection(company.id, orgTool.connection.id, {
      enabledCatalogEntryIds: [orgTool.catalogEntry.id],
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    });

    // Install explicitTool (read), explicitWriteTool (write), and explicitDestructiveTool (destructive)
    // specifically for the low-trust agent, with all tools enabled (askFirstCatalogEntryIds: []).
    await accessSvc.finishGalleryAppConnection(company.id, explicitTool.connection.id, {
      enabledCatalogEntryIds: [explicitTool.catalogEntry.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [lowTrustAgent.id] },
    });
    await accessSvc.finishGalleryAppConnection(company.id, explicitWriteTool.connection.id, {
      enabledCatalogEntryIds: [explicitWriteTool.catalogEntry.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [lowTrustAgent.id] },
    });
    await accessSvc.finishGalleryAppConnection(company.id, explicitDestructiveTool.connection.id, {
      enabledCatalogEntryIds: [explicitDestructiveTool.catalogEntry.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [lowTrustAgent.id] },
    });
    // Also add a company-wide trust_rule for orgTool and explicit allow policy for explicitWriteTool
    // to verify neither bypasses low-trust containment.
    await db.insert(toolPolicies).values([
      {
        companyId: company.id,
        name: "Org trust rule",
        policyType: "trust_rule",
        enabled: true,
        priority: 50,
        selectors: { connectionId: orgTool.connection.id, catalogEntryId: orgTool.catalogEntry.id },
        config: {
          trustRule: {
            catalogVersionHash: orgTool.catalogEntry.versionHash,
            schemaHash: orgTool.catalogEntry.schemaHash,
          },
        },
      },
      {
        companyId: company.id,
        name: "Explicit write allow",
        policyType: "allow",
        enabled: true,
        priority: 80,
        selectors: { connectionId: explicitWriteTool.connection.id, catalogEntryId: explicitWriteTool.catalogEntry.id },
      },
    ]);

    // Company-wide default profile with defaultAction: "allow" covering legacyTool (no installs).
    const [companyAllowProfile] = await db.insert(toolProfiles).values({
      companyId: company.id,
      profileKey: "company-allow-all",
      name: "Company Allow All",
      status: "active",
      defaultAction: "allow",
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: company.id,
      profileId: companyAllowProfile!.id,
      targetType: "company",
      targetId: company.id,
    });

    // 1. Standard agent still inherits company-wide orgTool.
    const standardAssignments = await accessSvc.getEffectiveToolAssignmentsForAgent(company.id, standardAgent.id);
    expect(standardAssignments.installedConnections.map((c) => c.id)).toContain(orgTool.connection.id);
    expect(standardAssignments.allowedTools.map((t) => t.id)).toContain(orgTool.catalogEntry.id);
    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: standardAgent.id, agentId: standardAgent.id },
      request: { connectionId: orgTool.connection.id, catalogEntryId: orgTool.catalogEntry.id, toolName: orgTool.catalogEntry.toolName },
    })).toMatchObject({ allowed: true, decision: "allow" });

    // 2. Low-trust agent does NOT get company-wide orgTool or legacyTool in assignments or connections view,
    //    but DOES get explicitly installed connections.
    const lowTrustAssignments = await accessSvc.getEffectiveToolAssignmentsForAgent(company.id, lowTrustAgent.id);
    expect(new Set(lowTrustAssignments.installedConnections.map((c) => c.id))).toEqual(
      new Set([explicitTool.connection.id, explicitWriteTool.connection.id, explicitDestructiveTool.connection.id]),
    );
    expect(new Set(lowTrustAssignments.allowedTools.map((t) => t.id))).toEqual(
      new Set([explicitTool.catalogEntry.id, explicitWriteTool.catalogEntry.id, explicitDestructiveTool.catalogEntry.id]),
    );

    const lowTrustConnectionsView = await accessSvc.getEffectiveProfilesForAgent(company.id, lowTrustAgent.id, { view: "connections" });
    expect(new Set(lowTrustConnectionsView.installedConnections.map((c) => c.id))).toEqual(
      new Set([explicitTool.connection.id, explicitWriteTool.connection.id, explicitDestructiveTool.connection.id]),
    );
    expect(new Set(lowTrustConnectionsView.allowedConnectionIds)).toEqual(
      new Set([explicitTool.connection.id, explicitWriteTool.connection.id, explicitDestructiveTool.connection.id]),
    );

    // 3. Policy evaluation denies orgTool (even with trust_rule) and legacyTool for low-trust agent,
    //    allows explicitly installed read-only explicitTool, and requires human approval for
    //    explicitly installed write and destructive tools even when allow_profile / allow_policy match.
    const cache = new Map();
    await policySvc.prefetchEvaluationContext({
      companyId: company.id,
      agentId: lowTrustAgent.id,
      projectId: null,
      routineId: null,
      issueId: null,
      gatewayId: null,
      boundaryConnectionIds: [
        orgTool.connection.id,
        explicitTool.connection.id,
        explicitWriteTool.connection.id,
        explicitDestructiveTool.connection.id,
        legacyTool.connection.id,
      ],
    }, cache);

    for (const opts of [{}, { cache }]) {
      expect(await policySvc.decide({
        companyId: company.id,
        actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
        request: { connectionId: orgTool.connection.id, catalogEntryId: orgTool.catalogEntry.id, toolName: orgTool.catalogEntry.toolName },
      }, opts)).toMatchObject({
        allowed: false,
        decision: "deny",
        reasonCode: "deny_connection_not_installed",
      });

      expect(await policySvc.decide({
        companyId: company.id,
        actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
        request: { connectionId: legacyTool.connection.id, catalogEntryId: legacyTool.catalogEntry.id, toolName: legacyTool.catalogEntry.toolName },
      }, opts)).toMatchObject({
        allowed: false,
        decision: "deny",
        reasonCode: "deny_connection_not_installed",
      });

      expect(await policySvc.decide({
        companyId: company.id,
        actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
        request: { connectionId: explicitTool.connection.id, catalogEntryId: explicitTool.catalogEntry.id, toolName: explicitTool.catalogEntry.toolName },
      }, opts)).toMatchObject({
        allowed: true,
        decision: "allow",
        reasonCode: "allow_profile",
      });

      expect(await policySvc.decide({
        companyId: company.id,
        actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
        request: { connectionId: explicitWriteTool.connection.id, catalogEntryId: explicitWriteTool.catalogEntry.id, toolName: explicitWriteTool.catalogEntry.toolName },
      }, opts)).toMatchObject({
        allowed: false,
        decision: "require_approval",
        reasonCode: "requires_approval_policy",
      });

      expect(await policySvc.decide({
        companyId: company.id,
        actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
        request: { connectionId: explicitDestructiveTool.connection.id, catalogEntryId: explicitDestructiveTool.catalogEntry.id, toolName: explicitDestructiveTool.catalogEntry.toolName },
      }, opts)).toMatchObject({
        allowed: false,
        decision: "require_approval",
        reasonCode: "requires_approval_policy",
      });
    }

    // 4. A standard agent running under a low_trust_review run/issue policy also cannot use
    //    company-wide orgTool unless explicitly assigned to that agent.
    const issue = await createIssue(db, company.id, "Low-trust review task");
    const lowTrustRun = await createRun(db, company.id, standardAgent.id, {
      issueId: issue.id,
      executionPolicy: {
        trustPreset: "low_trust_review",
        authorizationPolicy: {
          trustPreset: "low_trust_review",
          trustBoundary: {
            mode: "low_trust_review",
            companyId: company.id,
            rootIssueId: issue.id,
            issueIds: [issue.id],
          },
        },
      },
    });
    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: standardAgent.id, agentId: standardAgent.id },
      runContext: { heartbeatRunId: lowTrustRun.id, issueId: issue.id },
      request: { connectionId: orgTool.connection.id, catalogEntryId: orgTool.catalogEntry.id, toolName: orgTool.catalogEntry.toolName },
    })).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });
  });

  it("allows task-scoped paperclip_github_chat review/comment tools for low_trust_review agents while keeping formal_review and generic write tools gated", async () => {
    const company = await createCompany(db);
    const lowTrustAgent = await createAgent(db, company.id, {
      trustPreset: "low_trust_review",
      authorizationPolicy: {
        trustPreset: "low_trust_review",
        reviewPreset: {
          id: "low_trust_review",
          version: 1,
          rawOutputDisposition: "quarantine",
        },
        trustBoundary: {
          mode: "low_trust_review",
          companyId: company.id,
          projectIds: [randomUUID()],
        },
      },
    });
    const allowedToolNames = [
      "begin_review",
      "submit_review",
      "comment",
      "update_comment",
      "publish_artifact",
    ] as const;
    const allowedGitHubTools = await Promise.all(
      allowedToolNames.map((toolName) => createTool(db, company.id, { toolName, riskLevel: "write" })),
    );
    const formalReviewTool = await createTool(db, company.id, { toolName: "formal_review", riskLevel: "write" });
    const uninstalledGitHubTool = await createTool(db, company.id, { toolName: "begin_review", riskLevel: "write" });
    const externalMcpCommentTool = await createTool(db, company.id, { toolName: "comment", riskLevel: "write" });

    const accessSvc = toolAccessService(db);
    const policySvc = toolAccessPolicyService(db);

    for (const tool of [...allowedGitHubTools, formalReviewTool, externalMcpCommentTool]) {
      await accessSvc.finishGalleryAppConnection(company.id, tool.connection.id, {
        enabledCatalogEntryIds: [tool.catalogEntry.id],
        askFirstCatalogEntryIds: [],
        access: { agentIds: [lowTrustAgent.id] },
      });
    }
    await accessSvc.finishGalleryAppConnection(company.id, uninstalledGitHubTool.connection.id, {
      enabledCatalogEntryIds: [uninstalledGitHubTool.catalogEntry.id],
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    });

    for (const tool of allowedGitHubTools) {
      expect(await policySvc.decide({
        companyId: company.id,
        actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
        request: {
          connectionId: tool.connection.id,
          catalogEntryId: tool.catalogEntry.id,
          toolName: `github_bot:${tool.catalogEntry.toolName}`,
          upstreamToolName: tool.catalogEntry.toolName,
          providerType: "paperclip_github_chat",
          riskLevel: "write",
          sideEffecting: true,
        },
      })).toMatchObject({
        allowed: true,
        decision: "allow",
        reasonCode: "allow_profile",
      });
    }

    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
      request: {
        connectionId: formalReviewTool.connection.id,
        catalogEntryId: formalReviewTool.catalogEntry.id,
        toolName: "github_bot:formal_review",
        upstreamToolName: "formal_review",
        providerType: "paperclip_github_chat",
        riskLevel: "write",
        sideEffecting: true,
      },
    })).toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
    });

    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
      request: {
        connectionId: externalMcpCommentTool.connection.id,
        catalogEntryId: externalMcpCommentTool.catalogEntry.id,
        toolName: "comment",
        upstreamToolName: "comment",
        providerType: "mcp_remote_http",
        riskLevel: "write",
        sideEffecting: true,
      },
    })).toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
    });

    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
      request: {
        connectionId: uninstalledGitHubTool.connection.id,
        catalogEntryId: uninstalledGitHubTool.catalogEntry.id,
        toolName: "github_bot:begin_review",
        upstreamToolName: "begin_review",
        providerType: "paperclip_github_chat",
        riskLevel: "write",
        sideEffecting: true,
      },
    })).toMatchObject({
      allowed: false,
      decision: "deny",
      reasonCode: "deny_connection_not_installed",
    });

    const notebookCreatePageTool = await createTool(db, company.id, { toolName: "notebook_create_page", riskLevel: "write" });
    const notebookTrustRuleTool = await createTool(db, company.id, { toolName: "notebook_update_page", riskLevel: "write" });
    const broadPolicyTool = await createTool(db, company.id, { toolName: "notebook_delete_page", riskLevel: "write" });
    const agentAuthoredPolicyTool = await createTool(db, company.id, { toolName: "notebook_publish_page", riskLevel: "write" });
    for (const tool of [notebookCreatePageTool, notebookTrustRuleTool, broadPolicyTool, agentAuthoredPolicyTool]) {
      await accessSvc.finishGalleryAppConnection(company.id, tool.connection.id, {
        enabledCatalogEntryIds: [tool.catalogEntry.id],
        askFirstCatalogEntryIds: [],
        access: { agentIds: [lowTrustAgent.id] },
      });
    }

    await db.insert(toolPolicies).values([
      {
        companyId: company.id,
        name: "Human agent-tool allow",
        policyType: "allow",
        enabled: true,
        priority: 40,
        createdByUserId: "human-owner-1",
        selectors: {
          agentId: lowTrustAgent.id,
          connectionId: notebookCreatePageTool.connection.id,
          catalogEntryId: notebookCreatePageTool.catalogEntry.id,
        },
      },
      {
        companyId: company.id,
        name: "Human agent-tool trust rule",
        policyType: "trust_rule",
        enabled: true,
        priority: 40,
        createdByUserId: "human-owner-1",
        selectors: {
          agentId: lowTrustAgent.id,
          connectionId: notebookTrustRuleTool.connection.id,
          catalogEntryId: notebookTrustRuleTool.catalogEntry.id,
        },
        config: {
          trustRule: {
            catalogVersionHash: notebookTrustRuleTool.catalogEntry.versionHash,
            schemaHash: notebookTrustRuleTool.catalogEntry.schemaHash,
          },
        },
      },
      {
        companyId: company.id,
        name: "Human connection-wide allow without tool pin",
        policyType: "allow",
        enabled: true,
        priority: 40,
        createdByUserId: "human-owner-1",
        selectors: {
          agentId: lowTrustAgent.id,
          connectionId: broadPolicyTool.connection.id,
        },
      },
      {
        companyId: company.id,
        name: "Agent-authored allow",
        policyType: "allow",
        enabled: true,
        priority: 40,
        createdByAgentId: lowTrustAgent.id,
        selectors: {
          agentId: lowTrustAgent.id,
          connectionId: agentAuthoredPolicyTool.connection.id,
          catalogEntryId: agentAuthoredPolicyTool.catalogEntry.id,
        },
      },
    ]);

    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
      request: {
        connectionId: notebookCreatePageTool.connection.id,
        catalogEntryId: notebookCreatePageTool.catalogEntry.id,
        toolName: "notebook_create_page",
        upstreamToolName: "notebook_create_page",
        providerType: "mcp_remote_http",
        riskLevel: "write",
        sideEffecting: true,
      },
    })).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_policy",
    });

    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
      request: {
        connectionId: notebookTrustRuleTool.connection.id,
        catalogEntryId: notebookTrustRuleTool.catalogEntry.id,
        toolName: "notebook_update_page",
        upstreamToolName: "notebook_update_page",
        providerType: "mcp_remote_http",
        riskLevel: "write",
        sideEffecting: true,
      },
    })).toMatchObject({
      allowed: true,
      decision: "allow",
      reasonCode: "allow_trust_rule",
    });

    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
      request: {
        connectionId: broadPolicyTool.connection.id,
        catalogEntryId: broadPolicyTool.catalogEntry.id,
        toolName: "notebook_delete_page",
        upstreamToolName: "notebook_delete_page",
        providerType: "mcp_remote_http",
        riskLevel: "write",
        sideEffecting: true,
      },
    })).toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
    });

    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
      request: {
        connectionId: agentAuthoredPolicyTool.connection.id,
        catalogEntryId: agentAuthoredPolicyTool.catalogEntry.id,
        toolName: "notebook_publish_page",
        upstreamToolName: "notebook_publish_page",
        providerType: "mcp_remote_http",
        riskLevel: "write",
        sideEffecting: true,
      },
    })).toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
    });

    const [humanPolicyForAgentEdit] = await db.insert(toolPolicies).values({
      companyId: company.id,
      name: "Human allow before agent edit",
      policyType: "allow",
      enabled: true,
      priority: 40,
      createdByUserId: "human-owner-1",
      selectors: {
        agentId: lowTrustAgent.id,
        connectionId: broadPolicyTool.connection.id,
      },
    }).returning();

    const editedByAgent = await policySvc.updatePolicy({
      companyId: company.id,
      policyId: humanPolicyForAgentEdit!.id,
      body: {
        selectors: {
          agentId: lowTrustAgent.id,
          connectionId: broadPolicyTool.connection.id,
          catalogEntryId: broadPolicyTool.catalogEntry.id,
        },
      },
      managementContext: {
        actor: { type: "agent", agentId: lowTrustAgent.id, companyId: company.id },
        responsibleUserId: null,
        resource: { companyId: company.id, operation: "PATCH /companies/:companyId/tools/policies/:policyId" },
        workContext: { runId: null, issueId: null, projectId: null },
        decision: { allowed: true, reason: "test" },
        audit: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
        reauthorize: async () => {},
      } as never,
    });
    expect(editedByAgent.createdByUserId).toBeNull();
    expect(editedByAgent.createdByAgentId).toBe(lowTrustAgent.id);

    expect(await policySvc.decide({
      companyId: company.id,
      actor: { actorType: "agent", actorId: lowTrustAgent.id, agentId: lowTrustAgent.id },
      request: {
        connectionId: broadPolicyTool.connection.id,
        catalogEntryId: broadPolicyTool.catalogEntry.id,
        toolName: "notebook_delete_page",
        upstreamToolName: "notebook_delete_page",
        providerType: "mcp_remote_http",
        riskLevel: "write",
        sideEffecting: true,
      },
    })).toMatchObject({
      allowed: false,
      decision: "require_approval",
      reasonCode: "requires_approval_policy",
    });
  });
});

import { subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  aiProviderDefaults,
  agentWakeupRequests,
  issueComments,
  companies,
  companyMemberships,
  principalPermissionGrants,
  companySecretBindings,
  companySecrets,
  connectionGrantDelegations,
  connectionGrantMembers,
  connectionGrants,
  createDb,
  databaseStatementCount,
  goals,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  plugins,
  toolApplications,
  toolCatalogEntries,
  connectionIntentDeliveries,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfiles,
  toolPolicies,
  toolProfileEntries,
  userSecretDefinitions,
} from "@paperclipai/db";
import {
  pluginAppSlug,
  pluginManifestV1Schema,
  setPluginAppDefinitions,
  type PaperclipPluginManifestV1,
} from "@paperclipai/shared";
import { createRuntimeToolsToken, type RuntimeToolsTokenClaims } from "../runtime-tools-token.js";
import { runtimeConnectionIntentRoutes, wakeConnectionIntentAfterResolution } from "../routes/connection-intents.js";
import { connectionIntentDeliveryService } from "../services/connection-intent-delivery.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { materializeNativeInteractionResponses } from "../services/native-runtime/native-interaction-bridge.js";
import { toolAccessService } from "../services/tool-access.js";
import { toolAccessPolicyService } from "../services/tool-access-policy.js";
import { connectionIntentService } from "../services/connection-intents.js";
import { grantConnectionAgentTools } from "../services/connection-agent-access.js";
import { connectionManagementService, createCapabilityProbeScope } from "../services/connection-management.js";
import { resolveManagedGitHubIdentitySelection } from "../services/git-credentials.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { attentionService } from "../services/attention.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { recordingDb } from "./helpers/tool-gateway-listing-fixture.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("wakeConnectionIntentAfterResolution", () => {
  it("preserves the fresh-session fence for repaired provider authentication", async () => {
    const wakeup = vi.fn().mockResolvedValue(null);
    await wakeConnectionIntentAfterResolution({ wakeup } as Parameters<typeof wakeConnectionIntentAfterResolution>[0], {
      loaded: { issue: { id: "issue-1", assigneeAgentId: "agent-1", status: "in_progress" }, interaction: { id: "interaction-1", payload: { purpose: "ai" } } },
      status: "accepted", actorId: "user-1",
    });
    expect(wakeup.mock.calls[0][1].contextSnapshot).toMatchObject({ forceFreshSession: true });
    expect(wakeup.mock.calls[0][1].contextSnapshot.refreshTools).toBeUndefined();
  });
  it("preserves resolved interaction evidence in the queued run snapshot", async () => {
    const wakeup = vi.fn().mockResolvedValue(null);
    await wakeConnectionIntentAfterResolution(
      { wakeup } as Parameters<typeof wakeConnectionIntentAfterResolution>[0],
      {
        loaded: {
          issue: { id: "issue-1", assigneeAgentId: "agent-1", status: "in_progress" },
          interaction: {
            id: "interaction-1",
            resolvedAt: "2026-08-28T13:30:00.000Z",
          },
        },
        status: "accepted",
        actorId: "user-1",
      },
    );

    expect(wakeup).toHaveBeenCalledWith("agent-1", expect.objectContaining({
      contextSnapshot: expect.objectContaining({
        interactionId: "interaction-1",
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
        interactionResolvedAt: "2026-08-28T13:30:00.000Z",
        mutation: "interaction",
        wakeReason: "issue_commented",
        refreshTools: true,
      }),
    }));
    expect(wakeup.mock.calls[0][1].contextSnapshot.forceFreshSession).toBeUndefined();
  });
});

describeEmbeddedPostgres("connectionIntentService", () => {
  let db!: ReturnType<typeof createDb>;
  let connectionString!: string;
  let cleanup: (() => Promise<void>) | undefined;
  let claims!: RuntimeToolsTokenClaims;
  let runId!: string;

  beforeAll(async () => {
    const tempDb = await startEmbeddedPostgresTestDatabase("paperclip-connection-intents-");
    cleanup = tempDb.cleanup;
    connectionString = tempDb.connectionString;
    db = createDb(connectionString);
    const companyId = randomUUID();
    const agentId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Connection tests",
      issuePrefix: "CONN",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Responsible user", email: "responsible@example.test", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "responsible-user",
      status: "active",
      membershipRole: "member",
    });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Connect a service",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Researcher",
      role: "researcher",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Read Notion",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      responsibleUserId: "responsible-user",
      contextSnapshot: { issueId },
    });
    claims = {
      sub: agentId,
      company_id: companyId,
      run_id: runId,
      responsible_user_id: "responsible-user",
      scope: "connection_intents",
      iat: 1,
      exp: 2,
      instance_id: "test",
    };
  }, 20_000);

  afterAll(async () => {
    await cleanup?.();
  });

  async function waitForBlockedMembershipLock() {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const [waiting] = await db.execute<{ waiting: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1
          FROM pg_stat_activity
          WHERE state = 'active'
            AND wait_event_type = 'Lock'
            AND query ILIKE '%company_memberships%'
            AND query ILIKE '%for update%'
        ) AS waiting
      `);
      if (waiting?.waiting) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  it("authorizes a broad search's actor once instead of once per matched service", async () => {
    const recorder = recordingDb(db);
    const result = await connectionIntentService(recorder.db).search(claims, "google");
    expect(result.results.length).toBeGreaterThan(10);
    // Every returned catalog result still describes its management capability.
    for (const item of result.results.filter((entry) => entry.source === "catalog")) {
      for (const method of item.methods) expect(method).toHaveProperty("management.allowed");
    }
    const count = (pattern: RegExp) => recorder.statements.filter((statement) => pattern.test(statement)).length;
    // Capturing the run identity locks the task row; one capture serves every probe.
    expect(count(/from "issues" where .* for no key update/s)).toBe(1);
    // Before probes shared their actor reads, this search issued 293 statements.
    expect(recorder.statements.length).toBeLessThan(120);
  });

  it("shares a probe scope's actor reads only between capability probes", async () => {
    const recorder = recordingDb(db);
    const management = connectionManagementService(recorder.db);
    const actor = { type: "agent" as const, companyId: claims.company_id, agentId: claims.sub, runId, onBehalfOfUserId: claims.responsible_user_id };
    const scope = createCapabilityProbeScope(actor);
    const resource = (provider: string) => ({ type: "connection_management" as const, companyId: claims.company_id, purpose: "tool" as const,
      provider, operation: "configure" });
    const identityCaptures = () => recorder.statements.filter((statement) => /from "issues" where .* for no key update/s.test(statement)).length;
    await management.capability(actor, "connections:configure", resource("notion"), { probeScope: scope });
    await management.capability(actor, "connections:configure", resource("linear"), { probeScope: scope });
    expect(identityCaptures()).toBe(1);
    // A mutation or a human continuation always authorizes afresh.
    await management.authorize(actor, "connections:configure", resource("notion"), { probeScope: scope }).catch(() => undefined);
    expect(identityCaptures()).toBe(2);
    await management.capability(actor, "connections:configure", resource("notion"), { probeScope: scope, afterHumanAction: true });
    expect(recorder.statements.filter((statement) => /^select "id", "company_id", "name", "role", "title"/.test(statement)).length).toBe(3);
  });

  it("searches first-party definitions without leaking run identity", async () => {
    const result = await connectionIntentService(db).search(claims, "notion");
    expect(result.results).toEqual([
      expect.objectContaining({ service: "notion", state: "available" }),
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("responsible-user");
    expect(serialized).not.toContain(claims.sub);
  });

  it("tells the agent to configure a single match only when the person asked to set it up", async () => {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const issueId = String(run!.contextSnapshot?.issueId);
    const say = (body: string) => db.insert(issueComments).values({
      companyId: claims.company_id, issueId, authorUserId: "responsible-user", body,
      createdAt: new Date(Date.now() + 1000),
    }).returning().then(rows => rows[0]!);
    const said: string[] = [];
    try {
      for (const body of ["Read my Notion and tell me the latest on the launch.", "What is the easiest way to connect Notion here?",
        "Connect Slack, then read my Notion."]) {
        said.push((await say(body)).id);
        const result = await connectionIntentService(db).search(claims, "Notion");
        expect(result.results).toEqual([expect.objectContaining({ service: "notion", state: "available" })]);
        expect(result.instruction).not.toMatch(/^The person asked you to set up/);
        expect(result.instruction).toContain("call connection_request with service notion");
        expect(result.instruction).toMatch(/\[Connect Notion\]\(\/[A-Z0-9]+\/apps\/connect\?source=notion\)/);
        expect(result.instruction).toContain("Do not create a connection or a saved draft yourself");
      }
      said.push((await say("Connect Notion, then continue the launch summary here.")).id);
      const requested = await connectionIntentService(db).search(claims, "Notion");
      expect(requested.instruction).toMatch(/^The person asked you to set up this connection\. If method\.management\.allowed, use search_api\/call_api/);
    } finally {
      await db.delete(issueComments).where(inArray(issueComments.id, said));
    }
  });

  it("always discovers GitHub review bots while keeping experimental chat connectors gated", async () => {
    const settings = instanceSettingsService(db);
    const previous = await settings.getExperimental();
    const service = connectionIntentService(db);
    try {
      await settings.updateExperimental({ enableChatConnectors: false });
      expect((await service.search(claims, "github")).results).toEqual(expect.arrayContaining([
        expect.objectContaining({ service: "github-code-review-bot" }),
        expect.objectContaining({ service: "github" }),
      ]));
      expect((await service.search(claims, "speko")).results).toEqual(expect.arrayContaining([
        expect.objectContaining({ service: "speko", state: "available" }),
      ]));
      expect((await service.search(claims, "slack")).results.some(item =>
        item.methods.some(method => method.purpose === "channel"))).toBe(false);
    } finally {
      await settings.updateExperimental({
        enableChatConnectors: previous.enableChatConnectors,
      });
    }
  });

  it("names the instance setting and its page when a requested chat channel is turned off", async () => {
    const settings = instanceSettingsService(db);
    const previous = await settings.getExperimental();
    const service = connectionIntentService(db);
    try {
      await settings.updateExperimental({ enableChatConnectors: false });
      expect((await service.search(claims, "iMessage chat messaging with a contact")).results.find(item => item.service === "imessage-photon")?.state).toBe("unavailable");
      const off = await service.search(claims, "iMessage");
      const imessage = off.results.find(item => item.service === "imessage-photon");
      expect(imessage).toMatchObject({ state: "unavailable", methods: [] });
      expect(imessage?.reason).toMatch(/\[Experimental settings\]\(\/[A-Z0-9]+\/company\/settings\/instance\/experimental\)/);
      expect(off.instruction).toContain("Explain the reason");
      expect((await service.search(claims, "slack")).results.find(item => item.service === "slack")?.state).toBe("available");
      expect((await service.search(claims, "slackbot")).results.find(item => item.service === "slackbot")).toMatchObject({ state: "unavailable", methods: [] });
      expect((await service.search(claims, "discord")).results.some(item => item.service === "discord" && item.state === "unavailable")).toBe(false);
      const partial = await service.search(claims, "imess");
      expect(partial.results.map(item => item.service)).toEqual(["imessage-photon"]);
      expect(partial.instruction).toContain("Explain the reason");
      await settings.updateExperimental({ enableChatConnectors: true });
      const on = (await service.search(claims, "iMessage")).results.find(item => item.service === "imessage-photon");
      expect(on?.state).not.toBe("unavailable");
      expect(on?.methods.some(method => method.purpose === "channel")).toBe(true);
      const slackbotOn = (await service.search(claims, "slackbot")).results.find(item => item.service === "slackbot");
      expect(slackbotOn?.state).toBe("available");
      expect(slackbotOn?.methods.some(method => method.purpose === "channel")).toBe(true);

      // Cloud posture (enableChatConnectors: true, enableMicrosoftTeamsBot: false):
      // Microsoft Teams Bot stays hidden while aggregator Microsoft Teams remains discoverable.
      await settings.updateExperimental({ enableChatConnectors: true, enableMicrosoftTeamsBot: false });
      const teamsToolsOff = await service.search(claims, "Microsoft Teams");
      expect(teamsToolsOff.results.some(item => item.service === "microsoft-teams-bot")).toBe(false);
      expect(teamsToolsOff.results.some(item => item.aggregator?.targetService === "microsoft-teams")).toBe(true);
      const teamsBotOff = await service.search(claims, "Microsoft Teams Bot");
      expect(teamsBotOff.results.some(item => item.service === "microsoft-teams-bot")).toBe(false);

      // Teams-only opt-in (enableChatConnectors: false, enableMicrosoftTeamsBot: true):
      // Microsoft Teams Bot is discoverable while aggregator Microsoft Teams routes also remain discoverable.
      await settings.updateExperimental({ enableChatConnectors: false, enableMicrosoftTeamsBot: true });
      const teamsBotOn = await service.search(claims, "Microsoft Teams Bot");
      const nativeTeamsBot = teamsBotOn.results.find(item => item.service === "microsoft-teams-bot");
      expect(nativeTeamsBot?.state).toBe("available");
      expect(nativeTeamsBot?.methods).toEqual([
        expect.objectContaining({
          key: "chat-agent",
          purpose: "channel",
          setupPath: expect.stringContaining("provider=microsoft-teams"),
        }),
      ]);
      const teamsToolsOn = await service.search(claims, "Microsoft Teams");
      expect(teamsToolsOn.results.some(item => item.aggregator?.targetService === "microsoft-teams")).toBe(true);
    } finally {
      await settings.updateExperimental({
        enableChatConnectors: previous.enableChatConnectors,
        enableMicrosoftTeamsBot: previous.enableMicrosoftTeamsBot,
      });
    }
  });

  it("groups saved microsoft-teams chat connections under microsoft-teams-bot instead of connection:<id>", async () => {
    const settings = instanceSettingsService(db);
    const previous = await settings.getExperimental();
    const service = connectionIntentService(db);
    const [application] = await db.insert(toolApplications).values({
      companyId: claims.company_id,
      applicationKey: `chat:microsoft-teams:${randomUUID()}`,
      name: "Microsoft Teams",
      type: "chat",
      status: "active",
      metadata: { sourceTemplateKey: "microsoft-teams", purpose: "channel" },
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: claims.company_id,
      applicationId: application!.id,
      name: "Maya · Microsoft Teams",
      uid: `chat-microsoft-teams-${randomUUID()}`,
      connectionKind: "managed",
      connectionPurpose: "channel",
      ownership: "customer",
      transport: "chat_sdk",
      authKind: "api_key",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { provider: "microsoft-teams" },
      transportConfig: {},
    }).returning();
    const [grant] = await db.insert(connectionGrants).values({
      companyId: claims.company_id,
      connectionId: connection!.id,
      kind: "organization",
      status: "active",
      isDefault: true,
    }).returning();
    try {
      await settings.updateExperimental({ enableChatConnectors: true, enableMicrosoftTeamsBot: false });
      const offSearch = await service.search(claims, "Microsoft Teams Bot");
      expect(offSearch.results.some(item => item.service === "microsoft-teams-bot")).toBe(false);
      expect(offSearch.results.some(item => item.service === `connection:${connection!.id}`)).toBe(false);

      await settings.updateExperimental({ enableChatConnectors: false, enableMicrosoftTeamsBot: true });
      const onSearch = await service.search(claims, "Microsoft Teams Bot");
      expect(onSearch.results.some(item => item.service === `connection:${connection!.id}`)).toBe(false);
      const grouped = onSearch.results.find(item => item.service === "microsoft-teams-bot");
      expect(grouped).toBeDefined();
      expect(grouped?.state).not.toBe("unavailable");
    } finally {
      await db.delete(connectionGrants).where(eq(connectionGrants.id, grant!.id));
      await db.delete(toolConnections).where(eq(toolConnections.id, connection!.id));
      await db.delete(toolApplications).where(eq(toolApplications.id, application!.id));
      await settings.updateExperimental({
        enableChatConnectors: previous.enableChatConnectors,
        enableMicrosoftTeamsBot: previous.enableMicrosoftTeamsBot,
      });
    }
  });

  it("points a service the catalog does not list at the secure own-server setup page", async () => {
    const ranked = await connectionIntentService(db).search(claims, "Synthetic notes service connect my account with an API key");
    expect(ranked.results.length).toBeGreaterThan(1);
    expect(ranked.instruction).toMatch(/^These are ranked connection matches[\s\S]*\[Connect your own MCP server\]\(\/[A-Z0-9]+\/apps\/byo\)/);
    expect(ranked.instruction).toMatch(/for a catalog app \(a service without the connection: prefix\), link its setup page as \[Connect <app name>\]\(\/[A-Z0-9]+\/apps\/connect\?source=<service>\) instead, because connection_request ends your turn[\s\S]*A saved connection \(service connection:<id>\) has no catalog setup page: use connection_request for it\./);
    const result = await connectionIntentService(db).search(claims, "Synthetic notes service");
    expect(result.instruction).toMatch(/\[Connect your own MCP server\]\(\/[A-Z0-9]+\/apps\/byo\)/);
    expect(result.instruction).toContain("Do not create the connection yourself, ask for the key in chat");
  });

  it("creates one addressed request, resolves after install, and then reports ready for the responsible user", async () => {
    const service = connectionIntentService(db);
    const first = await service.request(claims, "notion");
    const repeated = await service.request(claims, "notion");
    expect(repeated.interactionId).toBe(first.interactionId);
    const [row] = await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, first.interactionId!));
    expect(row).toMatchObject({
      kind: "connection_intent",
      addresseeUserId: "responsible-user",
      sourceRunId: runId,
      status: "pending",
    });

    const [application] = await db.insert(toolApplications).values({
      companyId: claims.company_id,
      applicationKey: `notion-${randomUUID()}`,
      name: "Notion",
      type: "mcp_http",
      status: "active",
      metadata: { sourceTemplateKey: "notion" },
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: claims.company_id,
      applicationId: application!.id,
      name: "Responsible user's Notion",
      uid: `notion/${randomUUID()}`,
      transport: "mcp_remote",
      authKind: "api_key",
      credentialPolicy: "per_user",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { sourceTemplateKey: "notion" },
      transportConfig: { sourceTemplateKey: "notion" },
    }).returning();
    const [grant] = await db.insert(connectionGrants).values({
      companyId: claims.company_id,
      connectionId: connection!.id,
      kind: "user",
      subjectUserId: claims.responsible_user_id,
      status: "active",
      isDefault: false,
    }).returning();
    const [otherAgent] = await db.insert(agents).values({
      companyId: claims.company_id,
      name: "Existing Notion user",
      role: "researcher",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }).returning();
    await db.insert(toolConnectionInstalls).values({
      companyId: claims.company_id,
      connectionId: connection!.id,
      targetType: "agent",
      targetId: otherAgent!.id,
    });

    await expect(service.complete(first.interactionId!, connection!.id, "someone-else"))
      .rejects.toThrow("Only the addressed user");
    expect(await db.select().from(connectionGrantDelegations)).toHaveLength(0);
    expect(await db.select().from(issueThreadInteractions).where(
      eq(issueThreadInteractions.id, first.interactionId!),
    )).toEqual([expect.objectContaining({ status: "pending" })]);

    const [profile] = await db.insert(toolProfiles).values({ companyId: claims.company_id, name: "Notion reads", profileKey: "notion-reads", defaultAction: "allow", status: "active" }).returning();
    await db.insert(toolProfileBindings).values({ companyId: claims.company_id, profileId: profile!.id, targetType: "agent", targetId: claims.sub });
    await db.insert(toolCatalogEntries).values({ companyId: claims.company_id, connectionId: connection!.id, toolName: "notion-read", name: "notion-read", versionHash: "fixture-v1", status: "active", entryKind: "tool" });
    const resolved = await service.complete(
      first.interactionId!,
      connection!.id,
      claims.responsible_user_id,
    );
    expect(resolved).toMatchObject({
      status: "accepted",
      result: { outcome: "connected", connectionId: connection!.id },
    });
    expect(await db.select().from(connectionGrantDelegations).where(
      eq(connectionGrantDelegations.grantId, grant!.id),
    )).toEqual([
      expect.objectContaining({
        agentId: claims.sub,
        createdByUserId: claims.responsible_user_id,
      }),
    ]);
    const installs = await db.select().from(toolConnectionInstalls).where(
      eq(toolConnectionInstalls.connectionId, connection!.id),
    );
    expect(installs).toHaveLength(2);
    expect(installs).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetType: "agent", targetId: claims.sub }),
      expect.objectContaining({ targetType: "agent", targetId: otherAgent!.id }),
    ]));

    // A task-bound run already carries the responsible user's identity. The
    // standing delegation created by an agent-initiated setup is only needed
    // for future automated runs that have no responsible user.
    await db.delete(connectionGrantDelegations).where(eq(connectionGrantDelegations.grantId, grant!.id));

    const continuationRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: continuationRunId,
      companyId: claims.company_id,
      agentId: claims.sub,
      status: "running",
      responsibleUserId: claims.responsible_user_id,
      contextSnapshot: { issueId: row!.issueId },
    });
    const continuationClaims: RuntimeToolsTokenClaims = {
      ...claims,
      run_id: continuationRunId,
    };
    const readySearch = await service.search(continuationClaims, "notion");
    expect(readySearch.results).toEqual([
      expect.objectContaining({ service: "notion", state: "ready", connectionId: connection!.id }),
    ]);

    const [dedicatedConnection] = await db.insert(toolConnections).values({
      companyId: claims.company_id,
      applicationId: application!.id,
      name: "Researcher's dedicated Notion",
      uid: `notion/${randomUUID()}`,
      transport: "mcp_remote",
      authKind: "api_key",
      credentialPolicy: "per_agent",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { sourceTemplateKey: "notion" },
      transportConfig: { sourceTemplateKey: "notion" },
    }).returning();
    await db.insert(connectionGrants).values({
      companyId: claims.company_id,
      connectionId: dedicatedConnection!.id,
      kind: "agent",
      subjectAgentId: claims.sub,
      status: "active",
      isDefault: false,
    });
    await db.insert(toolConnectionInstalls).values({
      companyId: claims.company_id,
      connectionId: dedicatedConnection!.id,
      targetType: "agent",
      targetId: claims.sub,
    });

    await db.insert(toolCatalogEntries).values({ companyId: claims.company_id, connectionId: dedicatedConnection!.id, toolName: "notion-read", name: "notion-read", versionHash: "fixture-v1", status: "active", entryKind: "tool" });
    const dedicatedSearch = await service.search(continuationClaims, "notion");
    expect(dedicatedSearch.results).toEqual([
      expect.objectContaining({ service: "notion", state: "ready", connectionId: dedicatedConnection!.id }),
    ]);
    const readyRequest = await service.request(continuationClaims, "notion");
    expect(readyRequest).toMatchObject({
      state: "ready",
      interactionId: null,
      connectionId: dedicatedConnection!.id,
    });
    expect(await db.select().from(issueThreadInteractions)).toHaveLength(1);
    await expect(service.complete(first.interactionId!, connection!.id, claims.responsible_user_id)).resolves.toMatchObject({ status: "accepted" });
    expect(await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.interactionId, first.interactionId!))).toHaveLength(1);
    await expect(service.request(claims, "unknown-service"))
      .rejects.toThrow("was not found");
    expect((await service.search(claims, "github")).results).toEqual([
      expect.objectContaining({ service: "github", state: "available" }),
      expect.objectContaining({ service: "github-code-review-bot", state: "available" }),
      expect.objectContaining({ service: "github-copilot", state: "available" }),
    ]);
    await expect(service.request(claims, "github")).resolves.toMatchObject({
      state: "needs_user_action",
      connectionId: null,
    });
  });

  it("separates GitHub runtime discovery from tool setup options", async () => {
    const service = connectionIntentService(db);
    const search = await service.search(claims, "github");
    const github = search.results.find((result) => result.service === "github");
    expect(github).toEqual(
      expect.objectContaining({
        methods: [
          expect.objectContaining({
            key: "mcp-key",
            label: "Personal access token (advanced)",
            auth: "api_key",
            purpose: "tool",
          }),
          expect.objectContaining({
            key: "github-app",
            label: "GitHub App (Bot identity)",
            auth: "api_key",
            purpose: "tool",
          }),
        ],
      }),
    );
    const copilot = search.results.find((result) => result.service === "github-copilot");
    expect(copilot).toEqual(
      expect.objectContaining({
        methods: [
          expect.objectContaining({
            key: "copilot-token",
            purpose: "ai",
            setupPath: expect.stringMatching(/\/apps\/connect\?source=github-copilot$/),
          }),
        ],
      }),
    );
    expect(github?.methods.map((method) => method.key)).not.toContain(
      "chat-agent",
    );

    await expect(service.request(claims, "discord")).rejects.toThrow(
      "is not available",
    );

    const request = await service.request(claims, "github");
    const setup = await service.setupOptions(request.interactionId!);
    expect(setup.service.methods).toEqual([
      expect.objectContaining({
        key: "mcp-key",
        label: "Personal access token (advanced)",
        auth: "api_key",
      }),
      expect.objectContaining({
        key: "github-app",
        label: "GitHub App (Bot identity)",
        auth: "api_key",
      }),
    ]);
    expect(setup.service.methods.map((method) => method.key)).not.toContain(
      "chat-agent",
    );
    expect(setup.service.methods.map((method) => method.key)).not.toContain("copilot-token");
  });

  it("serializes OAuth intent completion behind addressed-user membership revocation", async () => {
    const raceCompanyId = randomUUID();
    const raceAgentId = randomUUID();
    const raceGoalId = randomUUID();
    const raceIssueId = randomUUID();
    const raceRunId = randomUUID();
    const raceUserId = `race-user-${randomUUID()}`;
    await db.insert(companies).values({
      id: raceCompanyId,
      name: "Connection intent authority race",
      issuePrefix: `RACE${randomUUID().slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId: raceCompanyId,
      principalType: "user",
      principalId: raceUserId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(goals).values({
      id: raceGoalId,
      companyId: raceCompanyId,
      title: "Connect Notion during authority race",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: raceAgentId,
      companyId: raceCompanyId,
      name: "Race agent",
      role: "researcher",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: raceIssueId,
      companyId: raceCompanyId,
      goalId: raceGoalId,
      title: "Use Notion",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: raceAgentId,
    });
    await db.insert(heartbeatRuns).values({
      id: raceRunId,
      companyId: raceCompanyId,
      agentId: raceAgentId,
      status: "running",
      responsibleUserId: raceUserId,
      contextSnapshot: { issueId: raceIssueId },
    });
    const raceClaims: RuntimeToolsTokenClaims = {
      sub: raceAgentId,
      company_id: raceCompanyId,
      run_id: raceRunId,
      responsible_user_id: raceUserId,
      scope: "connection_intents",
      iat: 1,
      exp: 2,
      instance_id: "test",
    };
    const completionDb = createDb(connectionString, { maxConnections: 1 });
    const revocationDb = createDb(connectionString, { maxConnections: 1 });
    const service = connectionIntentService(completionDb);
    const pending = await service.request(raceClaims, "notion");
    const [application] = await db.insert(toolApplications).values({
      companyId: raceClaims.company_id,
      applicationKey: `notion-race-${randomUUID()}`,
      name: "Notion",
      type: "mcp_http",
      status: "active",
      metadata: { sourceTemplateKey: "notion" },
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: raceClaims.company_id,
      applicationId: application!.id,
      name: "Personal Notion OAuth",
      uid: `notion-race/${randomUUID()}`,
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { sourceTemplateKey: "notion", connectionMethodKey: "mcp-oauth" },
      transportConfig: { sourceTemplateKey: "notion", connectionMethodKey: "mcp-oauth" },
    }).returning();
    const [secretDefinition] = await db.insert(userSecretDefinitions).values({
      companyId: raceClaims.company_id,
      key: `notion-oauth-${randomUUID()}`,
      name: "Notion OAuth access token",
    }).returning();
    const [accessSecret] = await db.insert(companySecrets).values({
      companyId: raceClaims.company_id,
      scope: "user",
      ownerUserId: raceClaims.responsible_user_id,
      userSecretDefinitionId: secretDefinition!.id,
      key: `notion-oauth-${randomUUID()}`,
      name: `Notion OAuth ${randomUUID()}`,
    }).returning();
    await db.insert(connectionGrants).values({
      companyId: raceClaims.company_id,
      connectionId: connection!.id,
      kind: "user",
      subjectUserId: raceClaims.responsible_user_id,
      credentialSecretRefs: [{
        secretId: accessSecret!.id,
        versionSelector: "latest",
        configPath: "oauth.access_token",
        required: true,
        label: "OAuth access token",
      }],
      status: "active",
      isDefault: false,
    });
    const expectNoOAuthCompletionWrites = async () => {
      await expect(db.select().from(toolConnections).where(
        eq(toolConnections.id, connection!.id),
      )).resolves.toEqual([expect.objectContaining({
        credentialPolicy: "shared",
        credentialRefs: [],
        credentialSecretRefs: [],
        status: "active",
        enabled: true,
      })]);
      await expect(db.select().from(companySecretBindings).where(and(
        eq(companySecretBindings.companyId, raceClaims.company_id),
        eq(companySecretBindings.targetType, "tool_connection"),
        eq(companySecretBindings.targetId, connection!.id),
      ))).resolves.toHaveLength(0);
      await expect(db.select().from(toolProfiles).where(and(
        eq(toolProfiles.companyId, raceClaims.company_id),
        eq(toolProfiles.profileKey, `app:${connection!.id}`),
      ))).resolves.toHaveLength(0);
      await expect(db.select().from(toolProfileBindings).where(
        eq(toolProfileBindings.companyId, raceClaims.company_id),
      )).resolves.toHaveLength(0);
      await expect(db.select().from(toolConnectionInstalls).where(
        eq(toolConnectionInstalls.connectionId, connection!.id),
      )).resolves.toHaveLength(0);
      await expect(db.select().from(connectionGrantDelegations).where(
        eq(connectionGrantDelegations.companyId, raceClaims.company_id),
      )).resolves.toHaveLength(0);
      await expect(db.select().from(issueThreadInteractions).where(
        eq(issueThreadInteractions.id, pending.interactionId!),
      )).resolves.toEqual([expect.objectContaining({ status: "pending" })]);
    };
    let releaseRevocation!: () => void;
    const revocationMayCommit = new Promise<void>((resolve) => {
      releaseRevocation = resolve;
    });
    let membershipLocked!: () => void;
    const membershipIsLocked = new Promise<void>((resolve) => {
      membershipLocked = resolve;
    });
    let revocation: Promise<void> | null = null;
    let completion: Promise<{ value: unknown; error: unknown }> | null = null;

    try {
      revocation = revocationDb.transaction(async (tx) => {
        await tx
          .select({ id: companyMemberships.id })
          .from(companyMemberships)
          .where(and(
            eq(companyMemberships.companyId, raceClaims.company_id),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, raceClaims.responsible_user_id),
          ))
          .for("update");
        membershipLocked();
        await revocationMayCommit;
        await tx
          .update(companyMemberships)
          .set({ membershipRole: "viewer", updatedAt: new Date() })
          .where(and(
            eq(companyMemberships.companyId, raceClaims.company_id),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, raceClaims.responsible_user_id),
          ));
      });

      await membershipIsLocked;
      completion = service.complete(
        pending.interactionId!,
        connection!.id,
        raceClaims.responsible_user_id,
        { canManageOrganizationGrant: true },
      ).then(
        (value) => ({ value, error: null }),
        (error: unknown) => ({ value: null, error }),
      );

      expect(await waitForBlockedMembershipLock()).toBe(true);
      await expectNoOAuthCompletionWrites();

      releaseRevocation();
      await revocation;
      const outcome = await completion;
      expect(outcome.value).toBeNull();
      expect(outcome.error).toMatchObject({
        status: 403,
        message: expect.stringContaining("no longer authorized"),
      });
      await expectNoOAuthCompletionWrites();
    } finally {
      releaseRevocation();
      await revocation?.catch(() => undefined);
      await completion?.catch(() => undefined);
      await completionDb.$client.end({ timeout: 0 }).catch(() => undefined);
      await revocationDb.$client.end({ timeout: 0 }).catch(() => undefined);
    }
  }, 15_000);

  it("revalidates the responsible user's active write membership for every token use", async () => {
    const service = connectionIntentService(db);
    try {
      await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(eq(
        companyMemberships.principalId,
        claims.responsible_user_id,
      ));
      await expect(service.search(claims, "notion"))
        .rejects.toThrow("no longer authorized for company write access");

      await db.update(companyMemberships).set({ membershipRole: "member", status: "inactive" }).where(eq(
        companyMemberships.principalId,
        claims.responsible_user_id,
      ));
      await expect(service.request(claims, "notion"))
        .rejects.toThrow("no longer authorized for company write access");
    } finally {
      await db.update(companyMemberships).set({ membershipRole: "member", status: "active" }).where(eq(
        companyMemberships.principalId,
        claims.responsible_user_id,
      ));
    }
  });

  it("rejects every addressed-user mutation after write membership is revoked", async () => {
    const service = connectionIntentService(db);
    const pending = await service.request(claims, "posthog");
    expect(pending.interactionId).toBeTruthy();
    try {
      await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(eq(
        companyMemberships.principalId,
        claims.responsible_user_id,
      ));
      await expect(service.updatePhase(
        pending.interactionId!,
        "authorizing",
        claims.responsible_user_id,
      )).rejects.toThrow("no longer authorized for company write access");
      await expect(service.decline(
        pending.interactionId!,
        claims.responsible_user_id,
      )).rejects.toThrow("no longer authorized for company write access");
      await expect(service.complete(
        pending.interactionId!,
        randomUUID(),
        claims.responsible_user_id,
      )).rejects.toThrow("no longer authorized for company write access");
    } finally {
      await db.update(companyMemberships).set({ membershipRole: "member", status: "active" }).where(eq(
        companyMemberships.principalId,
        claims.responsible_user_id,
      ));
    }
  });


  it("native authority discovers and requests services on an empty tool snapshot", async () => {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const issueId = String(run!.contextSnapshot!.issueId);
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: issueId }).where(eq(heartbeatRuns.id, runId));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId: claims.company_id, issueId, agentId: claims.sub, runId });
    const query = "Please help me find tools to continue this task. ".repeat(8) + "Look at my Git Hub pull requests";
    const result = await authority.execute({ tool: "connections_search", callId: "discover", arguments: { query } });
    expect(result).toMatchObject({ results: expect.arrayContaining([expect.objectContaining({ service: "github", state: "available" })]) });
    const request = await authority.execute({ tool: "connection_request", callId: "request", arguments: { service: "github" } });
    expect(request).toMatchObject({ state: "needs_user_action", interactionId: expect.any(String) });
    await expect(authority.execute({ tool: "connection_request", callId: "bad", arguments: { service: "connection:https://private.invalid" } })).rejects.toThrow("not found");
  });

  it("preserves an authorizing card through comments and later runs", async () => {
    const service = connectionIntentService(db);
    const first = await service.request(claims, "zapier");
    await service.updatePhase(first.interactionId!, "authorizing", claims.responsible_user_id);
    const loaded = await service.loadIntent(first.interactionId!);
    await db.insert(issueComments).values({ companyId: claims.company_id, issueId: loaded.issue.id, authorUserId: claims.responsible_user_id, body: "Organize the checklist while I connect." });
    await issueThreadInteractionService(db).getForIssue(loaded.issue, first.interactionId!);
    const laterRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: laterRunId, companyId: claims.company_id, agentId: claims.sub, status: "running", responsibleUserId: claims.responsible_user_id, contextSnapshot: { issueId: loaded.issue.id } });
    const repeated = await service.request({ ...claims, run_id: laterRunId }, "zapier");
    expect(repeated.interactionId).toBe(first.interactionId);
    expect((await service.loadIntent(first.interactionId!)).interaction).toMatchObject({ status: "pending", payload: { phase: "authorizing" } });
  });

  it("keeps ranked MCP discovery reads bounded as visible and private inventory grows", async () => {
    const companyId = claims.company_id;
    const [app] = await db.insert(toolApplications).values({
      companyId, applicationKey: randomUUID(), name: "Search fixture", type: "mcp_http", status: "active",
    }).returning();
    async function addConnection(name: string, description: string, visible: boolean, active = true) {
      const [connection] = await db.insert(toolConnections).values({
        companyId, applicationId: app!.id, uid: randomUUID(), name,
        transport: "mcp_remote", authKind: "none", enabled: true, status: "active",
      }).returning();
      const [grant] = await db.insert(connectionGrants).values({
        companyId, connectionId: connection!.id, kind: "user",
        subjectUserId: visible ? claims.responsible_user_id : "someone-else", status: "active",
      }).returning();
      await db.insert(toolCatalogEntries).values({
        companyId, connectionId: connection!.id, toolName: "archive_read", name: "Archive read",
        description, versionHash: "fixture-v1", status: active ? "active" : "removed", entryKind: "tool",
      });
      return { service: `connection:${connection!.id}`, grantId: grant!.id };
    }
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", randomUUID());
    try {
      const { token } = createRuntimeToolsToken({
        companyId, agentId: claims.sub, runId, responsibleUserId: claims.responsible_user_id,
      })!;
      const http = express();
      http.use(express.json());
      http.use(runtimeConnectionIntentRoutes(db));
      async function search(query: string) {
        const before = databaseStatementCount();
        const response = await request(http).post("/mcp/runtime-tools").set("Authorization", `Bearer ${token}`).send({
          jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "connections_search", arguments: { query } },
        }).expect(200);
        const statements = databaseStatementCount() - before;
        const result = response.body.result.structuredContent;
        return { statements, result };
      }

      const direct = await addConnection("Quartz ledger", "Read the archive", true);
      const indexed = await addConnection("Archive account", "Read decisions from the Quartz ledger", true);
      const query = "Find Quartz ledger decisions";
      const initial = await search(query);
      expect(initial.result.results).toEqual([
        expect.objectContaining({ service: direct.service, state: "needs_user_action" }),
        expect.objectContaining({ service: indexed.service, state: "needs_user_action" }),
      ]);
      for (let index = 0; index < 6; index += 1) {
        await addConnection(`Unrelated account ${index}`, "Read archived accounting records", true);
        await addConnection(`Private account ${index}`, "Read decisions from the Quartz ledger", false);
      }
      await addConnection("Historical account", "Read decisions from the Quartz ledger", true, false);
      const populated = await search(query);
      expect(populated.result).toEqual(initial.result);
      await db.delete(connectionGrants).where(eq(connectionGrants.id, indexed.grantId));
      expect((await search(query)).result.results.map((item: { service: string }) => item.service)).toEqual([direct.service]);
      expect(populated.statements).toBeLessThanOrEqual(initial.statements + 2);
    } finally {
      vi.unstubAllEnvs();
      await db.delete(toolConnections).where(eq(toolConnections.applicationId, app!.id));
      await db.delete(toolApplications).where(eq(toolApplications.id, app!.id));
    }
  });

  it("discovers only authorized custom connections and searches indexed capabilities", async () => {
    const [application] = await db.insert(toolApplications).values({ companyId: claims.company_id, applicationKey: randomUUID(), name: "Research archive", type: "mcp_http", status: "active" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: claims.company_id, applicationId: application!.id, uid: randomUUID(), name: "Archive fixture", transport: "mcp_remote", authKind: "none", enabled: true, status: "active", healthStatus: "ok" }).returning();
    const id = `connection:${connection!.id}`;
    const service = connectionIntentService(db);
    await expect(service.request(claims, id)).rejects.toThrow("not found");
    await db.insert(connectionGrants).values({ companyId: claims.company_id, connectionId: connection!.id, kind: "user", subjectUserId: claims.responsible_user_id, status: "active" });
    await db.insert(toolCatalogEntries).values({ companyId: claims.company_id, connectionId: connection!.id, toolName: "archive_read", name: "Archive read", description: "Read the unique heliotrope launch decision", versionHash: "fixture-v1", status: "active", entryKind: "tool" });
    expect((await service.search(claims, "heliotrope")).results).toEqual([expect.objectContaining({ service: id, source: "configured", state: "needs_user_action" })]);
    const requested = await service.request(claims, id);
    expect((await service.setupOptions(requested.interactionId!)).existingConnections).toEqual([expect.objectContaining({ id: connection!.id })]);
    await expect(service.request({ ...claims, company_id: randomUUID() }, id)).rejects.toThrow();
    await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, connection!.id));
    expect((await service.search(claims, "heliotrope")).results[0]).toMatchObject({ state: "unavailable" });
  });

  it("discovers ready plugin connections, reports ready when installed, and hides disabled plugins", async () => {
    const pluginKey = `example.mailbox-${randomUUID().slice(0, 8)}`;
    const slug = pluginAppSlug(pluginKey, "default");
    const manifest = pluginManifestV1Schema.parse({
      id: pluginKey,
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Mailbox Bridge",
      description: "Read company mailbox messages",
      author: "Tests",
      categories: ["connector"],
      capabilities: ["agent.tools.register"],
      entrypoints: { worker: "worker.js" },
      tools: [
        {
          name: "mailbox_list",
          displayName: "List Mailboxes",
          description: "List connected mailbox accounts for cobalt inquiries",
          parametersSchema: { type: "object" },
        },
      ],
    }) as PaperclipPluginManifestV1;

    const [plugin] = await db.insert(plugins).values({
      pluginKey,
      packageName: `@test/${pluginKey}`,
      version: "1.0.0",
      manifestJson: manifest,
      status: "ready",
    }).returning();
    const [application] = await db.insert(toolApplications).values({
      companyId: claims.company_id,
      applicationKey: `app-gallery:${slug}:${randomUUID()}`,
      name: "Mailbox Bridge",
      description: "Read company mailbox messages",
      type: "paperclip_plugin",
      status: "active",
      metadata: { galleryKey: slug, sourceTemplateKey: slug },
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: claims.company_id,
      applicationId: application!.id,
      uid: `plugin:${randomUUID()}`,
      name: "Mailbox Bridge",
      transport: "plugin",
      connectionKind: "managed",
      ownership: "customer",
      authKind: "none",
      enabled: true,
      status: "active",
      healthStatus: "ok",
      config: { sourceTemplateKey: slug, connectionMethodKey: "default", legacyPluginTools: true },
      transportConfig: { sourceTemplateKey: slug, connectionMethodKey: "default", legacyPluginTools: true },
    }).returning();
    const [grant] = await db.insert(connectionGrants).values({
      companyId: claims.company_id,
      connectionId: connection!.id,
      kind: "organization",
      status: "active",
      isDefault: true,
    }).returning();
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: claims.company_id,
      connectionId: connection!.id,
      toolName: "mailbox_list",
      name: "List Mailboxes",
      description: "List connected mailbox accounts for cobalt inquiries",
      versionHash: "fixture-v1",
      status: "active",
      entryKind: "tool",
    }).returning();
    const [profile] = await db.insert(toolProfiles).values({
      companyId: claims.company_id,
      name: "Mailbox reads",
      profileKey: `mailbox-reads-${randomUUID().slice(0, 8)}`,
      defaultAction: "deny",
      status: "active",
    }).returning();
    await db.insert(toolProfileEntries).values({
      companyId: claims.company_id,
      profileId: profile!.id,
      selectorType: "catalog_entry",
      effect: "include",
      applicationId: application!.id,
      connectionId: connection!.id,
      catalogEntryId: catalogEntry!.id,
    });
    await db.insert(toolProfileBindings).values({
      companyId: claims.company_id,
      profileId: profile!.id,
      targetType: "agent",
      targetId: claims.sub,
    });
    const [install] = await db.insert(toolConnectionInstalls).values({
      companyId: claims.company_id,
      connectionId: connection!.id,
      targetType: "agent",
      targetId: claims.sub,
    }).returning();

    const service = connectionIntentService(db);
    try {
      const byTool = await service.search(claims, "cobalt");
      expect(byTool.results).toEqual([
        expect.objectContaining({
          service: slug,
          name: "Mailbox Bridge",
          state: "ready",
          connectionId: connection!.id,
        }),
      ]);
      const byDesc = await service.search(claims, "mailbox");
      expect(byDesc.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          service: slug,
          state: "ready",
          connectionId: connection!.id,
        }),
      ]));

      await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.id, install!.id));
      const uninstalled = await service.search(claims, "cobalt");
      expect(uninstalled.results).toEqual([
        expect.objectContaining({
          service: slug,
          state: "needs_user_action",
          connectionId: null,
        }),
      ]);

      await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, plugin!.id));
      const disabled = await service.search(claims, "cobalt");
      expect(disabled.results.some((item) => item.service === slug)).toBe(false);

      await db.delete(toolConnections).where(eq(toolConnections.id, connection!.id));
      await db.update(plugins).set({ status: "ready" }).where(eq(plugins.id, plugin!.id));
      const unconnected = await service.search(claims, "mailbox");
      expect(unconnected.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          service: slug,
          source: "catalog",
          state: "available",
          connectionId: null,
        }),
      ]));
    } finally {
      setPluginAppDefinitions([]);
      await db.delete(toolProfileBindings).where(eq(toolProfileBindings.profileId, profile!.id));
      await db.delete(toolProfileEntries).where(eq(toolProfileEntries.profileId, profile!.id));
      await db.delete(toolProfiles).where(eq(toolProfiles.id, profile!.id));
      await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connection!.id));
      await db.delete(connectionGrants).where(eq(connectionGrants.id, grant!.id));
      await db.delete(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connection!.id));
      await db.delete(toolConnections).where(eq(toolConnections.id, connection!.id));
      await db.delete(toolApplications).where(eq(toolApplications.id, application!.id));
      await db.delete(plugins).where(eq(plugins.id, plugin!.id));
    }
  });

  it("returns only selection metadata for an agent-authorized custom connection", async () => {
    const [application] = await db.insert(toolApplications).values({ companyId: claims.company_id, applicationKey: randomUUID(), name: "Private archive", type: "mcp_http", status: "active" }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: claims.company_id, applicationId: application!.id, uid: randomUUID(),
      name: "Archive identity", transport: "mcp_remote", authKind: "none", enabled: true, status: "active", healthStatus: "ok",
      config: { oauth: { accessToken: "private-access", refreshToken: "private-refresh", clientSecret: "private-client" } },
      transportConfig: { url: "https://private.invalid/mcp?token=private-url", headers: { Authorization: "private-header" } },
    }).returning();
    await db.insert(connectionGrants).values({ companyId: claims.company_id, connectionId: connection!.id,
      kind: "agent", subjectAgentId: claims.sub, status: "active" });
    const service = connectionIntentService(db);
    const requested = await service.request(claims, `connection:${connection!.id}`);
    const setup = await service.setupOptions(requested.interactionId!);
    expect(setup.existingConnections).toEqual([{
      id: connection!.id, applicationId: application!.id, name: "Archive identity", status: "active", enabled: true,
    }]);
    for (const value of ["private-access", "private-refresh", "private-client", "private-url", "private-header"]) {
      expect(JSON.stringify(setup)).not.toContain(value);
    }
  });

  it("searches catalog-provider tool descriptions only within the current identity audience", async () => {
    const [application] = await db.insert(toolApplications).values({ companyId: claims.company_id, applicationKey: randomUUID(), name: "Indexed Notion", type: "mcp_http", status: "active", metadata: { sourceTemplateKey: "notion" } }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: claims.company_id, applicationId: application!.id, uid: randomUUID(), name: "Private Notion", transport: "mcp_remote", authKind: "none", enabled: true, status: "active", healthStatus: "ok", config: { sourceTemplateKey: "notion" } }).returning();
    await db.insert(toolCatalogEntries).values({ companyId: claims.company_id, connectionId: connection!.id, toolName: "archive_read", name: "Archive read", description: "Read chrysanthemum workspace decisions", versionHash: "fixture-v1", status: "active", entryKind: "tool" });
    const service = connectionIntentService(db);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Discovery must use the stored index"));
    expect((await service.search(claims, "chrysanthemum")).results).toEqual([]);
    await db.insert(connectionGrants).values({ companyId: claims.company_id, connectionId: connection!.id, kind: "user", subjectUserId: claims.responsible_user_id, status: "active" });
    expect((await service.search(claims, "chrysanthemum")).results).toEqual([expect.objectContaining({ service: "notion", source: "catalog" })]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("materializes declined connection outcomes for a fresh native continuation", async () => {
    const service = connectionIntentService(db);
    const request = await service.request(claims, "linear");
    await service.decline(request.interactionId!, claims.responsible_user_id);
    const [issue] = await db.select().from(issues).where(eq(issues.assigneeAgentId, claims.sub));
    const responses = await materializeNativeInteractionResponses({ db, companyId: claims.company_id,
      agentId: claims.sub, runId: claims.run_id, issueId: issue!.id, interactionIds: [request.interactionId!] });
    expect(responses).toEqual([expect.objectContaining({ kind: "connection_intent", response: expect.objectContaining({ status: "rejected" }) })]);
  });

  it("recovers a resolution after a failed dispatch and acknowledges an already queued wake exactly once", async () => {
    const service = connectionIntentService(db);
    const pending = await service.request(claims, "airtable");
    const notified = vi.fn();
    const unsubscribe = subscribeDeliveryWork(db, DELIVERY_QUEUES.connection, notified);
    await service.decline(pending.interactionId!, claims.responsible_user_id);
    unsubscribe();
    expect(notified).toHaveBeenCalledTimes(1);
    const wakeup = vi.fn().mockRejectedValueOnce(new Error("simulated crash before durable enqueue"));
    const deliveries = connectionIntentDeliveryService(db, { wakeup } as never);
    await expect(deliveries.deliver(pending.interactionId!)).rejects.toThrow("simulated crash");
    await db.update(connectionIntentDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(connectionIntentDeliveries.interactionId, pending.interactionId!));
    // Simulate a second worker crashing immediately after heartbeat persists its wake.
    await db.insert(agentWakeupRequests).values({ companyId: claims.company_id, agentId: claims.sub, source: "automation", status: "queued", idempotencyKey: `connection-intent:${pending.interactionId}:rejected` });
    await deliveries.deliver(pending.interactionId!);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect((await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.interactionId, pending.interactionId!)))[0]!.deliveredAt).not.toBeNull();
    await deliveries.deliver(pending.interactionId!);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("retires continuation delivery after assignment changes", async () => {
    const service = connectionIntentService(db);
    const pending = await service.request(claims, "asana");
    const loaded = await service.loadIntent(pending.interactionId!);
    await service.decline(pending.interactionId!, claims.responsible_user_id);
    const wakeup = vi.fn();
    try {
      await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, loaded.issue.id));
      await connectionIntentDeliveryService(db, { wakeup } as never).deliver(pending.interactionId!);
      expect(wakeup).not.toHaveBeenCalled();
      expect((await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.interactionId, pending.interactionId!)))[0]!.deliveredAt).not.toBeNull();
    } finally {
      await db.update(issues).set({ assigneeAgentId: claims.sub }).where(eq(issues.id, loaded.issue.id));
    }
  });

  it("rejects cross-company claims and tokens after the run ends", async () => {
    const service = connectionIntentService(db);
    await expect(service.search({ ...claims, company_id: randomUUID() }, "notion"))
      .rejects.toThrow("does not match its heartbeat run");
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    await expect(service.search(claims, "notion"))
      .rejects.toThrow("no longer active");
  });
  it("resumes transferred AI authentication with the recipient's account without sharing it with the original person", async () => {
    const companyId = claims.company_id, agentId = randomUUID(), issueId = randomUUID(), sourceRunId = randomUUID();
    const recipient = `recipient-${randomUUID()}`;
    await db.insert(authUsers).values({ id: recipient, name: "Recipient", email: `${recipient}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: recipient, status: "active", membershipRole: "member" });
    const binding = { provider: "openai", method: "api_key", mode: "responsible_user" } as const;
    await db.insert(agents).values({ id: agentId, companyId, name: "Transferred agent", adapterType: "codex_local", runtimeConfig: { aiConnection: binding } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Transferred authentication", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: recipient });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, status: "running", contextSnapshot: { issueId } });
    const origin = await initializeRunIdentity(db, { companyId, runId: sourceRunId, issueId, responsibleUserId: claims.responsible_user_id!, cause: "company_default" });
    const [app] = await db.insert(toolApplications).values({ companyId, applicationKey: `handoff-${agentId}`, name: "OpenAI", type: "mcp_http", metadata: { sourceTemplateKey: "openai" } }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: app!.id, name: "Recipient account", uid: `handoff-${agentId}`, connectionPurpose: "ai", transport: "runtime_auth", authKind: "api_key", credentialPolicy: "per_user", healthStatus: "ok", status: "active", enabled: true, config: { sourceTemplateKey: "openai", ai: { provider: "openai", method: "api_key" } } }).returning();
    const [grant] = await db.insert(connectionGrants).values({ companyId, connectionId: connection!.id, kind: "user", subjectUserId: recipient, createdByUserId: recipient }).returning();
    await db.insert(aiProviderDefaults).values({ companyId, userId: recipient, provider: "openai", grantId: grant!.id });
    const service = connectionIntentService(db);
    const sourceClaims = { ...claims, sub: agentId, run_id: sourceRunId };
    const pending = await service.request(sourceClaims, "openai", { purpose: "ai" });
    expect(pending.state).toBe("needs_user_action");
    await attentionService(db).transfer(companyId, {
      sourceKind: "issue_thread_interaction", sourceId: pending.interactionId!, toUserId: recipient,
      actor: { type: "board", source: "session", userId: claims.responsible_user_id! },
    });
    await expect(service.complete(pending.interactionId!, connection!.id, claims.responsible_user_id!)).rejects.toThrow("Only the addressed user");
    await service.complete(pending.interactionId!, connection!.id, recipient);
    const wakeup = vi.fn().mockResolvedValue(null);
    await connectionIntentDeliveryService(db, { wakeup } as never).deliver(pending.interactionId!);
    expect(wakeup).toHaveBeenCalledTimes(1);
    const contextSnapshot = wakeup.mock.calls[0][1].contextSnapshot;
    expect(contextSnapshot).toMatchObject({ interactionId: pending.interactionId, forceFreshSession: true });
    const continuedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: continuedRunId, companyId, agentId, status: "running", contextSnapshot });
    const continued = await initializeRunIdentity(db, {
      companyId, runId: continuedRunId, issueId, interactionId: contextSnapshot.interactionId,
      responsibleUserId: claims.responsible_user_id!, cause: contextSnapshot.wakeReason,
    });
    expect(continued).toMatchObject({ responsibleUserId: recipient, parentContextId: origin.id, cause: "connection_handoff" });
    expect(await service.request({ ...sourceClaims, run_id: continuedRunId, responsible_user_id: recipient }, "openai", { purpose: "ai" }))
      .toMatchObject({ state: "ready", connectionId: connection!.id });
    expect(await service.usableConnectionForAgent({ companyId, agentId, responsibleUserId: claims.responsible_user_id!, serviceSlug: "openai", purpose: "ai" })).toBeNull();
    const [saved] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, pending.interactionId!));
    expect(saved).toMatchObject({ sourceIdentityContextId: origin.id, addresseeUserId: recipient, resolvedByUserId: recipient });
  });

  it("keeps runtime authentication separate from obsolete Anthropic tool requests", async () => {
    const companyId = claims.company_id;
    const agentId = randomUUID();
    const issueId = randomUUID();
    const aiRunId = randomUUID();
    const binding = { provider: "anthropic", method: "subscription", mode: "responsible_user" } as const;
    await db.insert(agents).values({ id: agentId, companyId, name: "AI Agent", adapterType: "claude_local", runtimeConfig: { aiConnection: binding } });
    await db.insert(issues).values({ id: issueId, companyId, title: "AI authentication", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: aiRunId, companyId, agentId, status: "running", responsibleUserId: claims.responsible_user_id, contextSnapshot: { issueId } });
    const [app] = await db.insert(toolApplications).values({ companyId, applicationKey: "ai-intent-fixture", name: "AI intent fixture", type: "mcp_http", metadata: { sourceTemplateKey: "anthropic" } }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: app!.id, name: "Personal Claude API", uid: `ai-${randomUUID()}`, connectionPurpose: "ai", transport: "runtime_auth", authKind: "api_key", credentialPolicy: "per_user", healthStatus: "ok", status: "active", enabled: true, config: { sourceTemplateKey: "anthropic", ai: { provider: "anthropic", method: "api_key" } } }).returning();
    const [grant] = await db.insert(connectionGrants).values({ companyId, connectionId: connection!.id, kind: "user", subjectUserId: claims.responsible_user_id, createdByUserId: claims.responsible_user_id }).returning();
    await db.insert(aiProviderDefaults).values({ companyId, userId: claims.responsible_user_id!, provider: "anthropic", grantId: grant!.id });
    const aiClaims = { ...claims, sub: agentId, run_id: aiRunId };
    const service = connectionIntentService(db);
    await expect(service.request(aiClaims, "anthropic")).rejects.toMatchObject({
      status: 422,
      message: "Connection service anthropic is not available",
    });
    // Preserve an intent created before the obsolete REST method was removed.
    // It must neither alias the AI request nor accept an AI account as tools.
    const toolRequest = await issueThreadInteractionService(db).createConnectionIntent(
      { id: issueId, companyId },
      {
        payload: {
          version: 1,
          serviceSlug: "anthropic",
          serviceName: "Anthropic",
          serviceLogoUrl: null,
          requestingAgentId: agentId,
          requestingAgentName: "AI Agent",
          phase: "requested",
        },
        sourceRunId: aiRunId,
        addresseeUserId: claims.responsible_user_id!,
        idempotencyKey: `connection-intent:${aiRunId}:${claims.responsible_user_id}:anthropic`,
      },
    );
    const aiRequest = await service.request(aiClaims, "anthropic", { purpose: "ai" });
    expect(aiRequest.state).toBe("needs_user_action");
    expect(aiRequest.interactionId).not.toBe(toolRequest.id);
    expect((await service.setupOptions(aiRequest.interactionId!)).aiConnection).toEqual(binding);
    expect((await service.setupOptions(aiRequest.interactionId!)).aiRepair?.connection).toMatchObject({ id: connection!.id, method: "api_key" });
    expect((await service.setupOptions(toolRequest.id)).existingConnections).toEqual([]);
    await expect(service.complete(toolRequest.id, connection!.id, claims.responsible_user_id!)).rejects.toThrow("cannot satisfy");
    await expect(service.complete(aiRequest.interactionId!, connection!.id, claims.responsible_user_id!)).resolves.toMatchObject({ status: "accepted" });
    expect((await service.request(aiClaims, "anthropic", { purpose: "ai" })).state).toBe("ready");
    const search = await service.search(aiClaims, "Find Anthropic authentication for this agent");
    expect(search.results[0]).toMatchObject({ service: "anthropic", state: "ready", connectionId: connection!.id });
    expect(search.instruction).not.toContain("Share its setupPath");
    const multipleAi = await service.search(aiClaims, "Anthropic and xAI");
    expect(multipleAi.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ service: "anthropic", state: "ready" }),
      expect.objectContaining({ service: "xai", state: "available" }),
    ]));
    expect(multipleAi.instruction).toContain("setupPath");
    expect(multipleAi.instruction).toContain("ready AI");
    await expect(service.request(aiClaims, "anthropic")).rejects.toMatchObject({ status: 422 });
    expect((await service.search(aiClaims, "openrouter")).results[0]).toMatchObject({
      service: "openrouter", methods: [expect.objectContaining({ purpose: "ai", setupPath: expect.any(String) })],
    });
  });


  it("requests Copilot authentication through the GitHub Copilot connector", async () => {
    const companyId = claims.company_id;
    const agentId = randomUUID();
    const issueId = randomUUID();
    const aiRunId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Copilot Agent", adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "copilot", model: "gpt-5.6-luna" },
      runtimeConfig: { aiConnection: { provider: "github", method: "api_key", mode: "responsible_user" } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Copilot authentication", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: aiRunId, companyId, agentId, status: "running", responsibleUserId: claims.responsible_user_id, contextSnapshot: { issueId } });
    const service = connectionIntentService(db);
    const aiRequest = await service.request({ ...claims, sub: agentId, run_id: aiRunId }, "github", { purpose: "ai" });
    expect(aiRequest).toMatchObject({ service: "github-copilot", state: "needs_user_action" });
    const setup = await service.setupOptions(aiRequest.interactionId!);
    expect(setup.service).toMatchObject({ service: "github-copilot", name: "GitHub Copilot" });
    expect(setup.service.methods.map((method) => method.key)).toEqual(["copilot-token"]);
    expect(setup.aiConnection).toMatchObject({ provider: "github", method: "api_key" });
  });

  async function copilotAccountFixture(agentRuntimeConfig: Record<string, unknown>, run: { status: "running" | "failed"; errorCode?: string }) {
    const companyId = claims.company_id;
    const userId = claims.responsible_user_id!;
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const [agent] = await db.insert(agents).values({ id: agentId, companyId, name: "Copilot Agent", adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "copilot", model: "gpt-5.6-luna" }, runtimeConfig: agentRuntimeConfig }).returning();
    await db.insert(issues).values({ id: issueId, companyId, title: "Copilot authentication", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: run.status, errorCode: run.errorCode ?? null, responsibleUserId: userId, contextSnapshot: { issueId } });
    const [application] = await db.insert(toolApplications).values({ companyId, applicationKey: `app-gallery:github:${randomUUID()}`, name: `GitHub ${randomUUID()}`, type: "mcp_http", metadata: { sourceTemplateKey: "github" } }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: application!.id, name: "Older Copilot account", uid: `ai-${randomUUID()}`, connectionPurpose: "ai", transport: "runtime_auth", authKind: "api_key", credentialPolicy: "per_user", healthStatus: "ok", status: "active", enabled: true, config: { sourceTemplateKey: "github", ai: { provider: "github", method: "api_key" } } }).returning();
    const [grant] = await db.insert(connectionGrants).values({ companyId, connectionId: connection!.id, kind: "user", subjectUserId: userId, createdByUserId: userId }).returning();
    await db.delete(aiProviderDefaults).where(and(eq(aiProviderDefaults.companyId, companyId), eq(aiProviderDefaults.userId, userId), eq(aiProviderDefaults.provider, "github")));
    await db.insert(aiProviderDefaults).values({ companyId, userId, provider: "github", grantId: grant!.id });
    return { companyId, userId, agent: agent!, issueId, runId, connection: connection! };
  }

  it("completes a Copilot request saved before the connector split with an older Copilot account", async () => {
    const f = await copilotAccountFixture({ aiConnection: { provider: "github", method: "api_key", mode: "responsible_user" } }, { status: "running" });
    const card = await issueThreadInteractionService(db).createConnectionIntent({ id: f.issueId, companyId: f.companyId }, {
      payload: { version: 1, serviceSlug: "github", serviceName: "GitHub", serviceLogoUrl: null, requestingAgentId: f.agent.id,
        requestingAgentName: f.agent.name, phase: "requested", purpose: "ai" },
      sourceRunId: f.runId,
      addresseeUserId: f.userId,
      idempotencyKey: `connection-intent:${f.runId}:${f.userId}:github:ai`,
    });
    expect((await connectionIntentService(db).setupOptions(card.id)).service).toMatchObject({ service: "github-copilot" });
    await expect(connectionIntentService(db).complete(card.id, f.connection.id, f.userId)).resolves.toMatchObject({ status: "accepted" });
  });

  it("keeps a Copilot request declined before the connector split declined in its continuation", async () => {
    const companyId = claims.company_id;
    const userId = claims.responsible_user_id!;
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const continuationRunId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Copilot Agent", adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "copilot", model: "gpt-5.6-luna" },
      runtimeConfig: { aiConnection: { provider: "github", method: "api_key", mode: "responsible_user" } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Copilot authentication", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", responsibleUserId: userId, contextSnapshot: { issueId } });
    const intents = connectionIntentService(db);
    const card = await issueThreadInteractionService(db).createConnectionIntent({ id: issueId, companyId }, {
      payload: { version: 1, serviceSlug: "github", serviceName: "GitHub", serviceLogoUrl: null, requestingAgentId: agentId,
        requestingAgentName: "Copilot Agent", phase: "requested", purpose: "ai" },
      sourceRunId: runId,
      addresseeUserId: userId,
      idempotencyKey: `connection-intent:${runId}:${userId}:github:ai`,
    });
    await intents.decline(card.id, userId);
    await db.insert(heartbeatRuns).values({ id: continuationRunId, companyId, agentId, status: "running", responsibleUserId: userId,
      contextSnapshot: { issueId, interactionId: card.id } });
    await expect(intents.request({ ...claims, sub: agentId, run_id: continuationRunId }, "github", { purpose: "ai" }))
      .rejects.toThrow("The user declined this connection");
  });

  it("adopts a Copilot account for an agent without a saved AI connection", async () => {
    const f = await copilotAccountFixture({}, { status: "failed", errorCode: "copilot_auth_required" });
    const intents = connectionIntentService(db);
    const card = await intents.requestForRunAuthFailure(f.runId);
    expect(card).toMatchObject({ service: "github-copilot", state: "needs_user_action" });
    const setup = await intents.setupOptions(card!.interactionId!);
    expect(setup).toMatchObject({ aiConnectionRequiresAdoption: true, aiConnection: { provider: "github", mode: "responsible_user" } });
    await expect(intents.complete(card!.interactionId!, f.connection.id, f.userId, {
      validatedAdoption: { agentUpdatedAt: f.agent.updatedAt, binding: setup.aiConnection! },
    })).resolves.toMatchObject({ status: "accepted" });
    expect((await db.select().from(agents).where(eq(agents.id, f.agent.id)))[0]!.runtimeConfig.aiConnection).toMatchObject({ provider: "github", mode: "responsible_user" });
  });

  it("does not create a Connect OpenRouter card on auth failures for Cloud starter-trial agents", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const userId = `trial-user-${randomUUID().slice(0, 8)}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Starter Trial Auth Repair Co",
      issuePrefix: `ST${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Starter Chief of Staff",
      role: "ceo",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "opencode", model: "openrouter/openai/gpt-6-luna" },
      runtimeConfig: { cloudTrialInference: true },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Chat with Starter Chief of Staff",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "failed",
      responsibleUserId: userId,
      errorCode: "provider_auth_failed",
      contextSnapshot: { issueId },
      resultJson: {
        providerFailure: {
          schema: "paperclip.provider-failure.v1",
          provider: "openrouter",
          phase: "turn",
          category: "authentication",
          retryability: "non_retryable",
          httpStatus: 401,
          message: "No cookie auth credentials found",
        },
      },
    });
    const intents = connectionIntentService(db);
    await expect(intents.requestForRunAuthFailure(runId)).resolves.toBeNull();
    expect(
      await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.issueId, issueId)),
    ).toHaveLength(0);
  });

  async function accessFixture(source = "composio") {
    const [company] = await db.insert(companies).values({ name: "Grant fixture", issuePrefix: `G${randomUUID().slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Default agent", role: "general", adapterType: "process" }).returning();
    const [otherAgent] = await db.insert(agents).values({ companyId: company.id, name: "Other agent", role: "general", adapterType: "process" }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: "grant-user", membershipRole: "owner", status: "active" });
    await db.insert(principalPermissionGrants).values({ companyId: company.id, principalType: "user", principalId: "grant-user", permissionKey: "agents:configure" });
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Connect Circleback", status: "in_progress", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "running", responsibleUserId: "grant-user", contextSnapshot: { issueId: issue.id } }).returning();
    const [application] = await db.insert(toolApplications).values({ companyId: company.id, applicationKey: randomUUID(), name: source, type: "mcp_http", metadata: { sourceTemplateKey: source } }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: company.id, applicationId: application.id, uid: randomUUID(), name: `Saved ${source}`, transport: "mcp_remote", authKind: "none", credentialPolicy: "shared", enabled: true, status: "active", healthStatus: "ok", config: { sourceTemplateKey: source } }).returning();
    await db.insert(connectionGrants).values({ companyId: company.id, connectionId: connection.id, kind: "organization", status: "active" });
    await db.insert(toolConnectionInstalls).values({ companyId: company.id, connectionId: connection.id, targetType: "company", targetId: company.id });
    const catalog = await db.insert(toolCatalogEntries).values([
      { toolName: "COMPOSIO_SEARCH_TOOLS", riskLevel: "read" as const },
      { toolName: "COMPOSIO_MANAGE_CONNECTIONS", riskLevel: "destructive" as const },
      { toolName: "COMPOSIO_REMOTE_BASH_TOOL", riskLevel: "destructive" as const },
    ].map(tool => ({ ...tool, companyId: company.id, connectionId: connection.id, name: tool.toolName, versionHash: "v1", entryKind: "tool" as const, status: "active" as const }))).returning();
    return { company, agent, otherAgent, issue, connection, catalog, service: connectionIntentService(db), claims: { ...claims, sub: agent.id, company_id: company.id, run_id: run.id, responsible_user_id: "grant-user" } };
  }

  async function duplicateIdentityFixture(
    kind: "organization" | "user" | "agent",
    state: "first_sign_in" | "connected" | "reauthorizing" = "first_sign_in",
  ) {
    const f = await accessFixture("railway");
    const [duplicate] = await db.insert(toolConnections).values({
      companyId: f.company.id, applicationId: f.connection.applicationId, uid: randomUUID(),
      name: "Unfinished Railway", transport: "mcp_remote", authKind: "oauth",
      credentialPolicy: kind === "user" ? "per_user" : kind === "agent" ? "per_agent" : "shared",
      status: state === "connected" ? "active" : "draft", enabled: state === "connected",
      healthStatus: state === "connected" ? "ok" : "unchecked",
      config: { sourceTemplateKey: "railway", ...(state === "first_sign_in" ? {} : { oauth: { connectedAt: new Date().toISOString() } }) },
    }).returning();
    await db.insert(connectionGrants).values({
      companyId: f.company.id, connectionId: duplicate.id, kind, status: "active",
      ...(kind === "user" ? { subjectUserId: "grant-user" } : kind === "agent" ? { subjectAgentId: f.agent.id } : {}),
    });
    await db.insert(toolConnectionInstalls).values({ companyId: f.company.id, connectionId: duplicate.id, targetType: "company", targetId: f.company.id });
    const [profile] = await db.insert(toolProfiles).values({ companyId: f.company.id, profileKey: randomUUID(), name: "Railway access", defaultAction: "allow", status: "active" }).returning();
    await db.insert(toolProfileBindings).values({ companyId: f.company.id, profileId: profile.id, targetType: "agent", targetId: f.agent.id });
    const interaction = await issueThreadInteractionService(db).createConnectionIntent(f.issue, {
      payload: { version: 1, serviceSlug: "railway", serviceName: "Railway", requestingAgentId: f.agent.id,
        requestingAgentName: f.agent.name, phase: "requested" },
      sourceRunId: f.claims.run_id, addresseeUserId: "grant-user", idempotencyKey: randomUUID(),
    });
    return { ...f, duplicate, interaction };
  }

  it.each(["organization", "user", "agent"] as const)("reuses a working connection despite an unfinished %s OAuth identity", async (kind) => {
    const f = await duplicateIdentityFixture(kind);
    expect((await toolAccessService(db).listConnections(f.company.id)).find(connection => connection.id === f.duplicate.id))
      .toMatchObject({ firstSignInPending: true });
    expect((await f.service.setupOptions(f.interaction.id)).existingConnections.map(connection => connection.id))
      .toEqual([f.connection.id]);
    await expect(f.service.complete(f.interaction.id, f.connection.id, "grant-user", { canManageOrganizationGrant: true }))
      .resolves.toMatchObject({ status: "accepted", result: { connectionId: f.connection.id } });
    expect((await f.service.search(f.claims, "railway")).results.find(result => result.service === "railway"))
      .toMatchObject({ state: "ready", connectionId: f.connection.id });
    await expect(f.service.usableConnectionForAgent({ companyId: f.company.id, agentId: f.agent.id,
      responsibleUserId: "grant-user", serviceSlug: "railway" })).resolves.toMatchObject({ id: f.connection.id });
  });

  it.each([
    { kind: "organization", state: "connected" },
    { kind: "organization", state: "reauthorizing" },
    { kind: "user", state: "reauthorizing" },
    { kind: "agent", state: "reauthorizing" },
  ] as const)("keeps a $state $kind identity in conflict and precedence checks", async ({ kind, state }) => {
    const f = await duplicateIdentityFixture(kind, state);
    expect((await toolAccessService(db).listConnections(f.company.id)).find(connection => connection.id === f.duplicate.id)?.firstSignInPending)
      .toBeUndefined();
    await expect(f.service.usableConnectionForAgent({ companyId: f.company.id, agentId: f.agent.id,
      responsibleUserId: "grant-user", serviceSlug: "railway" })).resolves.toBeNull();
    await expect(f.service.complete(f.interaction.id, f.connection.id, "grant-user", { canManageOrganizationGrant: true }))
      .rejects.toThrow("Resolve conflicting identities before continuing");
    expect((await f.service.loadIntent(f.interaction.id)).interaction.status).toBe("pending");
  });

  it("keeps GitHub permission saves aligned with credential admission for existing and future agents", async () => {
    const f = await accessFixture("github");
    await db.update(connectionGrants).set({ kind: "user", subjectUserId: "grant-user" })
      .where(eq(connectionGrants.connectionId, f.connection.id));
    const access = toolAccessService(db);
    const save = (audience: "all_agents" | { agentIds: string[] }) => access.finishGalleryAppConnection(f.company.id, f.connection.id, {
      enabledCatalogEntryIds: f.catalog.map(tool => tool.id), askFirstCatalogEntryIds: [], access: audience,
    }, { actorType: "user", actorId: "grant-user" });
    const select = (agentId: string) => resolveManagedGitHubIdentitySelection(db, f.company.id, {
      agentId, responsibleUserId: "grant-user",
    });
    await save({ agentIds: [f.agent.id] });
    await expect(select(f.otherAgent.id)).resolves.toMatchObject({ configured: false });
    await save("all_agents");
    await expect(select(f.otherAgent.id)).resolves.toMatchObject({ configured: true, grant: { connectionId: f.connection.id } });
    const [newHire] = await db.insert(agents).values({ companyId: f.company.id, name: "New engineer", role: "engineer", adapterType: "process" }).returning();
    await expect(select(newHire.id)).resolves.toMatchObject({ configured: true, grant: { connectionId: f.connection.id } });
    await expect(f.service.usableConnectionForAgent({ companyId: f.company.id, agentId: newHire.id,
      responsibleUserId: "grant-user", serviceSlug: "github" })).resolves.toMatchObject({ id: f.connection.id });
    await save({ agentIds: [f.agent.id] });
    await expect(select(newHire.id)).resolves.toMatchObject({ configured: false });
    await save({ agentIds: [] });
    await expect(select(f.agent.id)).resolves.toMatchObject({ configured: false });
    expect(await access.listConnectionInstalls(f.connection.id, f.company.id)).toEqual([]);
    expect((await access.getConnection(f.connection.id, f.company.id))?.config?.mcpAgentAccessConfigured).toBe(true);
  });

  it("keeps installations with a separate narrow profile when account completion is additive", async () => {
    const f = await accessFixture("github");
    const access = toolAccessService(db);
    await access.finishGalleryAppConnection(f.company.id, f.connection.id, {
      enabledCatalogEntryIds: f.catalog.map(tool => tool.id), askFirstCatalogEntryIds: [], access: { agentIds: [f.agent.id] },
    });
    const [appProfile] = await db.select().from(toolProfiles).where(eq(toolProfiles.profileKey, `app:${f.connection.id}`));
    await db.delete(toolProfileBindings).where(eq(toolProfileBindings.profileId, appProfile.id));
    const [narrow] = await db.insert(toolProfiles).values({ companyId: f.company.id, profileKey: randomUUID(), name: "Narrow existing access", defaultAction: "deny" }).returning();
    await db.insert(toolProfileEntries).values({ companyId: f.company.id, profileId: narrow.id, selectorType: "catalog_entry", catalogEntryId: f.catalog[0].id, effect: "include" });
    await db.insert(toolProfileBindings).values({ companyId: f.company.id, profileId: narrow.id, targetType: "agent", targetId: f.agent.id });
    await access.finishGalleryAppConnection(f.company.id, f.connection.id, {
      enabledCatalogEntryIds: f.catalog.map(tool => tool.id), askFirstCatalogEntryIds: [], access: { agentIds: [f.otherAgent.id] }, preserveExistingAccess: true,
    });
    expect((await access.listConnectionInstalls(f.connection.id, f.company.id)).map(install => install.targetId).sort()).toEqual([f.agent.id, f.otherAgent.id].sort());
    const effective = await access.getEffectiveToolAssignmentsForAgent(f.company.id, f.agent.id);
    expect(effective.installedConnections.map(connection => connection.id)).toContain(f.connection.id);
    expect(effective.allowedTools.map(tool => tool.id)).toEqual([f.catalog[0].id]);
    expect((await db.select().from(toolProfileBindings).where(eq(toolProfileBindings.profileId, appProfile.id))).map(binding => binding.targetId)).toEqual([f.otherAgent.id]);
  });

  it("creates and resolves an access card for a 46-tool connector without model-supplied tool names", async () => {
    const f = await accessFixture("notion");
    await db.insert(toolCatalogEntries).values(Array.from({ length: 43 }, (_, i) => ({
      companyId: f.company.id, connectionId: f.connection.id, name: `read_${i}`, toolName: `read_${i}`,
      entryKind: "tool" as const, status: "active" as const, riskLevel: "read" as const, versionHash: "v1",
    })));
    const request = await f.service.request(f.claims, "notion");
    const loaded = await f.service.loadIntent(request.interactionId!);
    expect(loaded.interaction.payload.accessRequest?.tools).toHaveLength(46);
    await expect(f.service.complete(request.interactionId!, f.connection.id, "grant-user", { canManageOrganizationGrant: true }))
      .resolves.toMatchObject({ status: "accepted" });
    expect((await f.service.search(f.claims, "notion")).results[0]).toMatchObject({ state: "ready", connectionId: f.connection.id });
    expect(await f.service.usableConnectionForAgent({ companyId: f.company.id, agentId: f.otherAgent.id,
      responsibleUserId: "grant-user", serviceSlug: "notion" })).toBeNull();
  });

  it("saves a human audience before OAuth without granting access and rechecks sharing authority", async () => {
    const f = await accessFixture("notion");
    const interaction = await issueThreadInteractionService(db).createConnectionIntent(f.issue, {
      payload: { version: 1, serviceSlug: "notion", serviceName: "Notion", requestingAgentId: f.agent.id,
        requestingAgentName: f.agent.name, phase: "requested" },
      sourceRunId: f.claims.run_id, addresseeUserId: "grant-user", idempotencyKey: randomUUID(),
    });
    const setupAccess = { connectionId: f.connection.id, access: "all_agents" as const };
    await expect(f.service.updatePhase(interaction.id, "authorizing", "grant-user", { setupAccess }))
      .rejects.toMatchObject({ status: 403 });
    await expect(f.service.updatePhase(interaction.id, "authorizing", "another-user", { setupAccess, canManageOrganizationGrant: true }))
      .rejects.toMatchObject({ status: 403 });
    await expect(f.service.updatePhase(interaction.id, "authorizing", "grant-user", {
      setupAccess: { connectionId: f.connection.id, access: { agentIds: [f.otherAgent.id] } },
      canManageOrganizationGrant: true,
    })).rejects.toThrow("Select the requesting agent");
    expect((await f.service.loadIntent(interaction.id)).interaction.payload.setupAccess).toBeUndefined();
    const incompleteDraft = { connectionId: f.connection.id, access: { agentIds: [] } };
    await f.service.updatePhase(interaction.id, "requested", "grant-user", { setupAccess: incompleteDraft });
    expect((await f.service.loadIntent(interaction.id)).interaction.payload.setupAccess).toEqual(incompleteDraft);
    await expect(f.service.updatePhase(interaction.id, "authorizing", "grant-user", { setupAccess: incompleteDraft }))
      .rejects.toThrow("Select the requesting agent");
    const restrictedSetup = { connectionId: f.connection.id, access: { agentIds: [f.agent.id] } };
    await f.service.updatePhase(interaction.id, "authorizing", "grant-user", { setupAccess: restrictedSetup });
    await f.service.updatePhase(interaction.id, "needs_retry", "grant-user");
    expect((await f.service.loadIntent(interaction.id)).interaction.payload.setupAccess).toEqual(restrictedSetup);
    await f.service.updatePhase(interaction.id, "authorizing", "grant-user", { setupAccess, canManageOrganizationGrant: true });
    await f.service.updatePhase(interaction.id, "needs_retry", "grant-user");
    expect((await f.service.loadIntent(interaction.id)).interaction.payload.setupAccess).toEqual(setupAccess);
    expect(await f.service.usableConnectionForAgent({ companyId: f.company.id, agentId: f.agent.id,
      responsibleUserId: "grant-user", serviceSlug: "notion" })).toBeNull();
    await expect(f.service.complete(interaction.id, f.connection.id, "grant-user", { oauthCompletion: true }))
      .rejects.toMatchObject({ status: 403 });
  });

  it("checks agent edit scope when saving task audiences and again at OAuth completion", async () => {
    const f = await accessFixture("notion");
    await db.update(companyMemberships).set({ membershipRole: "member" }).where(eq(companyMemberships.companyId, f.company.id));
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, f.company.id));
    const interaction = await issueThreadInteractionService(db).createConnectionIntent(f.issue, {
      payload: { version: 1, serviceSlug: "notion", serviceName: "Notion", requestingAgentId: f.agent.id, requestingAgentName: f.agent.name, phase: "requested" },
      sourceRunId: f.claims.run_id, addresseeUserId: "grant-user", idempotencyKey: randomUUID(),
    });
    const setupAccess = { connectionId: f.connection.id, access: { agentIds: [f.agent.id] } };
    await expect(f.service.updatePhase(interaction.id, "authorizing", "grant-user", { setupAccess })).rejects.toMatchObject({ status: 403 });
    await db.insert(principalPermissionGrants).values({ companyId: f.company.id, principalType: "user", principalId: "grant-user", permissionKey: "agents:configure", scope: { targetAgentIds: [f.agent.id] } });
    await f.service.updatePhase(interaction.id, "authorizing", "grant-user", { setupAccess });
    await expect(f.service.updatePhase(interaction.id, "authorizing", "grant-user", {
      setupAccess: { connectionId: f.connection.id, access: { agentIds: [f.agent.id, f.otherAgent.id] } }, canManageOrganizationGrant: true,
    })).rejects.toMatchObject({ status: 403 });
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, f.company.id));
    await expect(f.service.complete(interaction.id, f.connection.id, "grant-user", { oauthCompletion: true, canManageOrganizationGrant: true }))
      .rejects.toMatchObject({ status: 403 });
    expect((await f.service.loadIntent(interaction.id)).interaction.status).toBe("pending");
  });

  it("applies the selected audience for an organization OAuth grant without requiring personal credentials", async () => {
    const f = await accessFixture("notion");
    await db.update(toolConnections).set({ authKind: "oauth", credentialSecretRefs: [
      { secretId: randomUUID(), configPath: "oauth.access_token", versionSelector: "latest" },
    ] }).where(eq(toolConnections.id, f.connection.id));
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, f.connection.id));
    const interaction = await issueThreadInteractionService(db).createConnectionIntent(f.issue, {
      payload: { version: 1, serviceSlug: "notion", serviceName: "Notion", requestingAgentId: f.agent.id,
        requestingAgentName: f.agent.name, phase: "requested" },
      sourceRunId: f.claims.run_id, addresseeUserId: "grant-user", idempotencyKey: randomUUID(),
    });
    await f.service.updatePhase(interaction.id, "authorizing", "grant-user", {
      setupAccess: { connectionId: f.connection.id, access: "all_agents" }, canManageOrganizationGrant: true,
    });
    await expect(f.service.complete(interaction.id, f.connection.id, "grant-user", {
      oauthCompletion: true, canManageOrganizationGrant: true,
    })).resolves.toMatchObject({ status: "accepted" });
    await expect(f.service.usableConnectionForAgent({ companyId: f.company.id, agentId: f.otherAgent.id,
      responsibleUserId: "grant-user", serviceSlug: "notion" })).resolves.toMatchObject({ id: f.connection.id });
  });

  it("names a shared connection whose sign-in must be renewed instead of a generic attention reason", async () => {
    const f = await accessFixture("sentry");
    const [profile] = await db.insert(toolProfiles).values({ companyId: f.company.id, profileKey: randomUUID(), name: "Sentry", defaultAction: "allow", status: "active" }).returning();
    await db.insert(toolProfileBindings).values({ companyId: f.company.id, profileId: profile.id, targetType: "agent", targetId: f.agent.id });
    const sentry = async () => (await f.service.search(f.claims, "sentry")).results.find(item => item.service === "sentry");
    expect(await sentry()).toMatchObject({ state: "ready", connectionId: f.connection.id });
    // The rows a rejected refresh writes for an organization grant: the grant
    // needs reauthorization and the connection is disabled. lastError is unchanged.
    await db.update(connectionGrants).set({ status: "needs_reauthorization" })
      .where(eq(connectionGrants.connectionId, f.connection.id));
    await db.update(toolConnections).set({ authKind: "oauth", status: "draft", enabled: false })
      .where(eq(toolConnections.id, f.connection.id));
    const result = await sentry();
    expect(result).toMatchObject({ state: "needs_user_action", connectionId: null });
    expect(result?.reason).toContain("Saved sentry");
    expect(result?.reason).toMatch(/sign in again|signed in again/i);
    expect(result?.reason).toMatch(/reconnect/i);
  });

  it("does not name another person's private connection that must be renewed", async () => {
    const f = await accessFixture("sentry");
    await db.update(connectionGrants).set({ kind: "user", subjectUserId: "other-user", status: "needs_reauthorization" })
      .where(eq(connectionGrants.connectionId, f.connection.id));
    await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, f.connection.id));
    await db.update(toolConnections).set({
      name: "Private Sentry of another person", authKind: "oauth", credentialPolicy: "per_user", status: "draft", enabled: false,
    }).where(eq(toolConnections.id, f.connection.id));
    const result = (await f.service.search(f.claims, "sentry")).results.find(item => item.service === "sentry");
    expect(result).toBeDefined();
    expect(result?.reason).not.toContain("Private Sentry of another person");
  });

  it("creates a scoped access card and atomically accepts repeated clicks without granting other agents", async () => {
    const f = await accessFixture();
    const request = await f.service.request(f.claims, "composio", { connectionId: f.connection.id, toolNames: ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MANAGE_CONNECTIONS"] });
    expect((await f.service.search(f.claims, "composio")).results[0].state).toBe("needs_user_action");
    const loaded = await f.service.loadIntent(request.interactionId!);
    expect(loaded.interaction).toMatchObject({ title: "Grant Composio access to Default agent?", payload: { accessRequest: { connectionId: f.connection.id, tools: [ { toolName: "COMPOSIO_SEARCH_TOOLS", permission: "allowed" }, { toolName: "COMPOSIO_MANAGE_CONNECTIONS", permission: "ask_first" } ] } } });
    const repeated = await f.service.request(f.claims, "composio", { connectionId: f.connection.id, toolNames: ["COMPOSIO_MANAGE_CONNECTIONS", "COMPOSIO_SEARCH_TOOLS"] });
    expect(repeated.interactionId).toBe(request.interactionId);
    await expect(f.service.complete(request.interactionId!, f.connection.id, "grant-user")).rejects.toThrow("connection-management authority");
    await expect(f.service.complete(request.interactionId!, f.connection.id, "other-user", { canManageOrganizationGrant: true })).rejects.toThrow("addressed user");
    const results = await Promise.all([1, 2].map(() => f.service.complete(request.interactionId!, f.connection.id, "grant-user", { canManageOrganizationGrant: true })));
    expect(results.every(result => result.status === "accepted")).toBe(true);
    const effective = await toolAccessService(db).getEffectiveProfilesForAgent(f.company.id, f.agent.id);
    expect(effective.allowedTools.map(tool => tool.toolName).sort()).toEqual(["COMPOSIO_MANAGE_CONNECTIONS", "COMPOSIO_SEARCH_TOOLS"]);
    expect((await toolAccessService(db).getEffectiveProfilesForAgent(f.company.id, f.otherAgent.id)).allowedTools).toEqual([]);
    for (const [name, outcome] of [["COMPOSIO_SEARCH_TOOLS", "allow"], ["COMPOSIO_MANAGE_CONNECTIONS", "require_approval"], ["COMPOSIO_REMOTE_BASH_TOOL", "deny"]]) {
      const tool = f.catalog.find(tool => tool.toolName === name)!;
      const decision = await toolAccessPolicyService(db).decide({ companyId: f.company.id, actor: { actorType: "agent", actorId: f.agent.id, agentId: f.agent.id }, request: { connectionId: f.connection.id, catalogEntryId: tool.id, toolName: tool.toolName, arguments: {} } });
      expect(decision.decision).toBe(outcome);
    }
    expect(await db.select().from(toolProfileEntries).where(eq(toolProfileEntries.profileId, effective.profiles.find(profile => profile.profileKey.startsWith("connection-intent:"))!.id))).toHaveLength(2);
    const managedTool = f.catalog[1];
    await db.insert(toolPolicies).values({ companyId: f.company.id, name: "New block after approval", policyType: "block", selectors: { catalogEntryId: managedTool.id }, priority: 100 });
    const blocked = await toolAccessPolicyService(db).decide({ companyId: f.company.id, actor: { actorType: "agent", actorId: f.agent.id, agentId: f.agent.id }, request: { connectionId: f.connection.id, catalogEntryId: managedTool.id, toolName: managedTool.toolName, arguments: {} } });
    expect(blocked.decision).toBe("deny");

  });

  it("rejects changed tools and rolls back installs, grants, and acceptance", async () => {
    const f = await accessFixture();
    const request = await f.service.request(f.claims, "composio", { connectionId: f.connection.id });
    await db.update(toolCatalogEntries).set({ versionHash: "v2" }).where(eq(toolCatalogEntries.id, f.catalog[0].id));
    await expect(f.service.complete(request.interactionId!, f.connection.id, "grant-user", { canManageOrganizationGrant: true })).rejects.toThrow("tools changed");
    expect((await f.service.loadIntent(request.interactionId!)).interaction.status).toBe("pending");
    expect((await toolAccessService(db).listConnectionInstalls(f.connection.id, f.company.id)).some(install => install.targetType === "agent")).toBe(false);
    expect((await toolAccessService(db).getEffectiveProfilesForAgent(f.company.id, f.agent.id)).allowedTools).toEqual([]);
    const renewed = await f.service.request(f.claims, "composio", { connectionId: f.connection.id });
    expect(renewed.interactionId).not.toBe(request.interactionId);
    expect((await f.service.loadIntent(request.interactionId!)).interaction.status).toBe("expired");
    expect((await f.service.loadIntent(renewed.interactionId!)).interaction.payload.accessRequest?.tools[0].versionHash).toBe("v2");
  });

  it("revokes task-granted tools when the agent profile is removed, including Ask-first tools", async () => {
    const f = await accessFixture();
    const request = await f.service.request(f.claims, "composio", { connectionId: f.connection.id });
    await f.service.complete(request.interactionId!, f.connection.id, "grant-user", { canManageOrganizationGrant: true });
    const access = toolAccessService(db);
    const effective = await access.getEffectiveProfilesForAgent(f.company.id, f.agent.id);
    const profile = effective.profiles.find(profile => profile.profileKey.startsWith("connection-intent:"))!;
    await access.deleteProfile(profile.id, { force: false });
    expect((await access.getEffectiveProfilesForAgent(f.company.id, f.agent.id)).allowedTools).toEqual([]);
    expect(await db.select().from(toolPolicies).where(eq(toolPolicies.companyId, f.company.id))).toEqual([]);
    for (const tool of f.catalog.slice(0, 2)) {
      const decision = await toolAccessPolicyService(db).decide({
        companyId: f.company.id, actor: { actorType: "agent", actorId: f.agent.id, agentId: f.agent.id },
        request: { connectionId: f.connection.id, catalogEntryId: tool.id, toolName: tool.toolName, arguments: {} },
      });
      expect(decision.decision).toBe("deny");
    }
  });

  it("removes connection_intent approval policies on profile or entry deletion and ignores orphaned ones at runtime", async () => {
    const f = await accessFixture();
    const writeTool = f.catalog[1]!;
    const request = await f.service.request(f.claims, "composio", { connectionId: f.connection.id });
    await f.service.complete(request.interactionId!, f.connection.id, "grant-user", { canManageOrganizationGrant: true });

    const access = toolAccessService(db);
    const policySvc = toolAccessPolicyService(db);
    await access.finishGalleryAppConnection(f.company.id, f.connection.id, {
      enabledCatalogEntryIds: f.catalog.map(entry => entry.id),
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    });

    const decideWrite = () => policySvc.decide({
      companyId: f.company.id,
      actor: { actorType: "agent", actorId: f.agent.id, agentId: f.agent.id },
      request: { connectionId: f.connection.id, catalogEntryId: writeTool.id, toolName: writeTool.toolName, arguments: {} },
    });

    // While the connection-intent profile is active, its Ask-first policy still applies.
    expect(await decideWrite()).toMatchObject({ decision: "require_approval", reasonCode: "requires_approval_policy" });

    // Deleting the connection-intent profile removes its connection_intent policies and restores app:<connectionId> Allowed access.
    const effective = await access.getEffectiveProfilesForAgent(f.company.id, f.agent.id);
    const intentProfile = effective.profiles.find(profile => profile.profileKey.startsWith("connection-intent:"))!;
    await access.deleteProfile(intentProfile.id, { force: false });

    expect(await db.select().from(toolPolicies).where(eq(toolPolicies.companyId, f.company.id))).toEqual([]);
    expect(await decideWrite()).toMatchObject({ decision: "allow", allowed: true, reasonCode: "allow_profile" });

    // An already-orphaned connection_intent policy (with no active connection-intent profile) must not override Allowed at runtime.
    await db.insert(toolPolicies).values({
      companyId: f.company.id,
      name: `connection-intent:${f.agent.id}:${writeTool.id}`,
      policyType: "require_approval",
      priority: 0,
      enabled: true,
      selectors: { connectionId: f.connection.id, catalogEntryId: writeTool.id },
      conditions: { actor: { agentId: f.agent.id } },
      config: { source: "connection_intent", connectionId: f.connection.id, agentId: f.agent.id },
    });
    expect(await decideWrite()).toMatchObject({ decision: "allow", allowed: true, reasonCode: "allow_profile" });

    // A separate operator-authored require_approval policy still applies.
    const [operatorPolicy] = await db.insert(toolPolicies).values({
      companyId: f.company.id,
      name: "Operator approval rule",
      policyType: "require_approval",
      priority: 10,
      enabled: true,
      selectors: { connectionId: f.connection.id, catalogEntryId: writeTool.id },
    }).returning();
    expect(await decideWrite()).toMatchObject({ decision: "require_approval", matchedPolicyIds: [operatorPolicy!.id] });
    await db.delete(toolPolicies).where(eq(toolPolicies.id, operatorPolicy!.id));

    // Removing the write entry from an active connection-intent profile also cleans up its Ask-first policy.
    await db.delete(toolPolicies).where(eq(toolPolicies.companyId, f.company.id));
    const fresh = await accessFixture();
    const freshWrite = fresh.catalog[1]!;
    const freshReq = await fresh.service.request(fresh.claims, "composio", { connectionId: fresh.connection.id });
    await fresh.service.complete(freshReq.interactionId!, fresh.connection.id, "grant-user", { canManageOrganizationGrant: true });
    await access.finishGalleryAppConnection(fresh.company.id, fresh.connection.id, {
      enabledCatalogEntryIds: fresh.catalog.map(entry => entry.id),
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    });
    const freshEffective = await access.getEffectiveProfilesForAgent(fresh.company.id, fresh.agent.id);
    const freshIntentProfile = freshEffective.profiles.find(profile => profile.profileKey.startsWith("connection-intent:"))!;
    const [writeEntry] = await db.select().from(toolProfileEntries).where(and(
      eq(toolProfileEntries.profileId, freshIntentProfile.id),
      eq(toolProfileEntries.catalogEntryId, freshWrite.id),
    ));
    await access.deleteProfileEntry(writeEntry!.id);
    expect(await db.select().from(toolPolicies).where(eq(toolPolicies.companyId, fresh.company.id))).toEqual([]);
    expect(await policySvc.decide({
      companyId: fresh.company.id,
      actor: { actorType: "agent", actorId: fresh.agent.id, agentId: fresh.agent.id },
      request: { connectionId: fresh.connection.id, catalogEntryId: freshWrite.id, toolName: freshWrite.toolName, arguments: {} },
    })).toMatchObject({ decision: "allow", allowed: true, reasonCode: "allow_profile" });
  });

  it("preserves explicit blocks and rejects unrelated or invented requested tools", async () => {
    const f = await accessFixture();
    await expect(f.service.request(f.claims, "composio", { connectionId: randomUUID() })).rejects.toThrow("not eligible");
    await expect(f.service.request(f.claims, "composio", { connectionId: f.connection.id, toolNames: ["invented"] })).rejects.toThrow("active catalog");
    const request = await f.service.request(f.claims, "composio", { connectionId: f.connection.id });
    await db.insert(toolPolicies).values({ companyId: f.company.id, name: "Explicit block", policyType: "block", selectors: { catalogEntryId: f.catalog[1].id } });
    await expect(f.service.complete(request.interactionId!, f.connection.id, "grant-user", { canManageOrganizationGrant: true })).rejects.toThrow("existing policy blocks");
    await expect(f.service.request({ ...f.claims, company_id: randomUUID() }, "composio", { connectionId: f.connection.id })).rejects.toThrow();
  });

  it("lets an agent outside a GitHub grant request scoped access beyond the access-card catalog bound", async () => {
    // A personal grant was delegated and installed for the CEO only. An engineer
    // outside it still needs scoped discovery when a catalog exceeds 500 tools.
    const [company] = await db.insert(companies).values({ name: "GitHub grant fixture", issuePrefix: `H${randomUUID().slice(0, 7)}` }).returning();
    const [ceo] = await db.insert(agents).values({ companyId: company.id, name: "CEO", role: "ceo", adapterType: "process" }).returning();
    const [engineer] = await db.insert(agents).values({ companyId: company.id, name: "Frontend Engineer", role: "engineer", adapterType: "process" }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: "github-owner", membershipRole: "owner", status: "active" });
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Build storefront prototype (GitHub repo)", status: "in_progress", assigneeAgentId: engineer.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: engineer.id, status: "running", responsibleUserId: "github-owner", contextSnapshot: { issueId: issue.id } }).returning();
    const [application] = await db.insert(toolApplications).values({ companyId: company.id, applicationKey: randomUUID(), name: "GitHub", type: "mcp_http", metadata: { sourceTemplateKey: "github" } }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: company.id, applicationId: application.id, uid: randomUUID(), name: "GitHub", transport: "mcp_remote", authKind: "oauth", credentialPolicy: "per_user", enabled: true, status: "active", healthStatus: "ok", config: { sourceTemplateKey: "github" } }).returning();
    const [grant] = await db.insert(connectionGrants).values({ companyId: company.id, connectionId: connection.id, kind: "user", subjectUserId: "github-owner", status: "active" }).returning();
    await db.insert(connectionGrantDelegations).values({ companyId: company.id, grantId: grant.id, agentId: ceo.id, createdByUserId: "github-owner" });
    await db.insert(toolConnectionInstalls).values({ companyId: company.id, connectionId: connection.id, targetType: "agent", targetId: ceo.id });
    const readTools = ["get_file_contents", "get_me", "list_commits", ...Array.from({ length: 483 }, (_, index) => `read_tool_${index}`)];
    const writeTools = ["create_or_update_file", "create_repository", "push_files", ...Array.from({ length: 12 }, (_, index) => `write_tool_${index}`)];
    await db.insert(toolCatalogEntries).values([
      ...readTools.map(toolName => ({ toolName, riskLevel: "read" as const })),
      ...writeTools.map(toolName => ({ toolName, riskLevel: "write" as const })),
    ].map(tool => ({ ...tool, companyId: company.id, connectionId: connection.id, name: tool.toolName, versionHash: "v1", entryKind: "tool" as const, status: "active" as const })));
    const service = connectionIntentService(db);
    const engineerClaims = { ...claims, sub: engineer.id, company_id: company.id, run_id: run.id, responsible_user_id: "github-owner" };

    const search = await service.search(engineerClaims, "GitHub create private repository and push code");
    expect(search.results.find(result => result.service === "github")).toMatchObject({ state: "needs_user_action", connectionId: null });

    // The engineer follows the tool guidance and asks for GitHub. The refusal must
    // name the connection and its tools so the agent can make the scoped request.
    const refusal = await service.request(engineerClaims, "github").then(() => null, (error: Error) => error);
    expect(refusal).toMatchObject({ status: 422 });
    expect(refusal?.message).toContain(connection.id);
    for (const toolName of ["create_repository", "push_files", "read_tool_1"]) expect(refusal?.message).toContain(toolName);
    expect(refusal?.message).toContain("first 100 of 501");
    expect(refusal?.message).toContain("No access was granted");

    const scoped = await service.request(engineerClaims, "github", { connectionId: connection.id, toolNames: ["get_me", "create_repository", "push_files"] });
    expect(scoped.state).toBe("needs_user_action");
    await service.complete(scoped.interactionId!, connection.id, "github-owner", { canManageOrganizationGrant: true });
    expect(await service.request(engineerClaims, "github")).toMatchObject({ state: "ready", connectionId: connection.id });
  });

  it("declines access without changing permissions and expires requests after reassignment", async () => {
    const f = await accessFixture();
    const request = await f.service.request(f.claims, "composio", { connectionId: f.connection.id });
    await f.service.decline(request.interactionId!, "grant-user");
    expect((await toolAccessService(db).getEffectiveProfilesForAgent(f.company.id, f.agent.id)).allowedTools).toEqual([]);
    const other = await accessFixture();
    const pending = await other.service.request(other.claims, "composio", { connectionId: other.connection.id });
    await db.update(issues).set({ assigneeAgentId: other.otherAgent.id }).where(eq(issues.id, other.issue.id));
    await expect(other.service.complete(pending.interactionId!, other.connection.id, "grant-user", { canManageOrganizationGrant: true })).rejects.toThrow();
    expect((await toolAccessService(db).getEffectiveProfilesForAgent(other.company.id, other.agent.id)).allowedTools).toEqual([]);
  });

  it("batches connection grant eligibility queries in setupOptions without N+1 per-connection lookups", async () => {
    const f = await accessFixture("railway");
    const [personalConn] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.connection.applicationId,
      uid: randomUUID(),
      name: "Railway Personal",
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "per_user",
      enabled: true,
      status: "active",
      healthStatus: "ok",
      config: { sourceTemplateKey: "railway" },
    }).returning();
    const [otherUserConn] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.connection.applicationId,
      uid: randomUUID(),
      name: "Railway Other User",
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "per_user",
      enabled: true,
      status: "active",
      healthStatus: "ok",
      config: { sourceTemplateKey: "railway" },
    }).returning();
    await db.insert(connectionGrants).values([
      { companyId: f.company.id, connectionId: personalConn.id, kind: "user", subjectUserId: "grant-user", status: "active" },
      { companyId: f.company.id, connectionId: otherUserConn.id, kind: "user", subjectUserId: "someone-else", status: "active" },
    ]);
    const interaction = await issueThreadInteractionService(db).createConnectionIntent(f.issue, {
      payload: {
        version: 1,
        serviceSlug: "railway",
        serviceName: "Railway",
        requestingAgentId: f.agent.id,
        requestingAgentName: f.agent.name,
        phase: "requested",
      },
      sourceRunId: f.claims.run_id,
      addresseeUserId: "grant-user",
      idempotencyKey: randomUUID(),
    });

    const executedSql: string[] = [];
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      if (typeof args[0] === "string") executedSql.push(args[0]);
      return Reflect.apply(origUnsafe, this, args);
    };
    let setup: Awaited<ReturnType<typeof f.service.setupOptions>>;
    try {
      setup = await f.service.setupOptions(interaction.id);
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }

    expect(setup.existingConnections.map((connection) => connection.id)).toEqual([personalConn.id, f.connection.id]);
    expect(setup.service.state).toBe("needs_user_action");

    const grantQueries = executedSql.filter((q) => q.includes('from "connection_grants"'));
    expect(grantQueries).toHaveLength(1);
    expect(executedSql.some((q) => q.includes('"connection_grant_members"'))).toBe(false);
    expect(executedSql.some((q) => q.includes('"connection_grant_delegations"'))).toBe(false);
  });

  it("cancels a blocked connections_search query at the database deadline and releases the pool connection", async () => {
    const f = await accessFixture();
    const blockerDb = createDb(connectionString, { maxConnections: 1 });
    const boundedDb = createDb(connectionString, { maxConnections: 1 });
    let markLockAcquired!: () => void;
    const lockAcquired = new Promise<void>((resolve) => { markLockAcquired = resolve; });
    let releaseLock!: () => void;
    const holdLock = new Promise<void>((resolve) => { releaseLock = resolve; });
    const blockerTx = blockerDb.transaction(async (tx) => {
      await tx.execute(sql`lock table tool_connections in access exclusive mode`);
      markLockAcquired();
      await holdLock;
    });
    try {
      await lockAcquired;
      await expect(
        connectionIntentService(boundedDb).search(f.claims, "github", { timeoutMs: 150 }),
      ).rejects.toMatchObject({
        status: 504,
        details: { code: "connections_search_timeout" },
      });
      // While the lock is still held on tool_connections, the 1-connection pool
      // must already be free to serve unrelated queries.
      const [unrelated] = await boundedDb.execute<{ ok: number }>(sql`select 1 as ok`);
      expect(unrelated?.ok).toBe(1);
    } finally {
      releaseLock();
      await blockerTx.catch(() => undefined);
      await Promise.all([
        boundedDb.$client.end({ timeout: 2 }),
        blockerDb.$client.end({ timeout: 2 }),
      ]);
    }
  });

  it("aborts connections_search immediately when the caller signal is already aborted", async () => {
    const service = connectionIntentService(db);
    const controller = new AbortController();
    controller.abort(new Error("caller_aborted"));
    await expect(service.search(claims, "github", { signal: controller.signal })).rejects.toThrow("caller_aborted");
  });

  it("surfaces authorized saved AI connections (including routed Boundless) on matching AI provider results without leaking secrets", async () => {
    const suffix = randomUUID().slice(0, 8);
    const responsibleUserId = `ai-search-user-${suffix}`;
    const otherUserId = `ai-search-other-${suffix}`;
    const [company] = await db.insert(companies).values({
      name: `AI Search Co ${suffix}`,
      issuePrefix: `AIS${suffix.slice(0, 3).toUpperCase()}`,
    }).returning();
    const [otherCompany] = await db.insert(companies).values({
      name: `AI Search Other Co ${suffix}`,
      issuePrefix: `AIO${suffix.slice(0, 3).toUpperCase()}`,
    }).returning();
    const now = new Date();
    await db.insert(authUsers).values([
      { id: responsibleUserId, name: "Responsible User", email: `${responsibleUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: otherUserId, name: "Other User", email: `${otherUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
    ]);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: company!.id,
      name: "Hiring Agent",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(companyMemberships).values([
      { companyId: company!.id, principalType: "user", principalId: responsibleUserId, membershipRole: "owner", status: "active" },
      { companyId: company!.id, principalType: "user", principalId: otherUserId, membershipRole: "member", status: "active" },
      { companyId: company!.id, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" },
      { companyId: otherCompany!.id, principalType: "user", principalId: responsibleUserId, membershipRole: "owner", status: "active" },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId: company!.id,
      principalType: "agent",
      principalId: agentId,
      permissionKey: "tools:manage_connections",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId: company!.id,
      title: "Configure Boundless agent",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: company!.id,
      agentId,
      status: "running",
      responsibleUserId,
      contextSnapshot: { issueId },
    });

    const [boundlessApp] = await db.insert(toolApplications).values({
      companyId: company!.id,
      applicationKey: `app-gallery:boundless:${suffix}`,
      name: "Boundless",
      type: "mcp_http",
      metadata: { sourceTemplateKey: "boundless" },
    }).returning();
    const [otherBoundlessApp] = await db.insert(toolApplications).values({
      companyId: otherCompany!.id,
      applicationKey: `app-gallery:boundless-other:${suffix}`,
      name: "Boundless",
      type: "mcp_http",
      metadata: { sourceTemplateKey: "boundless" },
    }).returning();

    const boundlessAiConfig = {
      provider: "openai",
      method: "api_key",
      routing: { kind: "boundless", protocol: "chat" },
    };

    const insertAiConn = async (opts: {
      companyId: string;
      applicationId: string;
      name: string;
      kind: "organization" | "user";
      subjectUserId?: string;
      grantStatus?: "active" | "revoked";
      connStatus?: "active" | "archived";
      credentialPolicy?: "shared" | "per_user";
      createdByUserId: string;
      secretToken?: string;
      audienceUserIds?: string[];
    }) => {
      const [conn] = await db.insert(toolConnections).values({
        companyId: opts.companyId,
        applicationId: opts.applicationId,
        name: opts.name,
        uid: `ai-${randomUUID()}`,
        connectionPurpose: "ai",
        transport: "runtime_auth",
        authKind: "api_key",
        credentialPolicy: opts.credentialPolicy ?? (opts.kind === "user" ? "per_user" : "shared"),
        healthStatus: "ok",
        status: opts.connStatus ?? "active",
        enabled: true,
        createdByUserId: opts.createdByUserId,
        config: {
          sourceTemplateKey: "boundless",
          ai: boundlessAiConfig,
          ...(opts.secretToken ? { apiKey: opts.secretToken } : {}),
        },
        transportConfig: opts.secretToken ? { authorization: `Bearer ${opts.secretToken}` } : {},
      }).returning();
      const [grant] = await db.insert(connectionGrants).values({
        companyId: opts.companyId,
        connectionId: conn!.id,
        kind: opts.kind,
        status: opts.grantStatus ?? "active",
        subjectUserId: opts.subjectUserId ?? null,
        createdByUserId: opts.createdByUserId,
      }).returning();
      if (opts.audienceUserIds?.length) {
        await db.insert(connectionGrantMembers).values(
          opts.audienceUserIds.map((uid) => ({
            companyId: opts.companyId,
            grantId: grant!.id,
            subjectType: "user" as const,
            subjectId: uid,
          })),
        );
      }
      return { connection: conn!, grant: grant! };
    };

    const companyBoundless = await insertAiConn({
      companyId: company!.id,
      applicationId: boundlessApp!.id,
      name: "Company Boundless",
      kind: "organization",
      createdByUserId: responsibleUserId,
      secretToken: "sk-secret-boundless-company-token",
    });
    const personalBoundless = await insertAiConn({
      companyId: company!.id,
      applicationId: boundlessApp!.id,
      name: "My Personal Boundless",
      kind: "user",
      subjectUserId: responsibleUserId,
      createdByUserId: responsibleUserId,
      secretToken: "sk-secret-boundless-personal-token",
    });
    const customNamedBoundless = await insertAiConn({
      companyId: company!.id,
      applicationId: boundlessApp!.id,
      name: "Acme Production LLM",
      kind: "organization",
      createdByUserId: responsibleUserId,
    });
    // Unauthorized / excluded connections:
    await insertAiConn({
      companyId: company!.id,
      applicationId: boundlessApp!.id,
      name: "Other User Boundless",
      kind: "user",
      subjectUserId: otherUserId,
      createdByUserId: otherUserId,
    });
    await insertAiConn({
      companyId: company!.id,
      applicationId: boundlessApp!.id,
      name: "Restricted Shared Boundless",
      kind: "organization",
      createdByUserId: otherUserId,
      audienceUserIds: [otherUserId],
    });
    await insertAiConn({
      companyId: company!.id,
      applicationId: boundlessApp!.id,
      name: "Revoked Boundless",
      kind: "organization",
      grantStatus: "revoked",
      createdByUserId: responsibleUserId,
    });
    await insertAiConn({
      companyId: company!.id,
      applicationId: boundlessApp!.id,
      name: "Archived Boundless",
      kind: "organization",
      connStatus: "archived",
      createdByUserId: responsibleUserId,
    });
    await insertAiConn({
      companyId: otherCompany!.id,
      applicationId: otherBoundlessApp!.id,
      name: "Other Company Boundless",
      kind: "organization",
      createdByUserId: responsibleUserId,
    });

    const aiClaims: RuntimeToolsTokenClaims = {
      ...claims,
      sub: agentId,
      company_id: company!.id,
      run_id: runId,
      responsible_user_id: responsibleUserId,
    };

    const service = connectionIntentService(db);
    const search = await service.search(aiClaims, "Boundless AI model provider, existing saved connection");
    const boundlessResult = search.results.find((item) => item.service === "boundless");
    expect(boundlessResult).toBeDefined();
    expect(boundlessResult?.savedConnections).toEqual(expect.arrayContaining([
      {
        connectionId: companyBoundless.connection.id,
        grantId: companyBoundless.grant.id,
        name: "Company Boundless",
        provider: "openai",
        method: "api_key",
        ownership: "shared",
        status: "connected",
        routingKind: "boundless",
      },
      {
        connectionId: personalBoundless.connection.id,
        grantId: personalBoundless.grant.id,
        name: "My Personal Boundless",
        provider: "openai",
        method: "api_key",
        ownership: "personal",
        status: "connected",
        routingKind: "boundless",
      },
      {
        connectionId: customNamedBoundless.connection.id,
        grantId: customNamedBoundless.grant.id,
        name: "Acme Production LLM",
        provider: "openai",
        method: "api_key",
        ownership: "shared",
        status: "connected",
        routingKind: "boundless",
      },
    ]));
    expect(boundlessResult?.savedConnections).toHaveLength(3);
    const serialized = JSON.stringify(search);
    expect(serialized).not.toContain("sk-secret-boundless-company-token");
    expect(serialized).not.toContain("sk-secret-boundless-personal-token");
    expect(serialized).not.toContain("Other User Boundless");
    expect(serialized).not.toContain("Restricted Shared Boundless");
    expect(serialized).not.toContain("Revoked Boundless");
    expect(serialized).not.toContain("Archived Boundless");
    expect(serialized).not.toContain("Other Company Boundless");

    // Searching by a saved connection's custom name finds the AI provider entry and its savedConnections.
    const byName = await service.search(aiClaims, "Acme Production LLM");
    expect(byName.results[0]?.service).toBe("boundless");
    expect(byName.results[0]?.savedConnections?.map((c) => c.name)).toContain("Acme Production LLM");
    expect(byName.instruction).toContain("savedConnections");

    // Searching for an unauthorized connection name does not leak it.
    const byUnauthorizedName = await service.search(aiClaims, "Other User Boundless");
    expect(JSON.stringify(byUnauthorizedName.results)).not.toContain("Other User Boundless");

    // Instruction distinguishes connected accounts from expired/needs_attention accounts.
    expect(byName.instruction).toContain('status "connected"');
    expect(byName.instruction).toContain('"expired"');

    // Statement-count check: batching keeps AI connection authorization O(1) as saved AI connections grow,
    // and unrelated tool searches skip AI connection list/auth reads entirely.
    const beforeBaseline = databaseStatementCount();
    await service.search(aiClaims, "boundless");
    const statementsWithThree = databaseStatementCount() - beforeBaseline;

    for (let i = 0; i < 6; i++) {
      await insertAiConn({
        companyId: company!.id,
        applicationId: boundlessApp!.id,
        name: `Extra Boundless ${i}`,
        kind: "organization",
        createdByUserId: responsibleUserId,
      });
    }
    const beforeExpanded = databaseStatementCount();
    const expandedSearch = await service.search(aiClaims, "boundless");
    const statementsWithNine = databaseStatementCount() - beforeExpanded;
    expect(expandedSearch.results.find((item) => item.service === "boundless")?.savedConnections).toHaveLength(9);
    expect(statementsWithNine).toBeLessThanOrEqual(statementsWithThree + 2);

    // Unrelated tool search does not query ai_provider_defaults even with 9 saved AI connections.
    // First prove recordingDb observes ai_provider_defaults on a matching AI search.
    const recorder = recordingDb(db);
    const recordedService = connectionIntentService(recorder.db);
    await recordedService.search(aiClaims, "boundless");
    expect(recorder.statements.some((q) => q.includes('"ai_provider_defaults"'))).toBe(true);
    recorder.statements.length = 0;
    await recordedService.search(aiClaims, "linear");
    expect(recorder.statements.length).toBeGreaterThan(0);
    expect(recorder.statements.some((q) => q.includes('"ai_provider_defaults"'))).toBe(false);
  });

  it("omits savedConnections when the calling agent lacks connections:read permission or active membership", async () => {
    const suffix = randomUUID().slice(0, 8);
    const responsibleUserId = `ai-unauth-user-${suffix}`;
    const [company] = await db.insert(companies).values({
      name: `AI Unauth Co ${suffix}`,
      issuePrefix: `AIU${suffix.slice(0, 3).toUpperCase()}`,
    }).returning();
    const now = new Date();
    await db.insert(authUsers).values({ id: responsibleUserId, name: "Owner", email: `${responsibleUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId: company!.id,
      name: "Non-Member Agent",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    // Only the user has membership; the agent does NOT have an active companyMemberships row.
    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "user",
      principalId: responsibleUserId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId: company!.id,
      title: "Search Boundless without agent membership",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: company!.id,
      agentId,
      status: "running",
      responsibleUserId,
      contextSnapshot: { issueId },
    });
    const [boundlessApp] = await db.insert(toolApplications).values({
      companyId: company!.id,
      applicationKey: `app-gallery:boundless-unauth:${suffix}`,
      name: "Boundless",
      type: "mcp_http",
      metadata: { sourceTemplateKey: "boundless" },
    }).returning();
    const [conn] = await db.insert(toolConnections).values({
      companyId: company!.id,
      applicationId: boundlessApp!.id,
      name: "Secret Company Boundless",
      uid: `ai-${randomUUID()}`,
      connectionPurpose: "ai",
      transport: "runtime_auth",
      authKind: "api_key",
      credentialPolicy: "shared",
      healthStatus: "ok",
      status: "active",
      enabled: true,
      createdByUserId: responsibleUserId,
      config: {
        sourceTemplateKey: "boundless",
        ai: { provider: "openai", method: "api_key", routing: { kind: "boundless", protocol: "chat" } },
      },
    }).returning();
    await db.insert(connectionGrants).values({
      companyId: company!.id,
      connectionId: conn!.id,
      kind: "organization",
      status: "active",
      createdByUserId: responsibleUserId,
    });

    const unauthClaims: RuntimeToolsTokenClaims = {
      ...claims,
      sub: agentId,
      company_id: company!.id,
      run_id: runId,
      responsible_user_id: responsibleUserId,
    };
    const search = await connectionIntentService(db).search(unauthClaims, "boundless");
    const boundlessResult = search.results.find((item) => item.service === "boundless");
    expect(boundlessResult).toBeDefined();
    expect(boundlessResult?.savedConnections).toBeUndefined();
    expect(JSON.stringify(search)).not.toContain("Secret Company Boundless");

    // Even with active agent membership, lacking tools:manage_connections (or scoped to tool-only) must still omit savedConnections.
    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "agent",
      principalId: agentId,
      membershipRole: "member",
      status: "active",
    });
    const withoutGrant = await connectionIntentService(db).search(unauthClaims, "boundless");
    expect(withoutGrant.results.find((item) => item.service === "boundless")?.savedConnections).toBeUndefined();

    await db.insert(principalPermissionGrants).values({
      companyId: company!.id,
      principalType: "agent",
      principalId: agentId,
      permissionKey: "tools:manage_connections",
      scope: { purposes: ["tool"] },
    });
    const toolOnlyGrant = await connectionIntentService(db).search(unauthClaims, "boundless");
    expect(toolOnlyGrant.results.find((item) => item.service === "boundless")?.savedConnections).toBeUndefined();
  });

  it("rejects company-wide connections for low-trust agents with dedicated-connection guidance and allows a second dedicated connection", async () => {
    const f = await accessFixture("plain");
    const access = toolAccessService(db);

    // Mark the requesting agent as low_trust_review.
    await db
      .update(agents)
      .set({
        permissions: {
          trustPreset: "low_trust_review",
          authorizationPolicy: {
            trustPreset: "low_trust_review",
            reviewPreset: { id: "low_trust_review", version: 1, rawOutputDisposition: "quarantine" },
            trustBoundary: { companyId: f.company.id, mode: "low_trust_review", issueIds: [f.issue.id] },
          },
        },
      })
      .where(eq(agents.id, f.agent.id));

    // Install the first Plain connection company-wide ("Any agent").
    await access.finishGalleryAppConnection(f.company.id, f.connection.id, {
      enabledCatalogEntryIds: f.catalog.map((tool) => tool.id),
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    }, { actorType: "user", actorId: "grant-user" });

    // 1. Explicitly targeting the company-wide connectionId fails with clear guidance,
    //    and a normal connection_request must NOT build a dead-end accessRequest card.
    await expect(
      f.service.request(f.claims, "plain", { connectionId: f.connection.id }),
    ).rejects.toMatchObject({
      status: 409,
      message: "You can't grant a low-trust agent access to a company-wide connection. Instead, create a dedicated Plain connection and assign it explicitly to this agent.",
    });

    const req = await f.service.request(f.claims, "plain");
    expect(req.state).toBe("needs_user_action");
    const loaded = await f.service.loadIntent(req.interactionId!);
    expect(loaded.interaction.payload.accessRequest).toBeUndefined();

    // 2. setupOptions must signal requestedAgentLowTrust and exclude the company-wide connection.
    const setupOpts = await f.service.setupOptions(req.interactionId!, { canManageOrganizationGrant: true });
    expect(setupOpts.requestedAgentLowTrust).toBe(true);
    expect(setupOpts.existingConnections).toEqual([]);

    // 3. updatePhase must refuse selecting all_agents audience for a low-trust requester.
    await expect(
      f.service.updatePhase(req.interactionId!, "authorizing", "grant-user", {
        canManageOrganizationGrant: true,
        setupAccess: { connectionId: f.connection.id, access: "all_agents" },
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: "You can't grant a low-trust agent access to a company-wide connection. Instead, create a dedicated Plain connection and assign it explicitly to this agent.",
    });

    // 4. Attempting to complete against the company-wide connection fails with the clear message.
    await expect(
      f.service.complete(req.interactionId!, f.connection.id, "grant-user", { canManageOrganizationGrant: true }),
    ).rejects.toMatchObject({
      status: 409,
      message: "You can't grant a low-trust agent access to a company-wide connection. Instead, create a dedicated Plain connection and assign it explicitly to this agent.",
    });

    // 5. Creating a second dedicated Plain connection (not installed company-wide) works end-to-end:
    //    setupOptions surfaces ONLY the dedicated connection, complete() assigns it to the low-trust
    //    agent, and standard agents continue using the original company-wide Plain connection.
    const [dedicatedConn] = await db.insert(toolConnections).values({
      companyId: f.company.id,
      applicationId: f.connection.applicationId,
      name: "Plain (Support)",
      uid: `plain-dedicated-${randomUUID()}`,
      connectionPurpose: "tool",
      transport: "mcp_remote",
      authKind: "oauth",
      credentialPolicy: "shared",
      healthStatus: "ok",
      status: "active",
      enabled: true,
      config: { sourceTemplateKey: "plain", url: "https://mcp.plain.com/" },
    }).returning();
    await db.insert(connectionGrants).values({
      companyId: f.company.id,
      connectionId: dedicatedConn!.id,
      kind: "organization",
      status: "active",
      createdByUserId: "grant-user",
    });
    const [dedicatedTool] = await db.insert(toolCatalogEntries).values({
      companyId: f.company.id,
      applicationId: f.connection.applicationId,
      connectionId: dedicatedConn!.id,
      name: "getThreads",
      toolName: "getThreads",
      entryKind: "tool",
      status: "active",
      riskLevel: "read",
      versionHash: "v1",
    }).returning();
    await access.finishGalleryAppConnection(f.company.id, dedicatedConn!.id, {
      enabledCatalogEntryIds: [dedicatedTool!.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [] },
    }, { actorType: "user", actorId: "grant-user" });

    const setupOptsWithDedicated = await f.service.setupOptions(req.interactionId!, { canManageOrganizationGrant: true });
    expect(setupOptsWithDedicated.existingConnections.map((c) => c.id)).toEqual([dedicatedConn!.id]);

    const completed = await f.service.complete(req.interactionId!, dedicatedConn!.id, "grant-user", { canManageOrganizationGrant: true });
    expect(completed.status).toBe("accepted");
    expect(completed.result).toMatchObject({ outcome: "connected", connectionId: dedicatedConn!.id });

    // Low-trust agent resolves the dedicated connection; standard agent resolves the company-wide connection.
    await expect(f.service.usableConnectionForAgent({
      companyId: f.company.id,
      agentId: f.agent.id,
      responsibleUserId: "grant-user",
      serviceSlug: "plain",
    })).resolves.toMatchObject({ id: dedicatedConn!.id });
    await expect(f.service.usableConnectionForAgent({
      companyId: f.company.id,
      agentId: f.otherAgent.id,
      responsibleUserId: "grant-user",
      serviceSlug: "plain",
    })).resolves.toMatchObject({ id: f.connection.id });

    // 6. A pre-existing accessRequest card targeting the company-wide connection
    //    also fails with the dedicated-connection message rather than a generic policy block.
    const staleAccessCard = await issueThreadInteractionService(db).createConnectionIntent(f.issue, {
      payload: {
        version: 1,
        serviceSlug: "plain",
        serviceName: "Plain",
        requestingAgentId: f.agent.id,
        requestingAgentName: f.agent.name,
        phase: "requested",
        accessRequest: {
          connectionId: f.connection.id,
          connectionName: f.connection.name,
          tools: [{
            catalogEntryId: f.catalog[0]!.id,
            toolName: f.catalog[0]!.toolName,
            versionHash: f.catalog[0]!.versionHash,
            permission: "allowed",
          }],
        },
      },
      sourceRunId: f.claims.run_id,
      addresseeUserId: "grant-user",
      idempotencyKey: randomUUID(),
    });
    await expect(
      f.service.complete(staleAccessCard.id, f.connection.id, "grant-user", { canManageOrganizationGrant: true }),
    ).rejects.toMatchObject({
      status: 409,
      message: "You can't grant a low-trust agent access to a company-wide connection. Instead, create a dedicated Plain connection and assign it explicitly to this agent.",
    });

    // 7. Direct grantConnectionAgentTools without an agent install distinguishes
    //    deny_connection_not_installed from an explicit blocking policy.
    await expect(
      grantConnectionAgentTools(db, {
        connection: f.connection,
        agentId: f.agent.id,
        userId: "grant-user",
        tools: [{
          catalogEntryId: f.catalog[0]!.id,
          toolName: f.catalog[0]!.toolName,
          versionHash: f.catalog[0]!.versionHash,
          permission: "allowed",
        }],
        context: { issueId: f.issue.id, projectId: null },
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: "This connection is not installed for this agent. Assign a dedicated connection explicitly to this agent before granting tool access.",
    });
  });

  it("enforces dedicated-connection rules for standard agents under task-scoped or run-scoped low_trust_review", async () => {
    const f = await accessFixture("plain");
    const access = toolAccessService(db);

    await access.finishGalleryAppConnection(f.company.id, f.connection.id, {
      enabledCatalogEntryIds: f.catalog.map((tool) => tool.id),
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    }, { actorType: "user", actorId: "grant-user" });

    // Standard agent running with ONLY a run-scoped low_trust_review executionPolicy:
    // must NOT report the company-wide connection as ready, must exclude it from setupOptions,
    // and must reject all_agents audience and company-wide completion.
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          issueId: f.issue.id,
          executionPolicy: {
            mode: "normal",
            commentRequired: false,
            stages: [],
            authorizationPolicy: {
              trustPreset: "low_trust_review",
              reviewPreset: { id: "low_trust_review", version: 1, rawOutputDisposition: "quarantine" },
              trustBoundary: { companyId: f.company.id, mode: "low_trust_review", issueIds: [f.issue.id] },
            },
          },
        },
      })
      .where(eq(heartbeatRuns.id, f.claims.run_id));

    const runReq = await f.service.request(f.claims, "plain");
    expect(runReq.state).toBe("needs_user_action");
    expect((await f.service.loadIntent(runReq.interactionId!)).interaction.payload.accessRequest).toBeUndefined();
    const runOpts = await f.service.setupOptions(runReq.interactionId!, { canManageOrganizationGrant: true });
    expect(runOpts.requestedAgentLowTrust).toBe(true);
    expect(runOpts.existingConnections).toEqual([]);
    await expect(
      f.service.updatePhase(runReq.interactionId!, "authorizing", "grant-user", {
        canManageOrganizationGrant: true,
        setupAccess: { connectionId: f.connection.id, access: "all_agents" },
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.service.complete(runReq.interactionId!, f.connection.id, "grant-user", { canManageOrganizationGrant: true }),
    ).rejects.toMatchObject({
      status: 409,
      message: "You can't grant a low-trust agent access to a company-wide connection. Instead, create a dedicated Plain connection and assign it explicitly to this agent.",
    });

    // Clear run policy and instead apply task-scoped low_trust_review on the issue:
    // request() must still return needs_user_action (never ready via company-wide install).
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issue.id } }).where(eq(heartbeatRuns.id, f.claims.run_id));
    await db
      .update(issues)
      .set({
        executionPolicy: {
          mode: "normal",
          commentRequired: false,
          stages: [],
          authorizationPolicy: {
            trustPreset: "low_trust_review",
            reviewPreset: { id: "low_trust_review", version: 1, rawOutputDisposition: "quarantine" },
            trustBoundary: { companyId: f.company.id, mode: "low_trust_review", issueIds: [f.issue.id] },
          },
        },
      })
      .where(eq(issues.id, f.issue.id));

    const taskReq = await f.service.request(f.claims, "plain");
    expect(taskReq.state).toBe("needs_user_action");
    expect((await f.service.loadIntent(taskReq.interactionId!)).interaction.payload.accessRequest).toBeUndefined();
    const taskOpts = await f.service.setupOptions(taskReq.interactionId!, { canManageOrganizationGrant: true });
    expect(taskOpts.requestedAgentLowTrust).toBe(true);
    expect(taskOpts.existingConnections).toEqual([]);
  });

});

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issues,
  projects,
  toolApplications,
  toolConnections,
  toolMcpGateways,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createSlackTaskAuthorityRegistration } from "../services/chat-channels/slack/task-authority.js";
import { slackAssignedResource } from "../services/connectors/slack.js";
import { invalidateSlackPreparationAuthority, withSlackPreparationScope } from "../services/connectors/slack-authority.js";
import { syncSlackBotTools } from "../services/connectors/slack-catalog.js";
import { slackAuthorizationRevision } from "../services/connectors/slack-revision.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { recordingDb } from "./helpers/tool-gateway-listing-fixture.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("connectors.slack.resolve query budget and parity", () => {
  let db!: ReturnType<typeof createDb>;
  let database!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-slack-resolve-perf-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seedSlackFixture(endpointCount: number) {
    const [existingSettings] = await db.select().from(instanceSettings).limit(1);
    if (existingSettings) {
      await db
        .update(instanceSettings)
        .set({ experimental: { ...(existingSettings.experimental ?? {}), enableChatConnectors: true } })
        .where(eq(instanceSettings.id, existingSettings.id));
    } else {
      await db.insert(instanceSettings).values({
        experimental: { enableChatConnectors: true },
      });
    }

    const [company] = await db
      .insert(companies)
      .values({ name: `SlackPerf ${randomUUID()}`, issuePrefix: `SP${randomUUID().slice(0, 6).toUpperCase()}` })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({
        companyId: company!.id,
        name: "Slack Perf Agent",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })
      .returning();
    const [project] = await db
      .insert(projects)
      .values({ companyId: company!.id, name: `SlackPerf Project ${randomUUID()}` })
      .returning();
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "member",
    });
    const [issue] = await db
      .insert(issues)
      .values({
        companyId: company!.id,
        projectId: project!.id,
        title: "Slack perf task",
        status: "in_progress",
        assigneeAgentId: agent!.id,
      })
      .returning();
    const [comment] = await db
      .insert(issueComments)
      .values({
        companyId: company!.id,
        issueId: issue!.id,
        authorUserId: userId,
        body: "Check Slack please",
      })
      .returning();
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: company!.id,
        agentId: agent!.id,
        invocationSource: "assignment",
        status: "running",
        responsibleUserId: userId,
        contextSnapshot: {
          issueId: issue!.id,
          projectId: project!.id,
          commentId: comment!.id,
        },
      })
      .returning();

    const [application] = await db
      .insert(toolApplications)
      .values({
        companyId: company!.id,
        applicationKey: `slack-app-${randomUUID().slice(0, 8)}`,
        name: "Slack App",
        type: "mcp_http",
        status: "active",
      })
      .returning();

    const endpoints = [];
    for (let i = 0; i < endpointCount; i += 1) {
      const teamId = `T${randomUUID().slice(0, 8).toUpperCase()}`;
      const [connection] = await db
        .insert(toolConnections)
        .values({
          companyId: company!.id,
          applicationId: application!.id,
          name: `Slack Conn ${i}`,
          uid: `slack/${randomUUID()}`,
          connectionPurpose: "channel",
          transport: "chat_sdk",
          status: "active",
          enabled: true,
          healthStatus: "ok",
          config: {},
        })
        .returning();
      const [endpoint] = await db
        .insert(chatEndpoints)
        .values({
          companyId: company!.id,
          connectionId: connection!.id,
          assignedAgentId: agent!.id,
          provider: "slack",
          providerAccountId: teamId,
          botDisplayName: `Slack Bot ${i}`,
          publicId: randomUUID(),
          status: "active",
        })
        .returning();
      const [principal] = await db
        .insert(chatExternalPrincipals)
        .values({
          companyId: company!.id,
          provider: "slack",
          providerAccountId: teamId,
          externalId: `U${i}${randomUUID().slice(0, 6).toUpperCase()}`,
          isBot: false,
        })
        .returning();
      await db.insert(chatIdentityLinks).values({
        companyId: company!.id,
        endpointId: endpoint!.id,
        principalId: principal!.id,
        paperclipUserId: userId,
        status: "linked",
      });
      await db.transaction((tx) => syncSlackBotTools(tx, endpoint!, userId, true));
      endpoints.push({ endpoint: endpoint!, connection: connection! });
    }

    const noiseProfiles = await db
      .insert(toolProfiles)
      .values(
        Array.from({ length: 40 }, (_, i) => ({
          companyId: company!.id,
          profileKey: `noise-profile-${i}-${randomUUID().slice(0, 6)}`,
          name: `Noise Profile ${i}`,
          defaultAction: "deny" as const,
          status: "active" as const,
        })),
      )
      .returning();
    await db.insert(toolProfileBindings).values(
      noiseProfiles.map((p) => ({
        companyId: company!.id,
        profileId: p.id,
        targetType: "company" as const,
        targetId: company!.id,
      })),
    );
    await db.insert(toolProfileEntries).values(
      noiseProfiles.map((p, i) => ({
        companyId: company!.id,
        profileId: p.id,
        selectorType: "tool_name" as const,
        toolName: `noise_tool_${i}`,
        effect: "include" as const,
      })),
    );

    return { company: company!, agent: agent!, issue: issue!, run: run!, userId, endpoints };
  }

  it("batches profile/catalog checks and deduplicates preparation reads across multiple Slack endpoints", async () => {
    const f = await seedSlackFixture(3);
    const recorded = recordingDb(db);
    const { unregisterSlackTaskAuthority } = createSlackTaskAuthorityRegistration(recorded.db, {
      authorizeInboundWakeup: async () => {
        throw new Error("unexpected inbound wakeup");
      },
      resolveCredentials: async () => ({ botToken: "xoxb-test-token" }) as never,
    });

    try {
      const binding = {
        companyId: f.company.id,
        agentId: f.agent.id,
        issueId: f.issue.id,
        runId: f.run.id,
      };
      const resources = await withSlackPreparationScope(recorded.db, binding, () =>
        slackAssignedResource(recorded.db, binding),
      );
      expect(resources).toHaveLength(3);

      const statements = recorded.statements;
      const profileReads = statements.filter((s) => s.includes('"tool_profiles"') && !s.includes("hash_record_extended"));
      const catalogReads = statements.filter((s) => s.includes('from "tool_catalog_entries"') && !s.includes("hash_record_extended"));
      const settingsReads = statements.filter((s) => s.includes('from "instance_settings"'));
      const runOriginReads = statements.filter((s) => s.includes('from "heartbeat_runs"'));
      const revisionReads = statements.filter((s) => s.includes("hash_record_extended"));

      expect(statements.length).toBeLessThanOrEqual(30);
      expect(profileReads).toHaveLength(1);
      expect(profileReads[0]).toContain('"tool_profile_entries"."company_id"');
      expect(catalogReads).toHaveLength(1);
      expect(settingsReads).toHaveLength(1);
      expect(runOriginReads.length).toBeLessThanOrEqual(2);
      expect(revisionReads).toHaveLength(3);
      expect(revisionReads[0]).toContain('"bound_bindings"');

      const issueScope = { issueId: f.issue.id, projectId: f.issue.projectId };
      const directRevision = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        issueScope,
      );
      expect(directRevision).toMatch(/^[0-9a-f]{64}$/);
      expect(revisionReads[0]).toContain('"relevant_profiles"');

      const otherConnId = randomUUID();
      const [unrelatedIntentProfile] = await db
        .insert(toolProfiles)
        .values({
          companyId: f.company.id,
          profileKey: `connection-intent:${otherConnId}:${f.agent.id}`,
          name: "Other connection intent profile",
          defaultAction: "allow",
          status: "active",
          metadata: { source: "connection_intent", connectionId: otherConnId, agentId: f.agent.id },
        })
        .returning();
      await db.insert(toolProfileBindings).values({
        companyId: f.company.id,
        profileId: unrelatedIntentProfile!.id,
        targetType: "agent",
        targetId: f.agent.id,
      });
      await db.insert(toolProfileEntries).values({
        companyId: f.company.id,
        profileId: unrelatedIntentProfile!.id,
        selectorType: "tool_name",
        toolName: "other_intent_tool",
        effect: "include",
      });
      const afterUnrelatedIntent = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        issueScope,
      );
      expect(afterUnrelatedIntent).toBe(directRevision);

      const gatewayId = randomUUID();
      const [gatewayProfile] = await db
        .insert(toolProfiles)
        .values({
          companyId: f.company.id,
          profileKey: `gw-${randomUUID()}`,
          name: "Gateway profile",
          defaultAction: "allow",
          status: "active",
        })
        .returning();
      await db.insert(toolProfileBindings).values({
        companyId: f.company.id,
        profileId: gatewayProfile!.id,
        targetType: "gateway",
        targetId: gatewayId,
      });
      await db.insert(toolProfileEntries).values({
        companyId: f.company.id,
        profileId: gatewayProfile!.id,
        selectorType: "tool_name",
        toolName: "gw_tool",
        effect: "include",
      });
      const revWithGatewayUnscoped = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        issueScope,
      );
      expect(revWithGatewayUnscoped).not.toBe(directRevision);
      const revWithMatchingGateway = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        { ...issueScope, gatewayId },
      );
      expect(revWithMatchingGateway).toBe(revWithGatewayUnscoped);
      const revWithNullGateway = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        { ...issueScope, gatewayId: null },
      );
      expect(revWithNullGateway).toBe(directRevision);
      const revWithOtherGateway = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        { ...issueScope, gatewayId: randomUUID() },
      );
      expect(revWithOtherGateway).toBe(directRevision);
      const baselineWithGateway = revWithGatewayUnscoped;

      const revBeforeNullIssueBinding = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        { issueId: null, projectId: null },
      );
      const [otherIssueProfile] = await db
        .insert(toolProfiles)
        .values({
          companyId: f.company.id,
          profileKey: `issue-${randomUUID()}`,
          name: "Other issue profile",
          defaultAction: "allow",
          status: "active",
        })
        .returning();
      await db.insert(toolProfileBindings).values({
        companyId: f.company.id,
        profileId: otherIssueProfile!.id,
        targetType: "issue",
        targetId: randomUUID(),
      });
      const [otherProjectProfile] = await db
        .insert(toolProfiles)
        .values({
          companyId: f.company.id,
          profileKey: `project-${randomUUID()}`,
          name: "Other project profile",
          defaultAction: "allow",
          status: "active",
        })
        .returning();
      await db.insert(toolProfileBindings).values({
        companyId: f.company.id,
        profileId: otherProjectProfile!.id,
        targetType: "project",
        targetId: randomUUID(),
      });
      const revAfterNullIssueBinding = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        { issueId: null, projectId: null },
      );
      expect(revAfterNullIssueBinding).toBe(revBeforeNullIssueBinding);
      const revAfterOtherIssueAndProject = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        issueScope,
      );
      expect(revAfterOtherIssueAndProject).toBe(baselineWithGateway);

      let revBeforeOwnIssueBinding = baselineWithGateway;
      if (f.issue.projectId) {
        await db.insert(toolProfileBindings).values({
          companyId: f.company.id,
          profileId: otherProjectProfile!.id,
          targetType: "project",
          targetId: f.issue.projectId,
        });
        const revAfterOwnProjectBinding = await slackAuthorizationRevision(
          db,
          f.company.id,
          f.endpoints[0]!.endpoint.id,
          f.endpoints[0]!.connection.id,
          f.agent.id,
          f.userId,
          issueScope,
        );
        expect(revAfterOwnProjectBinding).not.toBe(baselineWithGateway);
        revBeforeOwnIssueBinding = revAfterOwnProjectBinding;
      }
      await db.insert(toolProfileBindings).values({
        companyId: f.company.id,
        profileId: otherIssueProfile!.id,
        targetType: "issue",
        targetId: f.issue.id,
      });
      const revAfterOwnIssueBinding = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        issueScope,
      );
      expect(revAfterOwnIssueBinding).not.toBe(revBeforeOwnIssueBinding);

      const [otherAppProfile] = await db
        .insert(toolProfiles)
        .values({
          companyId: f.company.id,
          profileKey: `app:${otherConnId}`,
          name: "Other app profile",
          defaultAction: "deny",
          status: "active",
          metadata: { source: "app_gallery_finish", connectionId: otherConnId },
        })
        .returning();
      await db.insert(toolProfileBindings).values({
        companyId: f.company.id,
        profileId: otherAppProfile!.id,
        targetType: "agent",
        targetId: f.agent.id,
      });
      const revOtherAppDeny = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        { issueId: f.issue.id, projectId: null },
      );
      await db
        .update(toolProfiles)
        .set({ defaultAction: "allow" })
        .where(eq(toolProfiles.id, otherAppProfile!.id));
      const revOtherAppAllow = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        { issueId: f.issue.id, projectId: null },
      );
      expect(revOtherAppAllow).not.toBe(revOtherAppDeny);

      recorded.statements.length = 0;
      await withSlackPreparationScope(recorded.db, binding, async () => {
        const rev1 = await slackAuthorizationRevision(
          recorded.db,
          f.company.id,
          f.endpoints[0]!.endpoint.id,
          f.endpoints[0]!.connection.id,
          f.agent.id,
          f.userId,
          issueScope,
        );
        const rev2 = await slackAuthorizationRevision(
          recorded.db,
          f.company.id,
          f.endpoints[0]!.endpoint.id,
          f.endpoints[0]!.connection.id,
          f.agent.id,
          f.userId,
          issueScope,
        );
        expect(rev2).toBe(rev1);
        expect(recorded.statements.filter((s) => s.includes("hash_record_extended"))).toHaveLength(1);
        const revNullGw = await slackAuthorizationRevision(
          recorded.db,
          f.company.id,
          f.endpoints[0]!.endpoint.id,
          f.endpoints[0]!.connection.id,
          f.agent.id,
          f.userId,
          { ...issueScope, gatewayId: null },
        );
        expect(revNullGw).not.toBe(rev1);
        expect(recorded.statements.filter((s) => s.includes("hash_record_extended"))).toHaveLength(2);
        invalidateSlackPreparationAuthority(recorded.db, binding);
        const rev3 = await slackAuthorizationRevision(
          recorded.db,
          f.company.id,
          f.endpoints[0]!.endpoint.id,
          f.endpoints[0]!.connection.id,
          f.agent.id,
          f.userId,
          issueScope,
        );
        expect(rev3).toBe(rev1);
        expect(recorded.statements.filter((s) => s.includes("hash_record_extended"))).toHaveLength(3);
      });

      const [otherAgent] = await db
        .insert(agents)
        .values({ companyId: f.company.id, name: "Other Agent", role: "engineer" })
        .returning();
      const [otherAgentGwProfile] = await db
        .insert(toolProfiles)
        .values({
          companyId: f.company.id,
          profileKey: `native:${randomUUID()}`,
          name: "Other agent native gateway profile",
          defaultAction: "allow",
          status: "active",
          metadata: { source: "paperclip_runner" },
        })
        .returning();
      const [otherAgentGateway] = await db
        .insert(toolMcpGateways)
        .values({
          companyId: f.company.id,
          name: "Other agent gateway",
          slug: `other-agent-gw-${randomUUID().slice(0, 8)}`,
          profileId: otherAgentGwProfile!.id,
          agentId: otherAgent!.id,
        })
        .returning();
      const revBeforeOtherAgentGateway = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        issueScope,
      );
      await db.insert(toolProfileBindings).values({
        companyId: f.company.id,
        profileId: otherAgentGwProfile!.id,
        targetType: "gateway",
        targetId: otherAgentGateway!.id,
      });
      const revAfterOtherAgentGateway = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        issueScope,
      );
      expect(revAfterOtherAgentGateway).toBe(revBeforeOtherAgentGateway);

      const [ownAgentGwProfile] = await db
        .insert(toolProfiles)
        .values({
          companyId: f.company.id,
          profileKey: `native:${randomUUID()}`,
          name: "Own agent gateway profile",
          defaultAction: "allow",
          status: "active",
          metadata: { source: "paperclip_runner" },
        })
        .returning();
      const [ownAgentGateway] = await db
        .insert(toolMcpGateways)
        .values({
          companyId: f.company.id,
          name: "Own agent gateway",
          slug: `own-agent-gw-${randomUUID().slice(0, 8)}`,
          profileId: ownAgentGwProfile!.id,
          agentId: f.agent.id,
          issueId: f.issue.id,
        })
        .returning();
      await db.insert(toolProfileBindings).values({
        companyId: f.company.id,
        profileId: ownAgentGwProfile!.id,
        targetType: "gateway",
        targetId: ownAgentGateway!.id,
      });
      const revAfterOwnAgentGateway = await slackAuthorizationRevision(
        db,
        f.company.id,
        f.endpoints[0]!.endpoint.id,
        f.endpoints[0]!.connection.id,
        f.agent.id,
        f.userId,
        issueScope,
      );
      expect(revAfterOwnAgentGateway).not.toBe(revBeforeOtherAgentGateway);

      await db
        .update(toolProfiles)
        .set({ status: "disabled" })
        .where(eq(toolProfiles.profileKey, `slack-bot:${f.endpoints[0]!.endpoint.id}`));
      const afterDisableProfile = await withSlackPreparationScope(recorded.db, binding, () =>
        slackAssignedResource(recorded.db, binding),
      );
      expect(afterDisableProfile).toHaveLength(2);

      await db
        .update(companyMemberships)
        .set({ status: "suspended" })
        .where(eq(companyMemberships.principalId, f.userId));
      const afterSuspendMember = await withSlackPreparationScope(recorded.db, binding, () =>
        slackAssignedResource(recorded.db, binding),
      );
      expect(afterSuspendMember).toHaveLength(0);

      await db
        .update(companyMemberships)
        .set({ status: "active" })
        .where(eq(companyMemberships.principalId, f.userId));
      await instanceSettingsService(recorded.db).updateExperimental({ enableChatConnectors: false });
      recorded.statements.length = 0;
      const afterDisableConnectors = await withSlackPreparationScope(recorded.db, binding, () =>
        slackAssignedResource(recorded.db, binding),
      );
      expect(afterDisableConnectors).toHaveLength(0);
      expect(recorded.statements.filter((s) => s.includes('from "heartbeat_runs"'))).toHaveLength(0);
    } finally {
      unregisterSlackTaskAuthority();
    }
  });
});

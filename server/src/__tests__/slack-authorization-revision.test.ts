import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  agents, chatEndpointResources, chatEndpoints, chatExternalPrincipals, chatIdentityLinks,
  companies, connectionGrants, createDb, toolApplications, toolCatalogEntries, toolConnections,
  toolPolicies, toolProfileBindings, toolProfileEntries, toolProfiles,
} from "@paperclipai/db";
import { applyConnectorSkills } from "../services/connector-runtime.js";
import { slackAuthorizationRevision } from "../services/connectors/slack-revision.js";
import {
  attachPaperclipSessionMetadataToSessionParams,
  buildEffectiveRunSessionConfigMetadata,
  resolveTaskSessionConfigFreshness,
} from "../services/heartbeat/workspaces.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("Slack authorization revision", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyIds: string[] = [];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-slack-revision-");
    db = createDb(database.connectionString);
  }, 20_000);

  afterEach(async () => {
    for (const companyId of companyIds.splice(0)) {
      await db.delete(chatEndpoints).where(eq(chatEndpoints.companyId, companyId));
      await db.delete(agents).where(eq(agents.companyId, companyId));
      await db.delete(companies).where(eq(companies.id, companyId));
    }
  });
  afterAll(async () => { await database?.cleanup(); });

  async function fixture() {
    const [company] = await db.insert(companies).values({ name: `Revision ${randomUUID()}`, issuePrefix: `SR${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    companyIds.push(company.id);
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Revision agent" }).returning();
    const [application] = await db.insert(toolApplications).values({ companyId: company.id, name: "Slack", type: "mcp_http" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: company.id, applicationId: application.id, name: "Slack", uid: randomUUID(), transport: "mcp_remote" }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({ companyId: company.id, connectionId: connection.id, assignedAgentId: agent.id, provider: "slack", publicId: randomUUID(), status: "active" }).returning();
    const [resource] = await db.insert(chatEndpointResources).values({ companyId: company.id, endpointId: endpoint.id, type: "channel", providerResourceId: randomUUID(), label: "Allowed channel", enabled: true }).returning();
    const [principal] = await db.insert(chatExternalPrincipals).values({ companyId: company.id, provider: "slack", providerAccountId: randomUUID(), externalId: randomUUID() }).returning();
    const userId = randomUUID();
    const [link] = await db.insert(chatIdentityLinks).values({ companyId: company.id, endpointId: endpoint.id, principalId: principal.id, paperclipUserId: userId, status: "linked" }).returning();
    const [grant] = await db.insert(connectionGrants).values({ companyId: company.id, connectionId: connection.id, subjectUserId: userId, kind: "user" }).returning();
    const [catalog] = await db.insert(toolCatalogEntries).values({ companyId: company.id, connectionId: connection.id, name: "Read", toolName: "read", versionHash: "version-one" }).returning();
    const [profile] = await db.insert(toolProfiles).values({ companyId: company.id, profileKey: randomUUID(), name: "Allowed tools" }).returning();
    const [entry] = await db.insert(toolProfileEntries).values({ companyId: company.id, profileId: profile.id, selectorType: "connection", connectionId: connection.id, effect: "include" }).returning();
    const [binding] = await db.insert(toolProfileBindings).values({ companyId: company.id, profileId: profile.id, targetType: "agent", targetId: agent.id }).returning();
    const [policy] = await db.insert(toolPolicies).values({ companyId: company.id, name: "Read policy", policyType: "allow", selectors: { connectionId: connection.id } }).returning();
    const revision = (reader = db) => slackAuthorizationRevision(reader, company.id, endpoint.id, connection.id, agent.id, userId);
    return { company, agent, connection, endpoint, resource, link, grant, catalog, profile, entry, binding, policy, userId, revision };
  }

  it("returns one bounded digest in one SQL statement with 47,930 retained entries", async () => {
    const f = await fixture();
    for (let start = 1; start < 47_930; start += 1000) {
      await db.insert(toolProfileEntries).values(Array.from({ length: Math.min(1000, 47_930 - start) }, (_, offset) => ({
        companyId: f.company.id, profileId: f.profile.id, selectorType: "tool_name" as const,
        toolName: `tool_${start + offset}`, effect: "include" as const, conditions: { allowed: ["read", "inspect"], text: "λ" },
      })));
    }
    await db.execute(sql`analyze tool_profile_entries`);
    let reads = 0;
    let capturedQuery = "";
    let capturedParams: unknown[] = [];
    const measured = drizzle(db.$client, {
      logger: {
        logQuery: (query, params) => {
          reads++;
          capturedQuery = query;
          capturedParams = params;
        },
      },
    }) as typeof db;
    const cpu = process.cpuUsage();
    const started = performance.now();
    const revision = await f.revision(measured);
    console.info(JSON.stringify({ entries: 47_930, reads, elapsedMs: performance.now() - started, cpuMicros: process.cpuUsage(cpu) }));
    expect(revision).toMatch(/^[0-9a-f]{64}$/);
    expect(reads).toBe(1);
    const [explainRow] = await db.$client.unsafe(
      `explain (format json) ${capturedQuery}`,
      capturedParams as never[],
    ) as Array<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>;
    const planNodes: Array<Record<string, unknown>> = [];
    const visitPlan = (node: Record<string, unknown>) => {
      planNodes.push(node);
      const children = node.Plans;
      if (Array.isArray(children)) {
        for (const child of children) {
          if (child && typeof child === "object") visitPlan(child as Record<string, unknown>);
        }
      }
    };
    visitPlan(explainRow!["QUERY PLAN"][0]!.Plan);
    expect(planNodes.some(node => node["Node Type"] === "Sort")).toBe(false);
    expect(planNodes.some(node => node["Index Name"] === "tool_profile_entries_pkey")).toBe(false);
    expect(await f.revision()).toBe(revision);
    const canceled = await db.transaction(async tx => {
      await tx.execute(sql`set local statement_timeout = '1ms'`);
      return f.revision(tx as unknown as typeof db);
    }).then(() => null, error => error.cause ?? error);
    expect(canceled).toMatchObject({ code: "57014" });
    expect(await f.revision()).toBe(revision);
  }, 30_000);

  it.each(["resource", "identity", "grant", "catalog", "policy", "profile", "entry", "binding"] as const)("invalidates after a %s authorization change", async kind => {
    const f = await fixture();
    const before = await f.revision();
    const changes = {
      resource: () => db.update(chatEndpointResources).set({ enabled: false }).where(eq(chatEndpointResources.id, f.resource.id)),
      identity: () => db.update(chatIdentityLinks).set({ status: "revoked" }).where(eq(chatIdentityLinks.id, f.link.id)),
      grant: () => db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.grant.id)),
      catalog: () => db.update(toolCatalogEntries).set({ quarantinedAt: new Date() }).where(eq(toolCatalogEntries.id, f.catalog.id)),
      policy: () => db.update(toolPolicies).set({ enabled: false }).where(eq(toolPolicies.id, f.policy.id)),
      profile: () => db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, f.profile.id)),
      entry: () => db.update(toolProfileEntries).set({ effect: "exclude" }).where(eq(toolProfileEntries.id, f.entry.id)),
      binding: () => db.update(toolProfileBindings).set({ priority: 1 }).where(eq(toolProfileBindings.id, f.binding.id)),
    };
    await changes[kind]();
    expect(await f.revision()).not.toBe(before);
  });

  it("ignores another company and other users' links, grants, and agent bindings", async () => {
    const own = await fixture();
    const before = await own.revision();
    const foreign = await fixture();
    await db.update(toolProfiles).set({ metadata: { changed: true } }).where(eq(toolProfiles.id, foreign.profile.id));
    const [otherPrincipal] = await db.insert(chatExternalPrincipals).values({ companyId: own.company.id, provider: "slack", providerAccountId: randomUUID(), externalId: randomUUID() }).returning();
    const otherUserId = randomUUID();
    await db.insert(chatIdentityLinks).values({ companyId: own.company.id, endpointId: own.endpoint.id, principalId: otherPrincipal.id, paperclipUserId: otherUserId, status: "linked" });
    await db.insert(connectionGrants).values({ companyId: own.company.id, connectionId: own.connection.id, subjectUserId: otherUserId, kind: "user" });
    await db.insert(toolProfileBindings).values({ companyId: own.company.id, profileId: own.profile.id, targetType: "agent", targetId: randomUUID() });

    const [otherAgent] = await db.insert(agents).values({ companyId: own.company.id, name: "Other bot agent" }).returning();
    const [otherApp] = await db.insert(toolApplications).values({ companyId: own.company.id, name: "GitHub", type: "mcp_http" }).returning();
    const [otherConnection] = await db.insert(toolConnections).values({ companyId: own.company.id, applicationId: otherApp.id, name: "GitHub", uid: randomUUID(), transport: "mcp_remote" }).returning();
    const [otherProfile] = await db.insert(toolProfiles).values({ companyId: own.company.id, profileKey: `github-bot:${randomUUID()}`, name: `GitHub bot ${randomUUID()}` }).returning();
    await db.insert(toolProfileBindings).values({ companyId: own.company.id, profileId: otherProfile.id, targetType: "agent", targetId: otherAgent.id });
    await db.insert(toolProfileEntries).values({ companyId: own.company.id, profileId: otherProfile.id, selectorType: "connection", connectionId: otherConnection.id, effect: "include" });
    await db.insert(toolProfileEntries).values({ companyId: own.company.id, profileId: own.profile.id, selectorType: "connection", connectionId: otherConnection.id, effect: "include" });
    await db.insert(toolPolicies).values({ companyId: own.company.id, name: `Other policy ${randomUUID()}`, policyType: "allow", selectors: { connectionId: otherConnection.id } });
    await db.insert(toolPolicies).values({ companyId: own.company.id, name: `Other agent policy ${randomUUID()}`, policyType: "allow", selectors: { agentId: otherAgent.id } });
    await db.update(toolProfiles).set({ metadata: { syncedAt: "2026-12-16T04:44:29.752Z" } }).where(eq(toolProfiles.id, otherProfile.id));

    expect(await own.revision()).toBe(before);
  });

  it("invalidates when a company-wide profile or company-wide policy changes", async () => {
    const own = await fixture();
    const [companyProfile] = await db.insert(toolProfiles).values({ companyId: own.company.id, profileKey: `company-default:${randomUUID()}`, name: `Company default ${randomUUID()}` }).returning();
    await db.insert(toolProfileBindings).values({ companyId: own.company.id, profileId: companyProfile.id, targetType: "company", targetId: own.company.id });
    const [companyEntry] = await db.insert(toolProfileEntries).values({ companyId: own.company.id, profileId: companyProfile.id, selectorType: "connection", connectionId: own.connection.id, effect: "include" }).returning();
    const [companyPolicy] = await db.insert(toolPolicies).values({ companyId: own.company.id, name: `Company wildcard ${randomUUID()}`, policyType: "allow", selectors: {} }).returning();

    const beforeProfile = await own.revision();
    await db.update(toolProfiles).set({ defaultAction: "allow" }).where(eq(toolProfiles.id, companyProfile.id));
    const afterProfile = await own.revision();
    expect(afterProfile).not.toBe(beforeProfile);

    await db.update(toolProfileEntries).set({ effect: "exclude" }).where(eq(toolProfileEntries.id, companyEntry.id));
    const afterEntry = await own.revision();
    expect(afterEntry).not.toBe(afterProfile);

    await db.update(toolPolicies).set({ enabled: false }).where(eq(toolPolicies.id, companyPolicy.id));
    expect(await own.revision()).not.toBe(afterEntry);
  });

  it("invalidates on empty-string or non-string policy selectors and non-connection entries carrying another connectionId", async () => {
    const own = await fixture();
    const [otherApp] = await db.insert(toolApplications).values({ companyId: own.company.id, name: "Other", type: "mcp_http" }).returning();
    const [otherConnection] = await db.insert(toolConnections).values({ companyId: own.company.id, applicationId: otherApp.id, name: "Other", uid: randomUUID(), transport: "mcp_remote" }).returning();

    const beforeEmptyPolicy = await own.revision();
    const [emptyConnectionPolicy] = await db.insert(toolPolicies).values({
      companyId: own.company.id,
      name: `Empty selector ${randomUUID()}`,
      policyType: "block",
      selectors: { connectionId: "", agentIds: [own.agent.id] },
    }).returning();
    const afterEmptyPolicy = await own.revision();
    expect(afterEmptyPolicy).not.toBe(beforeEmptyPolicy);

    await db.update(toolPolicies).set({ enabled: false }).where(eq(toolPolicies.id, emptyConnectionPolicy.id));
    const afterEmptyPolicyToggle = await own.revision();
    expect(afterEmptyPolicyToggle).not.toBe(afterEmptyPolicy);

    const [nonStringPolicy] = await db.insert(toolPolicies).values({
      companyId: own.company.id,
      name: `Array selector ${randomUUID()}`,
      policyType: "block",
      selectors: { connectionId: [otherConnection.id], agentId: "" },
    }).returning();
    const afterNonStringPolicy = await own.revision();
    expect(afterNonStringPolicy).not.toBe(afterEmptyPolicyToggle);

    await db.delete(toolPolicies).where(eq(toolPolicies.id, nonStringPolicy.id));
    const afterNonStringDelete = await own.revision();
    expect(afterNonStringDelete).not.toBe(afterNonStringPolicy);

    const [toolNameEntry] = await db.insert(toolProfileEntries).values({
      companyId: own.company.id,
      profileId: own.profile.id,
      selectorType: "tool_name",
      toolName: "slack.post_message",
      connectionId: otherConnection.id,
      effect: "include",
    }).returning();
    const afterToolNameInsert = await own.revision();
    expect(afterToolNameInsert).not.toBe(afterNonStringDelete);

    await db.update(toolProfileEntries).set({ effect: "exclude" }).where(eq(toolProfileEntries.id, toolNameEntry.id));
    expect(await own.revision()).not.toBe(afterToolNameInsert);
  });

  it("ignores message activity that cannot change authorization", async () => {
    const f = await fixture();
    const before = await f.revision();
    await db.update(chatEndpoints).set({ lastEventAt: new Date(), lastPublicationAt: new Date() }).where(eq(chatEndpoints.id, f.endpoint.id));
    await db.update(chatEndpointResources).set({ label: "Renamed channel", updatedAt: new Date() }).where(eq(chatEndpointResources.id, f.resource.id));
    expect(await f.revision()).toBe(before);
  });

  it("ignores non-authorization timestamp and metadata churn on own links, grants, profiles, entries, bindings, and policies", async () => {
    const f = await fixture();
    const before = await f.revision();
    const later = new Date(Date.now() + 60_000);
    await db.update(chatIdentityLinks).set({ updatedAt: later }).where(eq(chatIdentityLinks.id, f.link.id));
    await db.update(connectionGrants).set({ updatedAt: later }).where(eq(connectionGrants.id, f.grant.id));
    await db.update(toolProfiles).set({ updatedAt: later, newToolsReviewedAt: later, metadata: { syncedAt: later.toISOString() }, description: "Refreshed" }).where(eq(toolProfiles.id, f.profile.id));
    await db.update(toolProfileEntries).set({ updatedAt: later }).where(eq(toolProfileEntries.id, f.entry.id));
    await db.update(toolProfileBindings).set({ updatedAt: later, metadata: { note: "touched" } }).where(eq(toolProfileBindings.id, f.binding.id));
    await db.update(toolPolicies).set({ updatedAt: later, description: "Refreshed" }).where(eq(toolPolicies.id, f.policy.id));
    expect(await f.revision()).toBe(before);
  });

  it("invalidates when access-controlling toolProfiles.metadata fields change", async () => {
    const f = await fixture();
    const [appProfile] = await db.insert(toolProfiles).values({
      companyId: f.company.id,
      profileKey: `app:${f.connection.id}`,
      name: `App profile ${randomUUID()}`,
      metadata: { source: "app_gallery_finish", connectionId: f.connection.id, syncedAt: "2026-12-16T00:00:00.000Z" },
    }).returning();
    await db.insert(toolProfileBindings).values({
      companyId: f.company.id,
      profileId: appProfile.id,
      targetType: "company",
      targetId: f.company.id,
    });
    const before = await f.revision();
    await db.update(toolProfiles).set({
      metadata: { source: "app_gallery_finish", connectionId: f.connection.id, syncedAt: "2026-12-17T00:00:00.000Z" },
    }).where(eq(toolProfiles.id, appProfile.id));
    expect(await f.revision()).toBe(before);

    await db.update(toolProfiles).set({ metadata: {} }).where(eq(toolProfiles.id, appProfile.id));
    expect(await f.revision()).not.toBe(before);
  });

  it("is stable across timezone, physical row order, and scan plans", async () => {
    const f = await fixture();
    const prefix = randomUUID().slice(0, -12);
    const timestamp = new Date("2026-10-01T00:00:00.000Z");
    const rows = [3, 1, 2].map(value => ({
      id: `${prefix}${String(value).padStart(12, "0")}`,
      companyId: f.company.id, profileId: f.profile.id,
      selectorType: "tool_name" as const, effect: "include" as const,
      toolName: `ordered_${value}`, createdAt: timestamp, updatedAt: timestamp,
    }));
    await db.insert(toolProfileEntries).values(rows);
    const before = await f.revision();
    await db.transaction(async tx => {
      await tx.execute(sql`set local time zone 'America/New_York'`);
      await tx.execute(sql`set local plan_cache_mode = force_custom_plan`);
      await tx.execute(sql`set local enable_indexscan = off`);
      await tx.execute(sql`set local enable_indexonlyscan = off`);
      await tx.execute(sql`set local enable_bitmapscan = off`);
      const heapBefore = await tx.select({ id: toolProfileEntries.id }).from(toolProfileEntries)
        .where(eq(toolProfileEntries.companyId, f.company.id));
      expect(await f.revision(tx as unknown as typeof db)).toBe(before);
      await tx.delete(toolProfileEntries).where(inArray(toolProfileEntries.id, rows.map(row => row.id)));
      await tx.insert(toolProfileEntries).values([...rows].reverse());
      const heapAfter = await tx.select({ id: toolProfileEntries.id }).from(toolProfileEntries)
        .where(eq(toolProfileEntries.companyId, f.company.id));
      expect(heapAfter).not.toEqual(heapBefore);
      expect(heapAfter.map(row => row.id).sort()).toEqual(heapBefore.map(row => row.id).sort());
      expect(await f.revision(tx as unknown as typeof db)).toBe(before);
      await tx.execute(sql`set local enable_indexscan = on`);
      await tx.execute(sql`set local enable_indexonlyscan = on`);
      await tx.execute(sql`set local enable_seqscan = off`);
      expect(await f.revision(tx as unknown as typeof db)).toBe(before);
    });
    expect(await f.revision()).toBe(before);
  });

  it("distinguishes null, empty, Unicode, and delimited authorization values", async () => {
    const f = await fixture();
    const revisions = [await f.revision()];
    for (const conditions of [
      {},
      { text: "λ,{}" },
      { text: "λ", other: "{}" },
      { a: 1 },
      { a: "1" },
      { a: null },
    ]) {
      await db.update(toolProfileEntries).set({ conditions }).where(eq(toolProfileEntries.id, f.entry.id));
      revisions.push(await f.revision());
    }
    await db.update(toolProfileEntries).set({ toolName: "" }).where(eq(toolProfileEntries.id, f.entry.id));
    revisions.push(await f.revision());
    await db.update(toolProfileEntries).set({ toolName: "read" }).where(eq(toolProfileEntries.id, f.entry.id));
    revisions.push(await f.revision());
    expect(new Set(revisions).size).toBe(revisions.length);
  });

  it("distinguishes inserted and removed rows and repeats an empty snapshot", async () => {
    const f = await fixture();
    const before = await f.revision();
    await db.delete(toolProfileEntries).where(eq(toolProfileEntries.id, f.entry.id));
    expect(await f.revision()).not.toBe(before);
    const companyId = randomUUID();
    const empty = () => slackAuthorizationRevision(db, companyId, randomUUID(), randomUUID(), randomUUID(), randomUUID());
    expect(await empty()).toBe(await empty());
  });

  it("preserves warm session configFreshness across unrelated bot profile churn and resets on own authorization change", async () => {
    const own = await fixture();
    const buildMetadata = async () => {
      const authRev = await own.revision();
      const connectorConfig = await applyConnectorSkills(
        { provider: "codex", model: "gpt-5.4", lifecycleMode: "warm", idleTimeoutMs: 300_000 },
        [],
        [{
          key: "slack",
          label: "Slack",
          skillKey: "paperclipai/paperclip/slack",
          tools: [{ name: "slack.post_message", description: "Post message", inputSchema: { type: "object" } }],
          resources: [{
            id: own.endpoint.id,
            connectionId: own.connection.id,
            label: "Slack",
            metadata: { authorizationRevision: authRev },
          }],
        }],
      );
      return buildEffectiveRunSessionConfigMetadata({
        adapterType: "paperclip_runner",
        effectiveAdapterConfig: connectorConfig,
        agentRuntimeConfig: {},
        issueOverrides: null,
        workspaceConfig: null,
        environment: null,
        environmentEnv: null,
        projectEnv: null,
        routineEnv: null,
        runtimeSkills: connectorConfig.paperclipRuntimeSkills,
      });
    };

    const t1 = await buildMetadata();
    const storedTaskSessionParams = attachPaperclipSessionMetadataToSessionParams(
      { sessionId: randomUUID() },
      "gpt-5.4",
      t1,
    );

    const [otherAgent] = await db.insert(agents).values({ companyId: own.company.id, name: "GitHub Bot" }).returning();
    const [otherApp] = await db.insert(toolApplications).values({ companyId: own.company.id, name: "GitHub", type: "mcp_http" }).returning();
    const [otherConnection] = await db.insert(toolConnections).values({ companyId: own.company.id, applicationId: otherApp.id, name: "GitHub", uid: randomUUID(), transport: "mcp_remote" }).returning();
    const [otherProfile] = await db.insert(toolProfiles).values({ companyId: own.company.id, profileKey: `github-bot:${randomUUID()}`, name: `GitHub ${randomUUID()}` }).returning();
    await db.insert(toolProfileBindings).values({ companyId: own.company.id, profileId: otherProfile.id, targetType: "agent", targetId: otherAgent.id });
    await db.insert(toolProfileEntries).values({ companyId: own.company.id, profileId: otherProfile.id, selectorType: "connection", connectionId: otherConnection.id, effect: "include" });

    const t2 = await buildMetadata();
    const t2Freshness = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.4",
      taskSessionParams: storedTaskSessionParams,
      configMetadata: t2,
    });
    expect(t2Freshness.reset).toBe(false);
    expect(t2Freshness.changedCategories).toEqual([]);

    await db.update(toolProfileEntries).set({ effect: "exclude" }).where(eq(toolProfileEntries.id, own.entry.id));
    const t3 = await buildMetadata();
    const t3Freshness = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.4",
      taskSessionParams: storedTaskSessionParams,
      configMetadata: t3,
    });
    expect(t3Freshness.reset).toBe(true);
    // The assignment digest changes, while the static files stay identical.
    expect(t3Freshness.changedCategories).toEqual(["adapterConfig"]);
  });
});

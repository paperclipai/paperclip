import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  companies,
  createDb,
  issueComments,
  issues,
  toolApplications,
  toolActionRequests,
  toolCatalogEntries,
  toolConnections,
  toolInvocations,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  captureClientQueries,
  explainGenericPlan,
  flattenPlan,
} from "./helpers/query-plan.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { chatHistoryActionBlocks } from "./helpers/chat-history-proof.js";
import { readCachedToolProfileEntriesByProfileIds } from "../services/tool-access-read-cache.js";
import { toolAccessService } from "../services/tool-access.js";
import { createTokenBrokerAdmission } from "../services/tool-access/token-broker/admission.js";
import {
  deleteOrphanedConnectionIntentPolicies,
  syncConnectionIntentPoliciesForProfile,
} from "../services/tool-access/connection-intent-policies.js";
import { spekoAssignedResources } from "../services/voice/speko-agent-tools.js";
import { createFailedRetryNotices } from "../services/chat-channels/failed-retry-notices.js";
import {
  idleChatHistoryChecks,
  idleChatHistoryChecksForOwner,
} from "../services/chat-channels/idle-history-proof.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("round 4: tool_profile_entries and chat_actions scan elimination", () => {
  let db: Db;
  let connectionString: string;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    const tempDb = await startEmbeddedPostgresTestDatabase("paperclip-r4-tool-chat-scans-");
    connectionString = tempDb.connectionString;
    db = createDb(connectionString);
    cleanup = tempDb.cleanup;
  }, 60_000);

  afterAll(async () => {
    await cleanup?.();
  });

  async function seedBaseFixtures(label: string) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const catalogEntryId = randomUUID();
    const profileId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: `R4 ${label} ${companyId.slice(0, 6)}`,
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Agent ${label}`,
      role: "engineer",
      adapterType: "claude_local",
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: `App ${label} ${companyId.slice(0, 6)}`,
      type: "mcp_http",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      uid: `uid-${connectionId.slice(0, 8)}`,
      name: `Conn ${label}`,
      transport: "rest_api",
      status: "active",
      enabled: true,
    });
    await db.insert(toolCatalogEntries).values({
      id: catalogEntryId,
      companyId,
      applicationId,
      connectionId,
      name: "list_items",
      toolName: "list_items",
      versionHash: "v1",
      status: "active",
      riskLevel: "read",
    });
    await db.insert(toolProfiles).values({
      id: profileId,
      companyId,
      profileKey: `profile-${profileId.slice(0, 8)}`,
      name: `Profile ${label}`,
      status: "active",
      defaultAction: "deny",
    });
    await db.insert(toolProfileBindings).values({
      companyId,
      profileId,
      targetType: "agent",
      targetId: agentId,
    });
    await db.insert(toolProfileEntries).values({
      companyId,
      profileId,
      selectorType: "connection",
      connectionId,
      effect: "include",
    });

    return { companyId, agentId, applicationId, connectionId, catalogEntryId, profileId };
  }

  it("scopes spekoAssignedResources tool_profile_entries join with company_id and hits the index without Seq Scan", async () => {
    const { companyId, agentId, connectionId } = await seedBaseFixtures("speko");
    const endpointId = randomUUID();
    const profileId = randomUUID();

    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      assignedAgentId: agentId,
      provider: "speko",
      publicId: `pub-speko-${endpointId.slice(0, 8)}`,
      status: "active",
    });
    await db.insert(toolProfiles).values({
      id: profileId,
      companyId,
      profileKey: `speko-voice:${endpointId}`,
      name: `Speko voice ${endpointId}`,
      status: "active",
      defaultAction: "deny",
    });
    await db.insert(toolProfileBindings).values({
      companyId,
      profileId,
      targetType: "agent",
      targetId: agentId,
    });
    await db.insert(toolProfileEntries).values({
      companyId,
      profileId,
      selectorType: "connection",
      connectionId,
      effect: "include",
    });

    // Seed filler entries in another company so Postgres prefers index access on tool_profile_entries.
    const fillerCompanyId = randomUUID();
    const fillerProfileId = randomUUID();
    await db.insert(companies).values({
      id: fillerCompanyId,
      name: `Filler ${fillerCompanyId.slice(0, 6)}`,
      issuePrefix: `F${fillerCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    });
    await db.insert(toolProfiles).values({
      id: fillerProfileId,
      companyId: fillerCompanyId,
      profileKey: `filler-${fillerProfileId.slice(0, 8)}`,
      name: "Filler Profile",
      status: "active",
    });
    await db.insert(toolProfileEntries).values(
      Array.from({ length: 400 }, (_, i) => ({
        companyId: fillerCompanyId,
        profileId: fillerProfileId,
        selectorType: "tool_name" as const,
        toolName: `filler_tool_${i}`,
        effect: "include" as const,
      })),
    );
    await db.execute(sql`ANALYZE tool_profile_entries`);

    const { result, queries } = await captureClientQueries(db, () =>
      spekoAssignedResources(db, { companyId, agentId }),
    );
    expect(result).toEqual([{ id: endpointId, connectionId, label: "Speko voice" }]);
    const joinQuery = queries.find((q) => q.query.includes("tool_profile_entries"));
    expect(joinQuery).toBeDefined();
    expect(joinQuery!.query).toContain(`"tool_profile_entries"."company_id"`);

    const plan = await explainGenericPlan(db, joinQuery!);
    const entryScans = plan.filter((node) => node.relation === "tool_profile_entries");
    expect(entryScans.length).toBeGreaterThan(0);
    expect(entryScans.every((node) => node.type !== "Seq Scan")).toBe(true);
    expect(
      entryScans.some(
        (node) =>
          node.index === "tool_profile_entries_company_profile_idx"
          || node.index === "tool_profile_entries_connection_idx",
      ),
    ).toBe(true);
  });

  it("routes resolution, token-broker admission, and connection-intent policies through readCachedToolProfileEntriesByProfileIds with 0 warm-cache DB queries and tx bypass", async () => {
    const isolatedDb = createDb(connectionString);
    const meter = meterDatabaseStatements(isolatedDb, connectionString);
    try {
      const { companyId, agentId, connectionId, catalogEntryId, profileId } = await seedBaseFixtures("cache");

      const access = toolAccessService(isolatedDb);

      const countProfileEntryQueries = async <T>(fn: () => Promise<T>): Promise<{ result: T; count: number }> => {
        meter.startLog();
        let result: T;
        try {
          result = await fn();
        } finally {
          // stopLog called after try block
        }
        const statements = meter.stopLog();
        return {
          result,
          count: statements.filter((s) => s.sql.includes("tool_profile_entries")).length,
        };
      };

      // Prove the statement meter observes cold tool_profile_entries queries before asserting 0 on warm reads.
      const coldWarmup = await countProfileEntryQueries(() =>
        readCachedToolProfileEntriesByProfileIds(isolatedDb, companyId, [profileId]),
      );
      expect(coldWarmup.result).toHaveLength(1);
      expect(coldWarmup.count).toBe(1);

      // 1. profiles/resolution.ts: unfiltered profile-entry readers hit readCachedToolProfileEntriesByProfileIds
      expect(
        (await countProfileEntryQueries(() =>
          access.getEffectiveProfilesForAgent(companyId, agentId, { view: "connections" }),
        )).count,
      ).toBe(0);
      expect(
        (await countProfileEntryQueries(() =>
          access.getEffectiveProfilesForAgent(companyId, agentId),
        )).count,
      ).toBe(0);

      // 2. token-broker/admission.ts: hasExplicitConnectionTokenMintProfileGrant
      const admission = createTokenBrokerAdmission(isolatedDb, () => new Date());
      expect(
        (await countProfileEntryQueries(() =>
          admission.hasExplicitConnectionTokenMintProfileGrant({
            companyId,
            agentId,
            projectId: null,
            issueId: null,
            routineId: null,
          }),
        )).count,
      ).toBe(0);

      // 3. connection-intent-policies.ts: syncConnectionIntentPoliciesForProfile & deleteOrphanedConnectionIntentPolicies
      const intentProfileId = randomUUID();
      const intentProfileKey = `connection-intent:${connectionId}:${agentId}`;
      const intentProfileMeta = { source: "connection_intent", connectionId, agentId };
      await isolatedDb.insert(toolProfiles).values({
        id: intentProfileId,
        companyId,
        profileKey: intentProfileKey,
        name: "Intent Profile",
        status: "active",
        defaultAction: "deny",
        metadata: intentProfileMeta,
      });
      await isolatedDb.insert(toolProfileBindings).values({
        companyId,
        profileId: intentProfileId,
        targetType: "agent",
        targetId: agentId,
      });
      await isolatedDb.insert(toolProfileEntries).values({
        companyId,
        profileId: intentProfileId,
        selectorType: "catalog_entry",
        catalogEntryId,
        effect: "include",
      });
      const [policy] = await isolatedDb.insert(toolPolicies).values({
        companyId,
        name: "Intent approval",
        policyType: "require_approval",
        selectors: { catalogEntryId },
        config: { source: "connection_intent", connectionId, agentId },
      }).returning();

      // Prime cache for intentProfileId and prove cold read hits the DB.
      const coldIntentWarmup = await countProfileEntryQueries(() =>
        readCachedToolProfileEntriesByProfileIds(isolatedDb, companyId, [intentProfileId]),
      );
      expect(coldIntentWarmup.result).toHaveLength(1);
      expect(coldIntentWarmup.count).toBe(1);

      expect(
        (await countProfileEntryQueries(() =>
          syncConnectionIntentPoliciesForProfile(isolatedDb, companyId, {
            id: intentProfileId,
            profileKey: intentProfileKey,
            metadata: intentProfileMeta,
            defaultAction: "deny",
          }),
        )).count,
      ).toBe(0);

      expect(
        (await countProfileEntryQueries(() =>
          deleteOrphanedConnectionIntentPolicies(isolatedDb, companyId, connectionId, [policy!]),
        )).count,
      ).toBe(0);

      // Inside a transaction, readCachedToolProfileEntriesByProfileIds bypasses cache and observes uncommitted deletes.
      await isolatedDb.transaction(async (tx) => {
        await tx.delete(toolProfileEntries).where(
          sql`${toolProfileEntries.companyId} = ${companyId} AND ${toolProfileEntries.profileId} = ${intentProfileId}`,
        );
        await syncConnectionIntentPoliciesForProfile(tx, companyId, {
          id: intentProfileId,
          profileKey: intentProfileKey,
          metadata: intentProfileMeta,
          defaultAction: "deny",
        });
        // Policy should now be deleted inside the transaction because the uncommitted entry delete was observed.
        const remaining = await tx.select({ id: toolPolicies.id }).from(toolPolicies).where(
          sql`${toolPolicies.id} = ${policy!.id}`,
        );
        expect(remaining).toHaveLength(0);
      });
    } finally {
      meter.uninstall();
    }
  });

  it("emits SQL literal kind = 'failed_run_retry' in failed-retry-notices and uses partial index under force_generic_plan", async () => {
    const { companyId, agentId, connectionId } = await seedBaseFixtures("retry-notice");
    const endpointId = randomUUID();
    const issueId = randomUUID();
    const commentId = randomUUID();
    const conversationId = randomUUID();
    const actionId = randomUUID();

    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      assignedAgentId: agentId,
      provider: "slack",
      publicId: `pub-slack-${endpointId.slice(0, 8)}`,
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Retry notice issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorType: "user",
      authorUserId: "user-1",
      body: "Retry me",
    });
    await db.insert(chatConversations).values({
      id: conversationId,
      companyId,
      endpointId,
      issueId,
      externalConversationId: `C-${conversationId.slice(0, 8)}`,
      externalThreadId: `T-${conversationId.slice(0, 8)}`,
      externalLabel: "#general",
      state: "active",
      sessionGeneration: 1,
    });
    await db.insert(agentWakeupRequests).values({
      id: actionId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "chat_failed_retry",
      status: "deferred_issue_execution",
      payload: { issueId },
    });
    await db.insert(chatActions).values({
      id: actionId,
      companyId,
      endpointId,
      conversationId,
      kind: "failed_run_retry",
      providerActionId: `retry:${actionId}`,
      status: "processed",
      payload: { issueId, agentId },
      result: { code: "failed_chat_retry_durable" },
    });

    // Seed 350 unrelated actions so Postgres prefers partial index over Seq Scan.
    await db.insert(chatActions).values(
      Array.from({ length: 350 }, (_, i) => ({
        companyId,
        endpointId,
        conversationId,
        kind: "provider_effect",
        providerActionId: `filler-retry:${actionId}:${i}`,
        status: "processed",
        payload: {},
        result: { providerMessageId: `m-${i}`, threadId: `t-${i}` },
      })),
    );
    await db.execute(sql`ANALYZE chat_actions`);

    const notices = createFailedRetryNotices(db, {
      authorize: async () => ({ endpointId, conversationId, issueId, commentIds: [commentId] }),
      isExternalActionAuthorizationChange: () => false,
      isShuttingDown: () => false,
    });

    const { queries } = await captureClientQueries(db, () =>
      notices.loadFailedRetryNoticeScopes({ companyId }),
    );
    const scopeQuery = queries.find((q) => q.query.includes("chat_actions"));
    expect(scopeQuery).toBeDefined();
    expect(scopeQuery!.query).toContain(`= 'failed_run_retry'`);

    // Scoped by (companyId, issueId) hits chat_actions_company_issue_kind_idx under force_generic_plan.
    const { queries: scopedQueries } = await captureClientQueries(db, () =>
      notices.reconcileFailedRetryNotices({ scope: { companyId, issueId }, limit: 10 }),
    );
    const candidateQuery = scopedQueries.find(
      (q) => q.query.includes("chat_actions") && q.query.includes("agent_wakeup_requests"),
    );
    expect(candidateQuery).toBeDefined();
    expect(candidateQuery!.query).toContain(`= 'failed_run_retry'`);

    const plan = await explainGenericPlan(db, candidateQuery!);
    const actionScans = plan.filter((node) => node.relation === "chat_actions");
    expect(actionScans.length).toBeGreaterThan(0);
    expect(actionScans.every((node) => node.type !== "Seq Scan")).toBe(true);
    expect(
      actionScans.some(
        (node) =>
          node.index === "chat_actions_company_issue_kind_idx"
          || node.index === "chat_actions_failed_run_retry_created_idx",
      ),
    ).toBe(true);
  });

  it("idle-history-proof chat_actions uses disjoint partial-index UNION ALL arms without executing Seq Scan when pending work exists, while preserving exact semantics", async () => {
    // Use a dedicated fresh database for idle-history-proof because idle checks scan the whole table.
    const fresh = await startEmbeddedPostgresTestDatabase("paperclip-r4-idle-proof-");
    const idleDb = createDb(fresh.connectionString);
    try {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const applicationId = randomUUID();
      const connectionId = randomUUID();
      const endpointId = randomUUID();
      const deliveryId = randomUUID();

      await idleDb.insert(companies).values({
        id: companyId,
        name: "Idle Proof Co",
        issuePrefix: "IDLE",
      });
      await idleDb.insert(agents).values({
        id: agentId,
        companyId,
        name: "Idle Agent",
        role: "engineer",
        adapterType: "claude_local",
      });
      await idleDb.insert(toolApplications).values({
        id: applicationId,
        companyId,
        name: "Idle App",
        type: "mcp_http",
      });
      await idleDb.insert(toolConnections).values({
        id: connectionId,
        companyId,
        applicationId,
        uid: `uid-${connectionId.slice(0, 8)}`,
        name: "Idle Conn",
        transport: "rest_api",
        status: "active",
        enabled: true,
      });
      await idleDb.insert(chatEndpoints).values({
        id: endpointId,
        companyId,
        connectionId,
        assignedAgentId: agentId,
        provider: "slack",
        publicId: `pub-idle-${endpointId.slice(0, 8)}`,
        status: "active",
      });
      const rejectedDeliveryId = randomUUID();
      await idleDb.insert(chatDeliveries).values([
        {
          id: deliveryId,
          companyId,
          endpointId,
          providerEventId: "evt-1",
          deduplicationKey: "dedup-evt-1",
          eventKind: "message",
          state: "processed",
          processedAt: new Date(),
          normalizedEvent: { providerEventId: "evt-1", kind: "message" },
        },
        {
          id: rejectedDeliveryId,
          companyId,
          endpointId,
          providerEventId: "evt-rejected",
          deduplicationKey: "dedup-evt-rejected",
          eventKind: "message",
          state: "filtered",
          processedAt: new Date(),
          normalizedEvent: { providerEventId: "evt-rejected", kind: "message" },
        },
      ]);

      // Seed 500 completed provider_effect rows + 200 completed inbound_wakeup rows so
      // Postgres prefers the narrow partial indexes over both Seq Scan and broader kind indexes.
      await idleDb.insert(chatActions).values([
        ...Array.from({ length: 500 }, (_, i) => ({
          companyId,
          endpointId,
          kind: "provider_effect",
          providerActionId: `done:${i}`,
          status: "processed",
          payload: {},
          result: { providerMessageId: `msg-${i}`, threadId: `thr-${i}` },
        })),
        ...Array.from({ length: 200 }, (_, i) => ({
          companyId,
          endpointId,
          deliveryId: rejectedDeliveryId,
          kind: "inbound_wakeup",
          providerActionId: `done-inbound:${i}`,
          status: "failed",
          payload: {},
          result: { code: "inbound_wakeup_delivery_rejected" },
        })),
      ]);
      await idleDb.execute(sql`ANALYZE chat_actions`);

      const check = idleChatHistoryChecks.find((c) => c.reason === "chat_actions")!;

      const runExistsExplain = async () => {
        const [row] = await idleDb.$client.unsafe(
          `EXPLAIN (ANALYZE, FORMAT JSON) SELECT EXISTS (${check.query}) AS blocked`,
        );
        const plan = (row["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
        const nodes = flattenPlan(plan);
        const [res] = await idleDb.execute<{ blocked: boolean }>(
          sql`SELECT EXISTS (${sql.raw(check.query)}) AS blocked`,
        );
        return { blocked: res!.blocked, nodes };
      };

      // Baseline: all 500 rows are completed -> blocked = false.
      const baseline = await runExistsExplain();
      expect(baseline.blocked).toBe(false);

      // Verify each partial-index arm short-circuits via its partial index without executing a Seq Scan.
      const armCases: Array<{
        name: string;
        expectedIndexes: string[];
        row: typeof chatActions.$inferInsert;
      }> = [
        {
          name: "pending_work (status = received)",
          expectedIndexes: ["chat_actions_pending_work_idx"],
          row: {
            companyId,
            endpointId,
            kind: "provider_effect",
            providerActionId: "pending-received",
            status: "received",
            payload: {},
          },
        },
        {
          name: "pending_work (retryable failed)",
          expectedIndexes: ["chat_actions_pending_work_idx"],
          row: {
            companyId,
            endpointId,
            kind: "provider_effect",
            providerActionId: "pending-retryable-failed",
            status: "failed",
            payload: {},
            result: { code: "provider_effect_failed", retryable: "true" },
          },
        },
        {
          name: "continuation_work (interaction_wakeup issued)",
          expectedIndexes: ["chat_actions_continuation_work_idx"],
          row: {
            companyId,
            endpointId,
            kind: "interaction_wakeup",
            providerActionId: "continuation-issued",
            status: "issued",
            payload: {},
          },
        },
        {
          name: "inbound_wakeup_work (inbound_wakeup issued with delivery_id)",
          expectedIndexes: ["chat_actions_inbound_wakeup_work_idx"],
          row: {
            companyId,
            endpointId,
            deliveryId,
            kind: "inbound_wakeup",
            providerActionId: "inbound-issued",
            status: "issued",
            payload: {},
          },
        },
        {
          name: "github_terminal_work (github_response_comment processed non-final)",
          expectedIndexes: [
            "chat_actions_github_terminal_work_idx",
            "chat_actions_github_terminal_company_work_idx",
          ],
          row: {
            companyId,
            endpointId,
            deliveryId,
            kind: "github_response_comment",
            providerActionId: "gh-non-final",
            status: "processed",
            payload: {},
            result: { final: "false" },
          },
        },
      ];

      for (const armCase of armCases) {
        const id = randomUUID();
        await idleDb.insert(chatActions).values({ ...armCase.row, id });
        try {
          const { blocked, nodes } = await runExistsExplain();
          expect(blocked, armCase.name).toBe(true);
          expect(await chatHistoryActionBlocks(idleDb, id), armCase.name).toBe(true);

          // Confirm one of the expected partial indexes was scanned and executed.
          expect(
            nodes.some((n) => n.index !== undefined && armCase.expectedIndexes.includes(n.index) && (n.loops ?? 0) > 0),
            `${armCase.name} should execute one of ${armCase.expectedIndexes.join(", ")}`,
          ).toBe(true);
          // Confirm no Seq Scan on chat_actions was ever executed (loops > 0).
          const executedSeqScans = nodes.filter(
            (n) => n.relation === "chat_actions" && n.type === "Seq Scan" && (n.loops ?? 0) > 0,
          );
          expect(executedSeqScans, `${armCase.name} must not execute Seq Scan`).toHaveLength(0);

          // Confirm count(*) is exactly 1 (disjoint arms never double-count).
          const [cnt] = await idleDb.execute<{ count: number }>(
            sql`SELECT count(*)::int AS count FROM (${sql.raw(check.query)}) blockers`,
          );
          expect(cnt!.count, `${armCase.name} must not double-count`).toBe(1);

          // Confirm idleChatHistoryChecksForOwner([id]) exempts this action cleanly.
          const ownerCheck = idleChatHistoryChecksForOwner([id]).find((c) => c.reason === "chat_actions")!;
          const ownerQuery = typeof ownerCheck.query === "string" ? sql.raw(ownerCheck.query) : ownerCheck.query;
          const [ownerCnt] = await idleDb.execute<{ count: number }>(
            sql`SELECT count(*)::int AS count FROM (${ownerQuery}) blockers`,
          );
          expect(ownerCnt!.count, `${armCase.name} owner exemption`).toBe(0);
        } finally {
          await idleDb.delete(chatActions).where(sql`${chatActions.id} = ${id}::uuid`);
        }
      }

      // Verify 3-valued NULL logic edge case: status = 'failed' with result IS NULL MUST still block via remainder arm!
      const nullResultFailedId = randomUUID();
      await idleDb.insert(chatActions).values({
        id: nullResultFailedId,
        companyId,
        endpointId,
        kind: "provider_effect",
        providerActionId: "failed-null-result",
        status: "failed",
        payload: {},
        result: null,
      });
      try {
        expect(await chatHistoryActionBlocks(idleDb, nullResultFailedId)).toBe(true);
        const [cnt] = await idleDb.execute<{ count: number }>(
          sql`SELECT count(*)::int AS count FROM (${sql.raw(check.query)}) blockers`,
        );
        expect(cnt!.count).toBe(1);
      } finally {
        await idleDb.delete(chatActions).where(sql`${chatActions.id} = ${nullResultFailedId}::uuid`);
      }

      // Verify non-retryable terminal failed provider_effect does NOT block.
      const terminalFailedId = randomUUID();
      await idleDb.insert(chatActions).values({
        id: terminalFailedId,
        companyId,
        endpointId,
        kind: "provider_effect",
        providerActionId: "failed-terminal",
        status: "failed",
        payload: {},
        result: { code: "provider_effect_failed", retryable: "false" },
      });
      try {
        expect(await chatHistoryActionBlocks(idleDb, terminalFailedId)).toBe(false);
      } finally {
        await idleDb.delete(chatActions).where(sql`${chatActions.id} = ${terminalFailedId}::uuid`);
      }
    } finally {
      await fresh.cleanup();
    }
  }, 60_000);

  async function explainAutoPlan(planDb: ReturnType<typeof createDb>, captured: { query: string; params: unknown[] }) {
    const client = planDb.$client as unknown as {
      reserve: () => Promise<{
        unsafe: (q: string) => Promise<Array<Record<string, unknown>>>;
        (strings: TemplateStringsArray, ...values: unknown[]): Promise<Array<Record<string, unknown>>>;
        release: () => void;
      }>;
    };
    const stmtName = `auto_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const conn = await client.reserve();
    try {
      await conn.unsafe("SET plan_cache_mode = auto");
      try {
        await conn.unsafe(`PREPARE ${stmtName} AS ${captured.query}`);
        const [meta] = await conn`select parameter_types::text[] as parameter_types from pg_prepared_statements where name = ${stmtName}`;
        const paramTypes = (meta?.parameter_types as string[] | undefined) ?? [];
        const argsSql = captured.params.map((val, idx) => {
          const typ = paramTypes[idx] ?? "text";
          if (val === null || val === undefined) return `NULL::${typ}`;
          if (val instanceof Date) return `'${val.toISOString()}'::${typ}`;
          if (Array.isArray(val)) return `ARRAY[${val.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(",")}]::${typ}`;
          return `'${String(val).replace(/'/g, "''")}'::${typ}`;
        }).join(", ");
        const execSql = captured.params.length > 0 ? `EXECUTE ${stmtName}(${argsSql})` : `EXECUTE ${stmtName}`;
        const [explained] = await conn.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${execSql}`);
        return flattenPlan((explained!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan);
      } finally {
        await conn.unsafe(`DEALLOCATE ${stmtName}`).catch(() => {});
        await conn.unsafe("RESET plan_cache_mode").catch(() => {});
      }
    } finally {
      conn.release();
    }
  }

  it("bounds listAppsNeedingAttention and listProfileSummaries to company-managed indexed reads without Seq Scan on tool_profile_entries or tool_invocations", async () => {
    const { companyId, agentId, applicationId, connectionId, catalogEntryId, profileId } =
      await seedBaseFixtures("attention-and-summaries");

    const extraManagedIds = Array.from({ length: 29 }, () => randomUUID());
    await db.insert(toolProfiles).values(extraManagedIds.map((id, idx) => ({
      id, companyId, profileKey: `app:managed-${idx}`, name: `Managed Profile ${idx}`,
      status: idx === 28 ? ("archived" as const) : ("active" as const),
      defaultAction: idx === 27 ? ("allow" as const) : ("deny" as const),
    })));
    await db.insert(toolProfileEntries).values(extraManagedIds.slice(0, 27).map((id) => ({
      companyId, profileId: id, selectorType: "catalog_entry" as const, effect: "include" as const,
      applicationId, connectionId, catalogEntryId,
    })));

    await db.insert(toolCatalogEntries).values([
      {
        id: randomUUID(), companyId, applicationId, connectionId, name: "brand_new_tool", toolName: "brand_new_tool",
        versionHash: "v2", status: "active", riskLevel: "write", firstSeenAt: new Date("2099-01-01T00:00:00.000Z"),
      },
      {
        id: randomUUID(), companyId, applicationId, connectionId, name: "quarantined_tool", toolName: "quarantined_tool",
        versionHash: "v3", status: "quarantined", riskLevel: "destructive",
      },
    ]);

    const nativeProfileIds = Array.from({ length: 300 }, () => randomUUID());
    await db.insert(toolProfiles).values(nativeProfileIds.map((id, idx) => ({
      id, companyId, profileKey: idx % 2 === 0 ? `native:${agentId}:snap-${idx}` : `legacy-runner-snap-${idx}`,
      name: `Native Snapshot ${idx}`, status: "active" as const, defaultAction: "deny" as const,
      metadata: idx % 2 === 0 ? {} : { source: "paperclip_runner" },
    })));
    const nativeEntries: Array<typeof toolProfileEntries.$inferInsert> = [];
    for (const npId of nativeProfileIds) {
      for (let j = 0; j < 35; j++) {
        nativeEntries.push({
          companyId, profileId: npId, selectorType: "catalog_entry", effect: "include",
          applicationId, connectionId, catalogEntryId,
        });
      }
    }
    for (let i = 0; i < nativeEntries.length; i += 2000) {
      await db.insert(toolProfileEntries).values(nativeEntries.slice(i, i + 2000));
    }

    const pendingInvocationId = randomUUID();
    await db.insert(toolInvocations).values([
      { id: pendingInvocationId, companyId, applicationId, connectionId, catalogEntryId, toolName: "list_items", status: "pending" },
      ...Array.from({ length: 400 }, (_, idx) => ({
        companyId, applicationId, connectionId, catalogEntryId, toolName: `historical_tool_${idx}`, status: "succeeded" as const,
      })),
    ]);
    await db.insert(toolActionRequests).values([
      {
        companyId, invocationId: pendingInvocationId, status: "pending", canonicalArgumentsHash: "hash-pending",
        canonicalArgumentsSummary: { summary: "{}" }, signedArguments: "signed-payload",
      },
      {
        companyId, invocationId: pendingInvocationId, status: "pending", canonicalArgumentsHash: "hash-unsigned",
        canonicalArgumentsSummary: { summary: "{}" }, signedArguments: null,
      },
    ]);

    await db.execute(sql`ANALYZE tool_profiles, tool_profile_entries, tool_invocations, tool_action_requests, tool_catalog_entries`);

    const svc = toolAccessService(db);
    const attCaptured = await captureClientQueries(db, () => svc.listAppsNeedingAttention(companyId));
    expect(attCaptured.result.totals).toEqual({
      connections: 1, health: 0, quarantinedCatalogEntries: 1, pendingActionRequests: 1,
      newToolsPendingReview: 27, newToolsPendingProfiles: 27,
    });
    expect(attCaptured.result.apps[0]?.newToolsPendingProfiles.some((p) => p.profileName.startsWith("Native Snapshot"))).toBe(false);

    const attEntryQueries = attCaptured.queries.filter((q) => q.query.includes('"tool_profile_entries"'));
    expect(attEntryQueries.length).toBeGreaterThan(0);
    for (const q of attEntryQueries) {
      for (const [mode, nodes] of [
        ["auto", await explainAutoPlan(db, q)],
        ["generic", await explainGenericPlan(db, q)],
      ] as const) {
        const entryNodes = nodes.filter((n) => n.relation === "tool_profile_entries");
        expect(
          entryNodes.filter((n) => n.type === "Seq Scan" && (n.loops ?? 0) > 0),
          `listAppsNeedingAttention (${mode}) must not Seq Scan tool_profile_entries`,
        ).toHaveLength(0);
        expect(
          entryNodes.some((n) => n.index === "tool_profile_entries_company_profile_idx"),
          `listAppsNeedingAttention (${mode}) must use tool_profile_entries_company_profile_idx`,
        ).toBe(true);
      }
    }

    const attInvocationQueries = attCaptured.queries.filter((q) => q.query.includes('"tool_invocations"'));
    expect(attInvocationQueries.length).toBeGreaterThan(0);
    for (const q of attInvocationQueries) {
      for (const [mode, nodes] of [
        ["auto", await explainAutoPlan(db, q)],
        ["generic", await explainGenericPlan(db, q)],
      ] as const) {
        const invSeq = nodes.filter(
          (n) => n.relation === "tool_invocations" && n.type === "Seq Scan" && (n.loops ?? 0) > 0,
        );
        expect(invSeq, `listAppsNeedingAttention (${mode}) must not Seq Scan tool_invocations`).toHaveLength(0);
      }
    }

    // 2. Verify listProfileSummaries preserves exact summaries and never Seq Scans tool_profile_entries under auto or generic plan.
    const sumCaptured = await captureClientQueries(db, () => svc.listProfileSummaries(companyId));
    expect(sumCaptured.result).toHaveLength(30);
    const baseSummary = sumCaptured.result.find((p) => p.id === profileId);
    expect(baseSummary).toMatchObject({
      id: profileId,
      newToolsPendingCount: 0,
      summary: {
        accessMode: "selected",
        allowedToolCount: 2,
        totalToolCount: 2,
      },
    });
    const catalogScopedSummary = sumCaptured.result.find((p) => p.id === extraManagedIds[0]);
    expect(catalogScopedSummary).toMatchObject({
      id: extraManagedIds[0],
      newToolsPendingCount: 1,
      summary: {
        accessMode: "selected",
        allowedToolCount: 1,
        totalToolCount: 2,
      },
    });

    const sumEntryQueries = sumCaptured.queries.filter((q) => q.query.includes('"tool_profile_entries"'));
    expect(sumEntryQueries).toHaveLength(1);
    for (const [mode, nodes] of [
      ["auto", await explainAutoPlan(db, sumEntryQueries[0]!)],
      ["generic", await explainGenericPlan(db, sumEntryQueries[0]!)],
    ] as const) {
      const entryNodes = nodes.filter((n) => n.relation === "tool_profile_entries");
      expect(
        entryNodes.filter((n) => n.type === "Seq Scan" && (n.loops ?? 0) > 0),
        `listProfileSummaries (${mode}) must not Seq Scan tool_profile_entries`,
      ).toHaveLength(0);
      expect(
        entryNodes.some((n) => n.index === "tool_profile_entries_company_profile_idx"),
        `listProfileSummaries (${mode}) must use tool_profile_entries_company_profile_idx`,
      ).toBe(true);
    }
  }, 60_000);
});

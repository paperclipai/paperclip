import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  chatActions,
  chatConversations,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issues,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { slackBoardReplyBindings } from "../services/slack-board-messages.js";
import { createChatInboundAuthority } from "../services/chat-channels/inbound/authorization.js";
import { createInboundAdmission } from "../services/chat-channels/inbound/admission.js";

type ExplainNode = Record<string, unknown>;

function collectPlanStats(root: ExplainNode) {
  const scans: string[] = [];
  const walk = (node: ExplainNode) => {
    const nodeType = String(node["Node Type"] ?? "");
    const relation =
      typeof node["Relation Name"] === "string" ? node["Relation Name"] : "";
    const indexName =
      typeof node["Index Name"] === "string" ? node["Index Name"] : "";
    if (relation) {
      scans.push(
        indexName
          ? `${relation}:${nodeType}:${indexName}`
          : `${relation}:${nodeType}`,
      );
    }
    for (const child of (node.Plans as ExplainNode[] | undefined) ?? []) {
      walk(child);
    }
  };
  walk(root);
  const sharedHit = Number(root["Shared Hit Blocks"] ?? 0);
  const sharedRead = Number(root["Shared Read Blocks"] ?? 0);
  const execMs = Number(root["Actual Total Time"] ?? 0);
  return { scans, sharedBuffers: sharedHit + sharedRead, execMs };
}

async function explainSql(db: Db, query: string, params: unknown[] = []) {
  const [row] = await db.$client.unsafe(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
    params as never[],
  );
  const plan = (row!["QUERY PLAN"] as Array<{ Plan: ExplainNode }>)[0]!.Plan;
  return collectPlanStats(plan);
}

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("chat actions/endpoints/principals query plans and contention", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;

  let companyId!: string;
  let agentId!: string;
  let userId!: string;
  let connectionId!: string;
  let endpointId!: string;
  let principalId!: string;
  let issueId!: string;
  let conversationId!: string;
  let commentId!: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("chat-queries-perf-");
    db = createDb(temporary.connectionString);

    companyId = randomUUID();
    agentId = randomUUID();
    userId = `user-${randomUUID()}`;
    const applicationId = randomUUID();
    connectionId = randomUUID();
    endpointId = randomUUID();
    principalId = randomUUID();
    issueId = randomUUID();
    conversationId = randomUUID();
    commentId = randomUUID();
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Chat Perf Co",
      issuePrefix: "CPF",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Perf User",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "operator",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Perf Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, intervalSec: 0 } },
      permissions: {},
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Slack",
      type: "chat",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Slack Perf",
      uid: `slack-${endpointId}`,
      transport: "chat_sdk",
      connectionPurpose: "channel",
      enabled: true,
      status: "active",
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      provider: "slack",
      publicId: `pub-${endpointId}`,
      assignedAgentId: agentId,
      status: "active",
      providerAccountId: "TPERF",
      botExternalId: "BPERF",
      botUsername: "perfbot",
      setup: { step: "complete", runtimeGeneration: 1 } as never,
    });
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "slack",
      providerAccountId: "TPERF",
      externalId: "UPERF1",
      kind: "user",
      displayName: "Perf User",
      handle: "perfuser",
      isBot: false,
      lastSeenAt: now,
    });
    await db.insert(chatIdentityLinks).values({
      companyId,
      endpointId,
      principalId,
      paperclipUserId: userId,
      status: "linked",
      confirmedAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Perf Task",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(chatConversations).values({
      id: conversationId,
      companyId,
      endpointId,
      issueId,
      externalConversationId: "slack:CPERF",
      externalThreadId: "1700000000.000100",
      externalLabel: "#perf",
      state: "active",
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorType: "user",
      authorUserId: userId,
      body: "hello from board",
    });

    // Seed 15,000 chat_actions rows across common historical kinds.
    await db.$client.unsafe(
      `
      INSERT INTO chat_actions (
        id, company_id, endpoint_id, conversation_id, principal_id,
        kind, provider_action_id, payload, status, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        $1::uuid,
        $2::uuid,
        $3::uuid,
        $4::uuid,
        CASE
          WHEN g <= 5000 THEN 'slack_session_sync'
          WHEN g <= 10000 THEN 'receipt_reaction'
          WHEN g <= 13000 THEN 'inbound_wakeup'
          WHEN g <= 14500 THEN 'provider_effect'
          ELSE 'slack_board_message'
        END,
        'bulk-action-' || g::text,
        CASE
          WHEN g > 14500 THEN jsonb_build_object(
            'issueId', $5::text,
            'userId', 'other-user',
            'agentId', $6::text,
            'commentId', gen_random_uuid()::text,
            'principalId', $4::text
          )
          WHEN g BETWEEN 10001 AND 13000 THEN jsonb_build_object(
            'issueId', gen_random_uuid()::text,
            'commentId', gen_random_uuid()::text
          )
          ELSE '{}'::jsonb
        END,
        'processed',
        now() - ((15001 - g) || ' seconds')::interval,
        now() - ((15001 - g) || ' seconds')::interval
      FROM generate_series(1, 15000) AS g
      `,
      [companyId, endpointId, conversationId, principalId, issueId, agentId],
    );

    // Seed matching agent_wakeup_requests for inbound_wakeup rows so the planner
    // cannot shortcut the join on an empty table.
    await db.$client.unsafe(
      `
      INSERT INTO agent_wakeup_requests (id, company_id, agent_id, source, status, payload)
      SELECT id, company_id, $1::uuid, 'automation', 'completed', '{}'::jsonb
      FROM chat_actions
      WHERE kind = 'inbound_wakeup'
      `,
      [agentId],
    );

    await db.insert(chatActions).values({
      companyId,
      endpointId,
      conversationId,
      principalId,
      kind: "slack_board_message",
      providerActionId: `slack-board:${commentId}`,
      payload: {
        issueId,
        userId,
        agentId,
        commentId,
        principalId,
      },
      status: "processed",
    });

    await db.insert(chatActions).values({
      companyId,
      endpointId,
      kind: "slack_form_owner",
      providerActionId: `slack-form-owner:${"a".repeat(64)}`,
      payload: {},
      status: "processed",
      result: { phase: "enrolled" },
    });

    const retryActionId = randomUUID();
    await db.insert(chatActions).values({
      id: retryActionId,
      companyId,
      endpointId,
      conversationId,
      principalId,
      kind: "failed_run_retry",
      providerActionId: `retry:${retryActionId}`,
      payload: { issueId },
      status: "processed",
    });
    await db.insert(agentWakeupRequests).values({
      id: retryActionId,
      companyId,
      agentId,
      source: "automation",
      status: "deferred_issue_execution",
      payload: {},
    });

    await db.$client.unsafe("ANALYZE chat_actions");
    await db.$client.unsafe("ANALYZE agent_wakeup_requests");
    await db.$client.unsafe("ANALYZE chat_endpoints");
    await db.$client.unsafe("ANALYZE chat_external_principals");
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  it("slackBoardReplyBindings uses chat_actions_slack_board_comment_idx instead of Seq Scan", async () => {
    const query = `
      SELECT ca.company_id, ca.endpoint_id
      FROM chat_actions ca
      INNER JOIN issue_comments ic
        ON ic.company_id = $1::uuid
        AND ic.issue_id = $2::uuid
        AND ic.id::text = ca.payload->>'commentId'
      WHERE ca.company_id = $1::uuid
        AND ca.kind = 'slack_board_message'
        AND ca.payload->>'userId' = $3
        AND ca.payload->>'agentId' = $4
        AND ca.payload->>'commentId' = ANY($5::text[])
        AND ic.id = ANY($6::uuid[])
    `;
    const stats = await explainSql(db, query, [
      companyId,
      issueId,
      userId,
      agentId,
      [commentId],
      [commentId],
    ]);
    const bindings = await slackBoardReplyBindings(db, {
      companyId,
      issueId,
      agentId,
      commentIds: [commentId],
      userId,
    });
    expect(bindings).toHaveLength(1);
    expect(stats.scans.some((s) => s.includes("chat_actions_slack_board_comment_idx"))).toBe(true);
    expect(stats.scans.some((s) => s.startsWith("chat_actions:Seq Scan"))).toBe(false);
    expect(stats.sharedBuffers).toBeLessThan(25);
  });

  it("scoped inbound wake notice query uses chat_actions_company_issue_kind_idx", async () => {
    const query = `
      SELECT chat_actions.id
      FROM chat_actions
      INNER JOIN agent_wakeup_requests ON agent_wakeup_requests.id = chat_actions.id
      WHERE chat_actions.kind = 'inbound_wakeup'
        AND chat_actions.company_id = $1::uuid
        AND chat_actions.payload->>'issueId' = $2
        AND chat_actions.status IN ('processed', 'failed')
      ORDER BY chat_actions.created_at ASC, chat_actions.id ASC
      LIMIT 100
    `;
    const stats = await explainSql(db, query, [companyId, issueId]);
    expect(stats.scans.some((s) => s.includes("chat_actions_company_issue_kind_idx"))).toBe(true);
    expect(stats.scans.some((s) => s.startsWith("chat_actions:Seq Scan"))).toBe(false);
  });

  it("global inbound_wakeup notice sweep uses chat_actions_wake_notice_created_idx", async () => {
    const query = `
      SELECT chat_actions.id
      FROM chat_actions
      INNER JOIN agent_wakeup_requests
        ON agent_wakeup_requests.id = chat_actions.id
      WHERE chat_actions.kind = 'inbound_wakeup'
        AND chat_actions.status IN ('processed', 'failed')
      ORDER BY chat_actions.created_at ASC, chat_actions.id ASC
      LIMIT 50
    `;
    const stats = await explainSql(db, query);
    expect(stats.scans.some((s) => s.includes("chat_actions_wake_notice_created_idx"))).toBe(true);
    expect(stats.scans.some((s) => s.startsWith("chat_actions:Seq Scan"))).toBe(false);
  });

  it("slack idle incoming proof query uses chat_actions_slack_form_endpoint_id_idx", async () => {
    const query = `
      SELECT chat_actions.id
      FROM chat_actions
      INNER JOIN chat_endpoints
        ON chat_endpoints.id = chat_actions.endpoint_id
        AND chat_endpoints.company_id = chat_actions.company_id
      WHERE chat_endpoints.provider = 'slack'
        AND chat_actions.endpoint_id = ANY($1::uuid[])
        AND chat_actions.kind IN ('slack_form_owner', 'slack_form_grant', 'slack_form_session', 'question_form_open', 'question_form_submit')
      ORDER BY chat_actions.id ASC
      LIMIT 500
    `;
    const stats = await explainSql(db, query, [[endpointId]]);
    expect(stats.scans.some((s) => s.includes("chat_actions_slack_form_endpoint_id_idx"))).toBe(true);
    expect(stats.scans.some((s) => s.startsWith("chat_actions:Seq Scan"))).toBe(false);
    expect(stats.sharedBuffers).toBeLessThan(25);
  });

  it("ensurePrincipal skips redundant UPDATE when unchanged and still updates on metadata change or staleness", async () => {
    const [endpoint] = await db
      .select()
      .from(chatEndpoints)
      .where(eq(chatEndpoints.id, endpointId));
    const authority = createChatInboundAuthority(db, {
      voiceStore: { authorizePrincipal: async () => ({ allowed: false, linkedDenied: true, userId: null }) },
      runtimeCallbackEndpoint: async () => endpoint!,
    });

    const [before] = await db
      .select({ updatedAt: chatExternalPrincipals.updatedAt })
      .from(chatExternalPrincipals)
      .where(eq(chatExternalPrincipals.id, principalId));

    const unchanged = await authority.ensurePrincipal(
      endpoint!,
      {
        userId: "UPERF1",
        fullName: "Perf User",
        userName: "perfuser",
        isBot: false,
        isMe: false,
      } as never,
    );

    const [afterUnchanged] = await db
      .select({ updatedAt: chatExternalPrincipals.updatedAt })
      .from(chatExternalPrincipals)
      .where(eq(chatExternalPrincipals.id, principalId));

    expect(unchanged.principal.id).toBe(principalId);
    expect(unchanged.userId).toBe(userId);
    expect(unchanged.linkedDenied).toBe(false);
    expect(afterUnchanged!.updatedAt.getTime()).toBe(before!.updatedAt.getTime());

    // Metadata change must still persist immediately.
    const renamed = await authority.ensurePrincipal(
      endpoint!,
      {
        userId: "UPERF1",
        fullName: "Perf User Renamed",
        userName: "perfuser",
        isBot: false,
        isMe: false,
      } as never,
    );
    expect(renamed.principal.displayName).toBe("Perf User Renamed");

    // Stale lastSeenAt (>5m) must still refresh.
    const staleAt = new Date(Date.now() - 10 * 60_000);
    await db
      .update(chatExternalPrincipals)
      .set({ lastSeenAt: staleAt, updatedAt: staleAt })
      .where(eq(chatExternalPrincipals.id, principalId));

    const refreshed = await authority.ensurePrincipal(
      endpoint!,
      {
        userId: "UPERF1",
        fullName: "Perf User Renamed",
        userName: "perfuser",
        isBot: false,
        isMe: false,
      } as never,
    );
    expect(refreshed.principal.lastSeenAt!.getTime()).toBeGreaterThan(staleAt.getTime());
  });

  it("admitInboundMessage runs concurrently with FOR SHARE, still serializes behind FOR UPDATE, and updates lastEventAt on ignored events", async () => {
    const [endpoint] = await db
      .select()
      .from(chatEndpoints)
      .where(eq(chatEndpoints.id, endpointId));

    const admission = createInboundAdmission(db, {
      runtimeGeneration: () => 1,
      credentialFingerprint: () => "fp",
      leasedChatProvider: () => false,
      renewDiscordGatewayOwnershipForMessageAdmission: async () => ({
        kind: "lost",
        ownership: null,
      }),
      ensureResource: async () => {
        throw new Error("unexpected");
      },
      DISCORD_ROOT_THREAD_CONFIRMATION_DELAY_MS: 1000,
    });

    const makeInput = (overrides?: Partial<{ isDM: boolean; allowDirectMessages: boolean }>) => ({
      endpoint: endpoint!,
      thread: { isDM: overrides?.isDM ?? true, id: "slack:D1" } as never,
      message: {
        id: `msg-${randomUUID()}`,
        text: "hello",
        author: { userId: "UPERF1", fullName: "Perf User", userName: "perfuser", isBot: false, isMe: false },
      } as never,
      trigger: "direct_message" as const,
      admittedDeliveryId: null,
      deferDrainUntilFollowup: false,
      scheduledAt: null,
      envelope: {
        providerEventId: `evt-${randomUUID()}`,
        addressed: true,
        eventKind: "direct_message",
        normalized: { kind: "direct_message", trigger: "direct_message", message: { text: "hello" } },
        redactedDestinationNormalized: {},
        githubAutomatic: false,
        githubIssue: false,
      } as never,
    });

    // 1. Concurrent FOR SHARE must NOT block admitInboundMessage.
    let shareEntered!: () => void;
    const shareEnteredPromise = new Promise<void>((r) => { shareEntered = r; });
    let releaseShare!: () => void;
    const holdShare = new Promise<void>((r) => { releaseShare = r; });
    const shareHolder = db.transaction(async (tx) => {
      await tx.select({ id: chatEndpoints.id }).from(chatEndpoints).where(eq(chatEndpoints.id, endpointId)).for("share");
      shareEntered();
      await holdShare;
    });
    await shareEnteredPromise;
    try {
      const result = await Promise.race([
        admission.admitInboundMessage(makeInput(), {}),
        new Promise<"timed_out">((r) => setTimeout(() => r("timed_out"), 500)),
      ]);
      expect(result).not.toBe("timed_out");
      expect(result && result !== "timed_out" && result.kind === "admitted" && result.accepting).toBe(true);
    } finally {
      releaseShare();
      await shareHolder;
    }

    // 2. Concurrent FOR UPDATE (endpoint lifecycle mutation) MUST still serialize admitInboundMessage.
    let updateEntered!: () => void;
    const updateEnteredPromise = new Promise<void>((r) => { updateEntered = r; });
    let releaseUpdate!: () => void;
    const holdUpdate = new Promise<void>((r) => { releaseUpdate = r; });
    const updateHolder = db.transaction(async (tx) => {
      await tx.select({ id: chatEndpoints.id }).from(chatEndpoints).where(eq(chatEndpoints.id, endpointId)).for("update");
      updateEntered();
      await holdUpdate;
    });
    await updateEnteredPromise;
    let blockedAdmission: Promise<unknown> | null = null;
    try {
      blockedAdmission = admission.admitInboundMessage(makeInput(), {});
      const raceResult = await Promise.race([
        blockedAdmission.then(() => "completed"),
        new Promise<"blocked">((r) => setTimeout(() => r("blocked"), 150)),
      ]);
      expect(raceResult).toBe("blocked");
    } finally {
      releaseUpdate();
      await updateHolder;
      await blockedAdmission;
    }

    // 3. Ignored event (allowDirectMessages = false) still updates lastEventAt outside the FOR SHARE tx.
    await db.update(chatEndpoints).set({ allowDirectMessages: false, lastEventAt: null }).where(eq(chatEndpoints.id, endpointId));
    try {
      const ignored = await admission.admitInboundMessage(makeInput(), {});
      expect(ignored?.kind === "admitted" && ignored.accepting).toBe(false);
      const [after] = await db.select({ lastEventAt: chatEndpoints.lastEventAt }).from(chatEndpoints).where(eq(chatEndpoints.id, endpointId));
      expect(after?.lastEventAt).not.toBeNull();
    } finally {
      await db.update(chatEndpoints).set({ allowDirectMessages: true }).where(eq(chatEndpoints.id, endpointId));
    }
  });
});

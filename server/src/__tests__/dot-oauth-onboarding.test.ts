import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, activityLog, authUsers, channels, companies, companyMemberships, agents, agentAccessMembers, dotAgentBindings, dotMailboxItems, heartbeatRuns, instanceSettings, issues, mcpEventSubscriptions, mcpOauthClientMirrorState, mcpOauthDeviceRequests, mcpOauthGrants, mcpOauthRequests, mcpOauthTokens, plugins, teamMembers, teams } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { createPublicMcpOAuth, publicMcpConfig, hashMcpSecret, DEVICE_GRANT } from "../services/public-mcp/oauth.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { invalidateInstanceSettingsCache } from "../services/instance-settings-cache.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import {
  applyCloudRuntimeIdentityAssertion, CLOUD_CONTROL_AUDIENCE, CLOUD_CONTROL_HEADER, CLOUD_CONTROL_JWS_TYPE,
  CLOUD_RUNTIME_IDENTITY_AUDIENCE, CLOUD_RUNTIME_IDENTITY_ISSUER, CLOUD_RUNTIME_IDENTITY_JWS_TYPE,
  initializeCloudRuntimeIdentity, resetCloudControlReplayFenceForTests, resetCloudRuntimeIdentityForTests,
} from "../services/cloud-runtime-identity.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "../services/managed-config.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { registerDbPluginWorkerManager, unregisterDbPluginWorkerManager } from "../services/plugin-worker-registry.js";
import { mcpClientMirrorGeneration } from "../services/public-mcp/client-mirror-contract.js";
import { createDotRunnerMcpTools, dotRunnerBroker } from "../services/dot-runner-broker.js";
import { publicMcpManagementRoutes, publicMcpIngressRoutes } from "../routes/public-mcp.js";
import { createPublicMcpEvents } from "../services/public-mcp/events.js";
import { createPublicMcpExecutor, type ApiDispatch } from "../services/public-mcp/capabilities.js";
import { accessService } from "../services/access.js";
import { grokRoutineService } from "../services/grok-bot/routine.js";
import { uncollectedDuetRunSql } from "../modules/external-agents/index.js";
import { pickUpDuetRun } from "../modules/external-agents/duet-pickup.js";
import { observeDuetReceipt } from "../modules/external-agents/duet-receipt-access.js";
import { availableDuetBindings } from "../services/external-bot-authority.js";
import { agentHarnessVerificationService } from "../services/agent-harness-verification.js";
import { createQueuedRunRedriveSchedule, listUndispatchedQueuedRuns, QUEUED_RUN_NOT_DISPATCHED } from "../services/queued-run-dispatch-liveness.js";
import { createOwnershipReportState, runOwnershipReconciliationPass } from "../services/recovery/ownership-invariant-report.js";

const config = { origin: "https://paperclip.example", resource: "https://paperclip.example/mcp/runner" };
const callback = "https://chatgpt.com/connector_platform_oauth_redirect";
const duetCallback = "https://claude.ai/api/mcp/auth_callback";
describe("Dot onboarding with an operator-issued pairing capability", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-dot-onboarding-");
    db = createDb(temp.connectionString);
  }, 120000);
  beforeEach(async () => { await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableOpenAiDot: true, enableGrokBot: false, enableClaudeDuet: false, enableNativeRunner: false }); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temp?.cleanup(); });
  async function fixture(authorizationOrigin?: string, lifecycleState: NonNullable<typeof agents.$inferInsert["lifecycleState"]> = "ready",
    provider: "openai_dot" | "grok_bot" | "claude_duet" = "openai_dot",
    redirectUri = provider === "claude_duet" ? duetCallback : callback) {
    if (provider === "grok_bot") await instanceSettingsService(db).updateExperimental({ enableGrokBot: true, enableNativeRunner: true });
    if (provider === "claude_duet") await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: true, enableOpenAiDot: false, enableNativeRunner: true });
    const userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: userId + "@example.test", createdAt: new Date(), updatedAt: new Date() });
    const [company] = await db.insert(companies).values({ name: "Dot onboarding", issuePrefix: "DO" + randomBytes(3).toString("hex") }).returning();
    await db.insert(companyMemberships).values({ companyId: company!.id, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
    if (provider !== "openai_dot") await accessService(db).setPrincipalPermission(company!.id, "user", userId, "agents:create", true, userId);
    if (provider === "claude_duet") await accessService(db).setPrincipalPermission(company!.id, "user", userId, "agents:configure", true, userId);
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: provider === "grok_bot" ? "Grok Bot" : provider === "claude_duet" ? "My Duet" : "Dot",
      adapterType: "paperclip_runner", adapterConfig: { provider, ...(provider !== "openai_dot" ? { allowUnmeteredProvider: true } : {}) },
      lifecycleState, status: lifecycleState === "ready" ? "active" : "paused" }).returning();
    const oauth = createPublicMcpOAuth(db, { ...config, ...(authorizationOrigin ? { authorizationOrigin } : {}) });
    const source = randomUUID();
    const client = await oauth.register({ client_name: "Dot", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token", DEVICE_GRANT] }, source);
    const verifier = randomBytes(32).toString("base64url");
    const input = { client_id: client.client_id, redirect_uri: redirectUri, response_type: "code", resource: config.resource,
      scope: "paperclip:agent offline_access", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
    const begin = async (extra = {}) => (await oauth.authorize({ ...input, ...extra }, source)).split("/").at(-1)!;
    const pairing = await dotRunnerBroker(db).createPairing({ companyId: company!.id, agentId: agent!.id, operatorId: userId, provider });
    const id = await begin();
    return { userId, company: company!, agent: agent!, oauth, client, verifier, input, pairing, id, begin };
  }
  function exchange(f: Awaited<ReturnType<typeof fixture>>, consent: { redirectUrl: string }) {
    return f.oauth.token({ grant_type: "authorization_code", client_id: f.client.client_id,
      redirect_uri: f.input.redirect_uri, resource: config.resource, code: new URL(consent.redirectUrl).searchParams.get("code"), code_verifier: f.verifier });
  }
  async function connect(f: Awaited<ReturnType<typeof fixture>>) {
    return exchange(f, await f.oauth.consentDotPairing(f.id, f.pairing.pairingCode));
  }

  it.each(["private", "lost configuration access"])("rechecks Duet operator access at consent after a valid preview (%s)", async change => {
    const f = await fixture(undefined, "ready", "claude_duet");
    const preview = () => f.oauth.describeDotPairing(f.id, f.pairing.pairingCode);
    expect((await preview()).agent.id).toBe(f.agent.id);
    if (change === "private") {
      const other = randomUUID();
      await db.insert(authUsers).values({ id: other, name: "New owner", email: other + "@example.test", createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId: f.company.id, principalType: "user", principalId: other, membershipRole: "owner", status: "active" });
      await db.update(agents).set({ visibility: "private", privacyOwnerUserId: other }).where(eq(agents.id, f.agent.id));
    } else {
      await accessService(db).setPrincipalPermission(f.company.id, "user", f.userId, "agents:configure", false, f.userId);
    }
    await expect(preview()).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(f.oauth.consentDotPairing(f.id, f.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_grant" });
    const [binding] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, f.pairing.bindingId));
    expect(binding).toMatchObject({ status: "pairing", grantId: null });
  });

  it("pairs Duet only through renewable Claude browser consent and keeps wake unverified", async () => {
    const f = await fixture(undefined, "ready", "claude_duet");
    const short = await f.begin({ scope: "paperclip:agent" });
    await expect(f.oauth.describeDotPairing(short, f.pairing.pairingCode)).resolves.toMatchObject({
      providerKind: "claude_duet", accessDuration: expect.stringContaining("offline_access"),
    });
    await expect(f.oauth.consentDotPairing(short, f.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_scope" });
    await expect(f.oauth.consent(f.id, { type: "board", source: "session", userId: f.userId },
      { decision: "approve", companyId: f.company.id, allowWrites: false })).rejects.toMatchObject({ code: "access_denied" });
    const preview = await f.oauth.describeDotPairing(f.id, f.pairing.pairingCode);
    expect(preview).toMatchObject({ providerKind: "claude_duet", agent: { id: f.agent.id, name: "My Duet" },
      company: { id: f.company.id }, authorizingPerson: "Operator" });
    const tokens = await connect(f);
    expect(Boolean(tokens.refresh_token)).toBe(true);
    const principal = await f.oauth.authenticate(tokens.access_token);
    expect(principal.actor).toMatchObject({ type: "agent", companyId: f.company.id, agentId: f.agent.id });
    expect(principal.grant).toMatchObject({ purpose: "agent", userId: f.userId, scopes: ["paperclip:agent", "offline_access"] });
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    expect(agent?.adapterConfig).toMatchObject({ provider: "claude_duet", externalBindingId: f.pairing.bindingId });
    const broker = dotRunnerBroker(db);
    expect(await broker.bindingForAgent(f.company.id, f.agent.id)).toMatchObject({
      providerKind: "claude_duet", connected: true, status: "connected", wakeVerified: false, subscriptionVerified: false,
    });
    await expect(broker.authorizeBinding(principal, f.company.id, f.pairing.bindingId)).rejects.toMatchObject({ code: "access_denied" });
    await expect(f.oauth.consentDotPairing(await f.begin(), f.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_grant" });
    // A different enabled provider keeps the issuer alive. It cannot keep a
    // disabled Duet grant alive, including during refresh or discovery.
    await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: false, enableOpenAiDot: true });
    await expect(f.oauth.authenticate(tokens.access_token)).rejects.toMatchObject({ code: "invalid_token" });
    const refresh = () => f.oauth.token({ client_id: f.client.client_id, grant_type: "refresh_token",
      refresh_token: tokens.refresh_token, resource: config.resource });
    await expect(refresh()).rejects.toMatchObject({ code: "invalid_grant" });
    await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: true });
    await accessService(db).setPrincipalPermission(f.company.id, "user", f.userId, "agents:create", false, f.userId);
    expect(await broker.bindingForAgent(f.company.id, f.agent.id)).toMatchObject({ connected: false, wakeVerified: false });
    await expect(f.oauth.authenticate(tokens.access_token)).rejects.toMatchObject({ code: "invalid_token" });
    await expect(refresh()).rejects.toMatchObject({ code: "invalid_grant" });
    await accessService(db).setPrincipalPermission(f.company.id, "user", f.userId, "agents:create", true, f.userId);
    await expect(f.oauth.authenticate(tokens.access_token)).resolves.toMatchObject({ actor: { agentId: f.agent.id } });
    await broker.revoke(f.company.id, f.agent.id, f.userId, undefined, f.pairing.bindingId);
    await expect(f.oauth.authenticate(tokens.access_token)).rejects.toMatchObject({ code: "invalid_token" });
  });

  it("rechecks a paired Duet operator's private agent access on every use", async () => {
    const f = await fixture(undefined, "ready", "claude_duet");
    const companyId = f.company.id, agentId = f.agent.id, bindingId = f.pairing.bindingId;
    const tokens = await connect(f);
    const broker = dotRunnerBroker(db);
    const harness = agentHarnessVerificationService(db, {} as PluginWorkerManager);
    const available = () => availableDuetBindings(db, companyId, [agentId]);
    const snapshot = () => broker.snapshot(companyId, agentId, bindingId, "claude_duet");
    const principal = await f.oauth.authenticate(tokens.access_token);
    await createDotRunnerMcpTools(db).callTool(principal, "paperclip_duet_connect", { companyId, agentId });
    const other = randomUUID();
    await db.insert(authUsers).values({ id: other, name: "New owner", email: other + "@example.test", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: other, membershipRole: "owner", status: "active" });

    await db.update(agents).set({ visibility: "private", privacyOwnerUserId: f.userId }).where(eq(agents.id, agentId));
    const refresh = (refresh_token: string) => f.oauth.token({ grant_type: "refresh_token", client_id: f.client.client_id,
      resource: config.resource, refresh_token });
    const renewed = await refresh(tokens.refresh_token!);
    const current = await f.oauth.authenticate(renewed.access_token);
    expect(await broker.tasks(current)).toEqual([]);
    expect((await available()).get(agentId)).toBe(bindingId);
    expect(await snapshot()).toMatchObject({ bindingId });
    expect(await harness.verify(f.agent)).toBe("complete");

    // Keep company membership and all configure permissions intact. Only private access changes.
    await db.update(agents).set({ privacyOwnerUserId: other }).where(eq(agents.id, agentId));
    await expect(broker.tasks(current)).rejects.toMatchObject({ code: "access_denied" });
    expect((await available()).has(agentId)).toBe(false);
    expect(await broker.bindingForAgent(companyId, agentId)).toMatchObject({ connected: false });
    await expect(snapshot()).rejects.toMatchObject({ code: "access_denied" });
    expect(await harness.verify(f.agent)).toBe("waiting");
    await expect(f.oauth.authenticate(renewed.access_token)).rejects.toMatchObject({ code: "invalid_token" });
    await expect(refresh(renewed.refresh_token!)).rejects.toMatchObject({ code: "invalid_grant" });

    // Private agents also support active team access and explicit user access.
    const teamId = randomUUID();
    await db.insert(teams).values({ companyId, id: teamId, slug: "review", name: "Review" });
    await db.insert(teamMembers).values({ companyId, teamId, subjectType: "user", subjectId: f.userId });
    await db.update(agents).set({ ownerTeamId: teamId }).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    await expect(broker.tasks(current)).resolves.toEqual([]);
    await db.update(agents).set({ ownerTeamId: null }).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    await db.insert(agentAccessMembers).values({ companyId, agentId, subjectType: "team", subjectId: teamId });
    expect((await available()).get(agentId)).toBe(bindingId);
    await db.update(teams).set({ archivedAt: new Date() }).where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)));
    await expect(broker.tasks(current)).rejects.toMatchObject({ code: "access_denied" });
    await db.insert(agentAccessMembers).values({ companyId, agentId, subjectType: "user", subjectId: f.userId });
    await expect(broker.tasks(current)).resolves.toEqual([]);
  });

  it("parks unfinished Duet verification until a connector check signals the lifecycle worker", async () => {
    const f = await fixture(undefined, "verifying", "claude_duet");
    const companyId = f.company.id, agentId = f.agent.id;
    const principal = await f.oauth.authenticate((await connect(f)).access_token);
    const harness = agentHarnessVerificationService(db, {} as PluginWorkerManager);
    const tools = createDotRunnerMcpTools(db);
    for (const initial of ["waiting", "complete"]) {
      const [parked] = await db.update(agents).set({ lifecycleState: "verifying", status: "paused",
        lifecycleOperation: { id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 1, waitingForSignal: true },
      }).where(eq(agents.id, agentId)).returning();
      expect(await harness.verify(parked!)).toBe(initial);
      await tools.callTool(principal, "paperclip_duet_connect", { companyId, agentId });
      const [signaled] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(signaled?.lifecycleOperation?.waitingForSignal).toBeUndefined();
      expect(signaled?.lifecycleOperation?.retryAt).toBeUndefined();
      expect(signaled?.status).toBe("paused");
      expect(await harness.verify(signaled!)).toBe("complete");
    }
  });

  it("lists a Duet task after 50 policy-denied assignments without disclosing their titles", async () => {
    const f = await fixture(undefined, "ready", "claude_duet");
    const companyId = f.company.id, agentId = f.agent.id;
    const principal = await f.oauth.authenticate((await connect(f)).access_token);
    await createDotRunnerMcpTools(db).callTool(principal, "paperclip_duet_connect", { companyId, agentId });
    const ids = Array.from({ length: 51 }, () => randomUUID()).sort();
    // All pass the privacy filter. Low-trust tasks with no boundary fail the policy decision.
    await db.insert(issues).values(ids.map((id, index) => ({
      id, companyId, assigneeAgentId: agentId, status: "todo", visibility: "open",
      title: index < 50 ? `Restricted assignment ${index}` : "Visible assignment",
      executionPolicy: index < 50 ? { trustPreset: "low_trust_review" } : null,
    })));
    const broker = dotRunnerBroker(db);
    const visible = [{ id: ids[50], identifier: null, title: "Visible assignment", status: "todo" }];
    expect(await broker.tasks(principal)).toEqual(visible);
    expect(await broker.tasks(principal, ids[49]!)).toEqual(visible);
    expect(await broker.tasks(principal, ids[50]!)).toEqual([]);
  });

  it("offers the next readable Duet run past a full page of collected runs still queued for dispatch", async () => {
    const f = await fixture(undefined, "ready", "claude_duet");
    const companyId = f.company.id, agentId = f.agent.id, bindingId = f.pairing.bindingId;
    const principal = await f.oauth.authenticate((await connect(f)).access_token);
    const [binding] = await db.update(dotAgentBindings).set({ status: "ready", readyAt: new Date() })
      .where(and(eq(dotAgentBindings.id, bindingId), eq(dotAgentBindings.grantId, principal.grant.id),
        eq(dotAgentBindings.operatorId, f.userId))).returning();
    const other = randomUUID();
    await db.insert(authUsers).values({ id: other, name: "Private owner", email: other + "@example.test", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: other, membershipRole: "owner", status: "active" });
    // The connector operator retains agents:create but cannot read the other owner's private task.
    await db.update(companyMemberships).set({ membershipRole: "member" })
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, f.userId)));
    const queued = () => ({ id: randomUUID(), issueId: randomUUID() });
    const collected = Array.from({ length: 51 }, queued);
    const privateRun = queued(), next = queued();
    const runs = [...collected, privateRun, next];
    const now = Date.now();
    await db.insert(issues).values(runs.map((run, i) => ({
      id: run.issueId, companyId, title: `Synthetic task ${i}`, status: "todo", assigneeAgentId: agentId,
      ...(run === privateRun ? { visibility: "private", privacyRootIssueId: run.issueId, createdByUserId: other, responsibleUserId: other } : {}),
    })));
    await db.insert(heartbeatRuns).values(runs.map((run, i) => ({
      ...run, companyId, agentId, scopeKind: "issue" as const, status: "queued", createdAt: new Date(now - runs.length + i),
      responsibleUserId: run === privateRun || i % 2 ? other : f.userId,
    })));
    const receipt = (runId: string, bindingGeneration = binding!.generation) => ({
      companyId, bindingId, bindingGeneration, kind: "pickup" as const, sourceEventId: `duet-pickup:${runId}`, references: { runId },
    });
    const reader = createDb(temp.connectionString);
    const meter = meterDatabaseStatements(reader, temp.connectionString);
    try {
      const inbox = () => dotRunnerBroker(reader).mailbox(principal);
      await inbox(); // Warm the client before measuring a full page and a single candidate.
      const before = meter.read();
      expect(await inbox()).toMatchObject({ pendingPickup: { runId: collected[0]!.id } });
      const fullPage = meter.read().statements - before.statements;
      await db.insert(dotMailboxItems).values([
        ...collected.map(run => receipt(run.id)), receipt(next.id, binding!.generation - 1),
      ]);
      const after = meter.read();
      expect(await inbox()).toMatchObject({ pendingPickup: { runId: next.id } });
      const single = meter.read().statements - after.statements;
      expect(single).toBeGreaterThan(0);
      expect(fullPage).toBeLessThanOrEqual(single + 2);
      await db.insert(dotMailboxItems).values(receipt(next.id));
      expect(await inbox()).toMatchObject({ pendingPickup: null });
      await db.update(issues).set({ visibility: "open", privacyRootIssueId: null }).where(eq(issues.id, privateRun.issueId));
      expect(await inbox()).toMatchObject({ pendingPickup: { runId: privateRun.id } });
    } finally {
      meter.uninstall();
      await reader.$client.end({ timeout: 1 });
    }
  });

  it("offers Duet the first visible run after 50 denied by their responsible person's membership", async () => {
    const f = await fixture(undefined, "ready", "claude_duet");
    const companyId = f.company.id, agentId = f.agent.id;
    const principal = await f.oauth.authenticate((await connect(f)).access_token);
    await db.update(dotAgentBindings).set({ status: "ready", readyAt: new Date() })
      .where(eq(dotAgentBindings.id, f.pairing.bindingId));
    const formerMember = randomUUID();
    await db.insert(authUsers).values({ id: formerMember, name: "Former member", email: formerMember + "@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    // All tasks are visible to the operator. Only the last run acts for a current member.
    const ids = Array.from({ length: 51 }, () => randomUUID()).sort();
    const runs = ids.map(id => ({ id, issueId: randomUUID() }));
    await db.insert(issues).values(runs.map(({ issueId }) => ({
      id: issueId, companyId, title: "Synthetic pickup", status: "todo", assigneeAgentId: agentId,
    })));
    await db.insert(heartbeatRuns).values(runs.map(run => ({
      ...run, companyId, agentId, scopeKind: "issue" as const, status: "queued",
      responsibleUserId: run.id === ids[50] ? f.userId : formerMember,
      // A tied, sub-millisecond timestamp requires the complete database cursor.
      createdAt: sql`'2026-10-30T12:00:00.123456Z'::timestamptz`,
    })));
    expect(await dotRunnerBroker(db).mailbox(principal)).toMatchObject({ pendingPickup: { runId: ids[50] } });
  });

  it("preserves Duet recovery errors and rechecks saved channels and membership after access changes", async () => {
    const f = await fixture(undefined, "ready", "claude_duet");
    const companyId = f.company.id, agentId = f.agent.id;
    const binding = { companyId, agentId, operatorId: f.userId };
    const channelId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const path = "delivery";
    await db.insert(channels).values({ companyId, id: channelId, path });
    await db.insert(issues).values({ companyId, id: issueId, title: "Delivery", assigneeAgentId: agentId, channelId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue",
      responsibleUserId: f.userId, status: "running" });
    const observe = (name: string, result: unknown) => observeDuetReceipt(db, binding, runId,
      { action: "tool", input: { name } }, { status: "completed", isError: false, result });
    const recovered = { status: "completed", isError: true, result: { success: false,
      contentItems: [{ type: "inputText", text: "paperclip_runner_agent_not_found: No accessible agent has this id." }] } };
    const missingAgent = { action: "tool", input: { name: "get_agent" } };
    await expect(observeDuetReceipt(db, binding, runId, missingAgent, recovered)).resolves.toEqual(recovered);
    await expect(observeDuetReceipt(db, binding, runId, missingAgent, {
      ...recovered, result: { ...recovered.result, actor: { id: randomUUID() } },
    })).rejects.toMatchObject({ code: "access_denied" });
    const search = () => observe("search_tasks", { tasks: [{ id: issueId, channelId, channelPath: path }] });
    await expect(search()).resolves.toMatchObject({ status: "completed" });
    await db.update(issues).set({ channelId: null }).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
    await db.update(channels).set({ visibility: "private" }).where(and(eq(channels.companyId, companyId), eq(channels.id, channelId)));
    await expect(search()).rejects.toMatchObject({ code: "access_denied" });
    await expect(observe("search_tasks", { tasks: [{ id: issueId }] })).resolves.toMatchObject({ status: "completed" });

    const person = "member-" + randomUUID();
    await db.insert(authUsers).values({ id: person, name: "Former member", email: person + "@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: person, membershipRole: "member", status: "active" });
    const people = () => observe("list_people", [{ id: person, name: "Former member" }]);
    await expect(people()).resolves.toMatchObject({ status: "completed" });
    await db.delete(companyMemberships).where(and(eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, person)));
    await expect(people()).rejects.toMatchObject({ code: "access_denied" });
  });

  it("collects one Duet run when pickup retries change UUID casing", async () => {
    const f = await fixture(undefined, "ready", "claude_duet");
    const companyId = f.company.id, agentId = f.agent.id, bindingId = f.pairing.bindingId;
    const principal = await f.oauth.authenticate((await connect(f)).access_token);
    const issueId = randomUUID(), runId = "ab" + randomUUID().slice(2);
    const upper = runId.toUpperCase();
    const pickupDb = createDb(temp.connectionString);
    const resume = vi.fn(async (_companyId: string, _agentId: string) => []);
    const broker = dotRunnerBroker(pickupDb, { heartbeat: { wakeup: vi.fn(), cancelRun: vi.fn(), resumeQueuedRunsForAgent: resume } });
    const tools = createDotRunnerMcpTools(pickupDb);
    const pickup = (id: string) => tools.callTool(principal, "paperclip_duet_pick_up", { runId: id });
    const updates: unknown[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(companyId, event => {
      if (event.type === "heartbeat.run.progress" && event.payload.executionProjectionChanged) updates.push(event.payload);
    });
    try {
      await tools.callTool(principal, "paperclip_duet_connect", { companyId, agentId });
      await db.insert(issues).values({ id: issueId, companyId, title: "Manual pickup", assigneeAgentId: agentId });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, status: "queued" });
      await expect(db.transaction(async tx => {
        await pickUpDuetRun(tx as unknown as typeof db, principal, upper);
        throw new Error("roll back pickup");
      })).rejects.toThrow("roll back pickup");
      expect(updates).toEqual([]);
      expect((await broker.mailbox(principal)).pendingPickup).toEqual({ runId });
      const first = await pickup(upper);
      expect(first.result).toMatchObject({ runId, status: "queued", assignment: null });
      expect((await broker.mailbox(principal)).pendingPickup).toBeNull();
      const eligible = await listUndispatchedQueuedRuns(db, { companyId, pageSize: 2 });
      expect(eligible.map(row => row.runId)).toEqual([runId]);
      expect(await pickup(runId)).toEqual(first);
      const other = await fixture(undefined, "ready", "claude_duet");
      const foreign = await other.oauth.authenticate((await connect(other)).access_token);
      await tools.callTool(foreign, "paperclip_duet_connect", { companyId: other.company.id, agentId: other.agent.id });
      await expect(tools.callTool(foreign, "paperclip_duet_pick_up", { runId: upper })).rejects.toMatchObject({ code: "access_denied" });
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
      expect((await pickup("Ab" + runId.slice(2))).result).toMatchObject({ runId, status: "succeeded", assignment: null });
      await broker.revoke(companyId, agentId, f.userId, undefined, bindingId, "claude_duet");
      await expect(pickup(upper)).rejects.toMatchObject({ code: "access_denied" });
      expect(resume).toHaveBeenCalledExactlyOnceWith(companyId, agentId);
      expect(updates).toEqual([{ issueId, agentId, runId, executionProjectionChanged: true }]);
      expect(await db.select().from(dotMailboxItems).where(and(eq(dotMailboxItems.companyId, companyId),
        eq(dotMailboxItems.bindingId, bindingId), eq(dotMailboxItems.kind, "pickup"))))
        .toMatchObject([{ sourceEventId: `duet-pickup:${runId}`, references: { runId } }]);
      expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId),
        eq(activityLog.action, "duet.work_collected")))).toMatchObject([{ actorId: agentId, details: { bindingId, runId } }]);
    } finally {
      unsubscribe();
      await pickupDb.$client.end({ timeout: 1 });
    }
  });

  it("parks uncollected Duet runs across restart and starts dispatch and I7 deadlines on pickup", async () => {
    const f = await fixture(undefined, "ready", "claude_duet");
    await connect(f);
    const companyId = f.company.id, agentId = f.agent.id, bindingId = f.pairing.bindingId;
    const [binding] = await db.update(dotAgentBindings).set({ status: "ready", readyAt: new Date() })
      .where(eq(dotAgentBindings.id, bindingId)).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Synthetic pickup", assigneeAgentId: agentId }).returning();
    let now = Date.now();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: issue!.id, status: "queued",
      createdAt: new Date(now - 10 * 60_000) }).returning();
    const receipt = { companyId, bindingId, kind: "pickup" as const, sourceEventId: `duet-pickup:${run!.id}`, references: { runId: run!.id } };
    await db.insert(dotMailboxItems).values({ ...receipt, bindingGeneration: binding!.generation - 1 });
    const pending = async () => {
      const available = await availableDuetBindings(db, companyId, [agentId]);
      return db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), uncollectedDuetRunSql([...available.values()])));
    };
    const [snapshot] = await db.select().from(agents).where(eq(agents.id, agentId));
    const harness = agentHarnessVerificationService(db, {} as PluginWorkerManager);
    const read = () => listUndispatchedQueuedRuns(db, { companyId, pageSize: 1 });
    const redrive = createQueuedRunRedriveSchedule(() => now);
    const overdue = async () => (await runOwnershipReconciliationPass(db, {
      state: createOwnershipReportState(), kinds: [], now: new Date(now), record: false,
    })).violations.filter(v => v.reason === QUEUED_RUN_NOT_DISPATCHED && v.recordId === run!.id);
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    try {
      expect(redrive.refresh("all", await read())).toEqual({ companyIds: [], nextAt: null });
      expect(await pending()).toEqual([{ id: run!.id }]);
      expect(await overdue()).toEqual([]);
      expect(await harness.verify(snapshot!)).toBe("complete");
      await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: false });
      expect(await harness.verify(snapshot!)).toBe("waiting");
      expect(await read()).toMatchObject([{ runId: run!.id }]);
      expect(await overdue()).toHaveLength(1);
      await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: true });
      await accessService(db).setPrincipalPermission(companyId, "user", f.userId, "agents:create", false, f.userId);
      expect(await harness.verify(snapshot!)).toBe("waiting");
      expect(await read()).toMatchObject([{ runId: run!.id }]);
      expect(await overdue()).toHaveLength(1);
      await accessService(db).setPrincipalPermission(companyId, "user", f.userId, "agents:create", true, f.userId);
      expect(await read()).toEqual([]);
      expect(await harness.verify(snapshot!)).toBe("complete");
      await db.insert(dotMailboxItems).values({ ...receipt, bindingGeneration: binding!.generation, createdAt: new Date(now) });
      expect(await pending()).toEqual([]);
      expect(redrive.refresh("all", await read())).toEqual({ companyIds: [], nextAt: now + 60_000 });
      expect(await overdue()).toEqual([]);
      now += 5 * 60_000 + 1;
      expect(createQueuedRunRedriveSchedule(() => now).refresh("all", await read()).companyIds).toEqual([companyId]);
      expect(await overdue()).toHaveLength(1);
      const [waiting] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: issue!.id, status: "queued" }).returning();
      expect(await pending()).toEqual([{ id: waiting!.id }]);
      await db.update(dotAgentBindings).set({ revokedAt: new Date(), status: "revoked" }).where(eq(dotAgentBindings.id, bindingId));
      expect(await pending()).toEqual([]);
      expect(await read()).toMatchObject([{ runId: run!.id }, { runId: waiting!.id }]);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([callback, duetCallback + "?extra=1", "https://claude.ai.example/api/mcp/auth_callback"])(
    "refuses a Duet code on an unrelated redirect %s, including compatibility pairing", async redirect => {
      const f = await fixture(undefined, "ready", "claude_duet", redirect);
      await expect(f.oauth.describeDotPairing(f.id, f.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_grant" });
      await expect(f.oauth.consentDotPairing(f.id, f.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_grant" });
      const consent = f.oauth.consent(f.id, { type: "board", source: "session", userId: f.userId },
        { decision: "approve", companyId: f.company.id, allowWrites: false });
      if (new URL(redirect).origin === "https://claude.ai") {
        await expect(consent).rejects.toMatchObject({ code: "access_denied" });
      } else {
        const tokens = await exchange(f, await consent);
        const principal = await f.oauth.authenticate(tokens.access_token);
        await expect(dotRunnerBroker(db).pair(principal, f.pairing.pairingCode)).rejects.toMatchObject({ code: "access_denied" });
      }
      expect(await dotRunnerBroker(db).bindingForAgent(f.company.id, f.agent.id)).toMatchObject({ connected: false, status: "pairing" });
    },
  );

  it("rejects a different metadata origin and a different provider on the Claude callback", async () => {
    const f = await fixture(undefined, "ready", "claude_duet");
    const oneShot = await f.oauth.register({ client_name: "Claude", redirect_uris: [duetCallback],
      grant_types: ["authorization_code"] }, randomUUID());
    await expect(f.begin({ client_id: oneShot.client_id })).rejects.toMatchObject({ code: "invalid_request" });
    const oauth = createPublicMcpOAuth(db, config, { metadataFetch: async url => Response.json({
      client_id: url.href, client_name: "Claude", redirect_uris: [duetCallback], grant_types: ["authorization_code", "refresh_token"],
    }) });
    const foreign = await oauth.authorize({ ...f.input, client_id: "https://assistant.example/metadata.json" }, randomUUID());
    await expect(oauth.consentDotPairing(foreign.split("/").at(-1)!, f.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_grant" });
    await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: true });
    const dot = await fixture(undefined, "ready", "openai_dot", duetCallback);
    await expect(dot.oauth.consentDotPairing(dot.id, dot.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it.each(["claude_duet", "openai_dot"] as const)("advertises only the event catalog available to %s", async provider => {
    const f = await fixture(undefined, "ready", provider);
    const tokens = await connect(f);
    const dispatch: ApiDispatch = async () => { throw new Error("Discovery cannot dispatch task tools"); };
    const events = createPublicMcpEvents(db, f.oauth, dispatch, { enableDotRunner: true });
    const app = express();
    app.use(express.json());
    app.use(publicMcpIngressRoutes(f.oauth, createPublicMcpExecutor(db, f.oauth, dispatch), events));
    const version = "2026-07-28";
    const rpc = (method: string) => request(app).post("/mcp/runner")
      .set({ Authorization: `Bearer ${tokens.access_token}`, "MCP-Protocol-Version": version, "Mcp-Method": method })
      .send({ jsonrpc: "2.0", id: 1, method, params: { _meta: {
        "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {},
      } } });
    const discovery = await rpc("server/discover").expect(200);
    if (provider === "claude_duet") {
      expect(discovery.body.result.capabilities).toEqual({ tools: {} });
      for (const method of ["events/list", "events/subscribe", "events/unsubscribe"]) {
        expect((await rpc(method).expect(404)).body.error.code).toBe(-32601);
      }
    } else {
      expect(discovery.body.result.capabilities).toHaveProperty("events");
      expect((await rpc("events/list").expect(200)).body.result.events).toMatchObject([{ name: "paperclip.dot.mailbox_updated" }]);
    }
  });

  it("requires renewable access for a new Grok pairing through browser consent and the compatibility tool", async () => {
    const f = await fixture(undefined, "ready", "grok_bot");
    const id = await f.begin({ scope: "paperclip:agent" });
    expect(await f.oauth.describeDotPairing(id, f.pairing.pairingCode)).toMatchObject({
      providerKind: "grok_bot", accessDuration: expect.stringContaining("15 minutes"),
    });
    const consentError = await f.oauth.consentDotPairing(id, f.pairing.pairingCode)
      .then(() => null, error => error.code);
    expect(consentError).toBe("invalid_scope");

    const consent = await f.oauth.consent(id, { type: "board", source: "session", userId: f.userId },
      { decision: "approve", companyId: f.company.id, allowWrites: false });
    const short = await exchange(f, consent);
    expect(Boolean(short.refresh_token)).toBe(false);
    const principal = await f.oauth.authenticate(short.access_token);
    await expect(dotRunnerBroker(db).pair(principal, f.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_scope" });
    expect(await dotRunnerBroker(db).bindingForAgent(f.company.id, f.agent.id)).toMatchObject({ connected: false, status: "pairing" });

    const defaultScope = await f.begin({ scope: undefined });
    const renewable = await connect({ ...f, id: defaultScope });
    expect(Boolean(renewable.refresh_token)).toBe(true);
    expect((await f.oauth.authenticate(renewable.access_token)).actor).toMatchObject({
      type: "agent", companyId: f.company.id, agentId: f.agent.id,
    });
  });

  it("attributes a Grok pairing through the consent page to Grok", async () => {
    const f = await fixture(undefined, "ready", "grok_bot");
    await connect(f);
    expect(await db.select({ action: activityLog.action, details: activityLog.details }).from(activityLog).where(and(
      eq(activityLog.companyId, f.company.id), eq(activityLog.entityId, f.agent.id),
      sql`${activityLog.details}->>'via' = 'oauth_pairing_code'`,
    ))).toMatchObject([{ action: "grok.paired", details: { provider: "grok_bot", bindingId: f.pairing.bindingId } }]);
  });

  it.each(["openai_dot", "grok_bot"] as const)("blocks %s grants independently while the other Runner provider stays enabled", async provider => {
    const disabled = await fixture(undefined, "ready", provider);
    const active = await fixture(undefined, "ready", provider === "openai_dot" ? "grok_bot" : "openai_dot");
    const tokens = await connect(disabled);
    const live = await connect(active);
    const { grant } = await disabled.oauth.authenticate(tokens.access_token);
    const pending = await fixture(undefined, "ready", provider);
    const consent = await pending.oauth.consentDotPairing(pending.id, pending.pairing.pairingCode);
    const refresh = (f: typeof active, refresh_token: string) => f.oauth.token({
      grant_type: "refresh_token", client_id: f.client.client_id, resource: config.resource, refresh_token,
    });

    await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: provider !== "openai_dot", enableGrokBot: provider !== "grok_bot" });
    await expect(disabled.oauth.authenticate(tokens.access_token)).rejects.toMatchObject({ code: "invalid_token", status: 401 });
    await expect(disabled.oauth.authorizeGrant(grant.id)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(exchange(pending, consent)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(refresh(disabled, tokens.refresh_token!)).rejects.toMatchObject({ code: "invalid_grant" });
    await disabled.oauth.revokeToken(tokens.refresh_token!, disabled.client.client_id);
    const actor = { type: "agent", agentId: active.agent.id, companyId: active.company.id };
    expect((await active.oauth.authenticate(live.access_token)).actor).toMatchObject(actor);
    const renewed = await refresh(active, live.refresh_token!);
    expect((await active.oauth.authenticate(renewed.access_token)).actor).toMatchObject(actor);

    await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: true, enableGrokBot: true });
    await expect(disabled.oauth.authenticate(tokens.access_token)).rejects.toMatchObject({ code: "invalid_token" });
    await expect(refresh(disabled, tokens.refresh_token!)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it.each(["openai_dot", "grok_bot"] as const)("keeps an unpaired Runner grant unprivileged when %s is off", async provider => {
    const f = await fixture(undefined, "ready", provider);
    await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: provider !== "openai_dot", enableGrokBot: provider !== "grok_bot" });
    await expect(f.oauth.consentDotPairing(f.id, f.pairing.pairingCode)).rejects.toMatchObject({ code: "invalid_grant" });
    const consent = await f.oauth.consent(f.id, { type: "board", source: "session", userId: f.userId },
      { decision: "approve", companyId: f.company.id, allowWrites: false });
    const unpaired = await f.oauth.authenticate((await exchange(f, consent)).access_token);
    expect(unpaired.actor).toMatchObject({ type: "none" });
    const broker = dotRunnerBroker(db);
    await expect(broker.mailbox(unpaired)).rejects.toMatchObject({ code: "access_denied" });
    await expect(broker.pair(unpaired, f.pairing.pairingCode)).rejects.toMatchObject({ code: "access_denied" });
  });

  it("checks the paired provider before cache invalidation arrives from another server", async () => {
    const f = await fixture(undefined, "ready", "grok_bot");
    const tokens = await connect(f);
    const other = createDb(temp.connectionString);
    try {
      await f.oauth.authenticate(tokens.access_token);
      await other.update(instanceSettings).set({
        experimental: sql`${instanceSettings.experimental} || '{"enableGrokBot":false}'::jsonb`,
      }).where(eq(instanceSettings.singletonKey, "default"));
      await expect(f.oauth.authenticate(tokens.access_token)).rejects.toMatchObject({ code: "invalid_token" });
      await expect(f.oauth.token({ grant_type: "refresh_token", client_id: f.client.client_id,
        resource: config.resource, refresh_token: tokens.refresh_token })).rejects.toMatchObject({ code: "invalid_grant" });
    } finally {
      invalidateInstanceSettingsCache();
      await other.$client.end({ timeout: 1 });
    }
  });

  it("does not turn a failed binding lookup into a request to reconnect", async () => {
    const f = await fixture(undefined, "ready", "grok_bot");
    const { access_token } = await connect(f);
    const fault = new Error("binding lookup unavailable");
    const select = db.select.bind(db);
    const read = vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      if (args[0]?.bindingProvider === dotAgentBindings.providerKind) throw fault;
      return select(...args);
    }) as typeof db.select);
    try {
      await expect(f.oauth.authenticate(access_token)).rejects.toBe(fault);
    } finally {
      read.mockRestore();
    }
    await expect(f.oauth.authenticate(access_token)).resolves.toMatchObject({ actor: { agentId: f.agent.id } });
  });

  it.each([
    ["openai_dot", "cold"], ["openai_dot", "warm"],
    ["grok_bot", "cold"], ["grok_bot", "warm"],
  ] as const)("authenticates %s with a %s settings cache within three database statements", async (provider, cache) => {
    const f = await fixture(undefined, "ready", provider);
    const tokens = await connect(f);
    if (cache === "warm") await f.oauth.authenticate(tokens.access_token);
    else invalidateInstanceSettingsCache();
    const meter = meterDatabaseStatements(db, temp.connectionString);
    try {
      const before = meter.read();
      meter.startLog();
      await expect(f.oauth.authenticate(tokens.access_token)).resolves.toMatchObject({
        actor: { type: "agent", source: "mcp_oauth", companyId: f.company.id, agentId: f.agent.id },
      });
      const statements = meter.stopLog();
      const after = meter.read();
      expect(after.statements - before.statements).toBeLessThanOrEqual(3);
      expect(after.waits - before.waits).toBeLessThanOrEqual(3);
      expect(statements.filter(statement => !statement.sql.includes('"instance_settings"'))).toHaveLength(2);
    } finally {
      meter.uninstall();
    }
  });

  it("rechecks the bound company and agent on each request", async () => {
    const f = await fixture();
    const tokens = await connect(f);
    const auth = () => f.oauth.authenticate(tokens.access_token);
    const { grant } = await auth();
    const [otherCompany] = await db.insert(companies).values({ name: "Other company", issuePrefix: "DOT-AUTH-OTHER" }).returning();
    await db.insert(companyMemberships).values({
      companyId: otherCompany.id, principalType: "user", principalId: f.userId, membershipRole: "owner", status: "active",
    });
    const [otherAgent] = await db.insert(agents).values({
      companyId: otherCompany.id, name: "Other company Dot", adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" },
    }).returning();
    const membership = and(eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, f.userId));
    const denied = { code: "invalid_token", status: 401 };

    await db.update(agents).set({ adapterConfig: f.agent.adapterConfig }).where(eq(agents.id, f.agent.id));
    await expect(auth()).resolves.toMatchObject({ actor: { type: "agent", agentId: f.agent.id } });
    await db.update(agents).set({ adapterConfig: { provider: "grok_bot" } }).where(eq(agents.id, f.agent.id));
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(agents).set({ adapterConfig: f.agent.adapterConfig }).where(eq(agents.id, f.agent.id));
    await db.update(dotAgentBindings).set({ revokedAt: new Date() }).where(eq(dotAgentBindings.id, f.pairing.bindingId));
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(dotAgentBindings).set({ revokedAt: null }).where(eq(dotAgentBindings.id, f.pairing.bindingId));

    await db.update(companyMemberships).set({ status: "inactive" }).where(membership);
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(companyMemberships).set({ status: "active", membershipRole: "viewer" }).where(membership);
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(companyMemberships).set({ membershipRole: null }).where(membership);
    await expect(auth()).resolves.toMatchObject({ actor: { type: "agent", agentId: f.agent.id } });

    await db.update(mcpOauthGrants).set({ agentId: otherAgent.id }).where(eq(mcpOauthGrants.id, grant.id));
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(mcpOauthGrants).set({ agentId: f.agent.id }).where(eq(mcpOauthGrants.id, grant.id));

    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
    await expect(auth()).resolves.toMatchObject({ actor: { type: "agent", agentId: f.agent.id } });
    for (const status of ["pending_approval", "terminated"]) {
      await db.update(agents).set({ status }).where(eq(agents.id, f.agent.id));
      await expect(auth()).rejects.toMatchObject(denied);
    }
    await db.update(agents).set({ status: "active" }).where(eq(agents.id, f.agent.id));

    await db.update(companies).set({ status: "archived" }).where(eq(companies.id, f.company.id));
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(companies).set({ status: "active" }).where(eq(companies.id, f.company.id));
    await expect(auth()).resolves.toMatchObject({ actor: { type: "agent", agentId: f.agent.id } });

    await db.update(mcpOauthGrants).set({ agentId: null }).where(eq(mcpOauthGrants.id, grant.id));
    await expect(auth()).resolves.toMatchObject({ actor: { type: "none", source: "mcp_oauth", companyId: f.company.id } });
    await db.update(mcpOauthGrants).set({ scopes: ["offline_access"] }).where(eq(mcpOauthGrants.id, grant.id));
    await expect(auth()).rejects.toMatchObject(denied);
    await db.update(mcpOauthGrants).set({ scopes: grant.scopes, revokedAt: new Date() }).where(eq(mcpOauthGrants.id, grant.id));
    await expect(auth()).rejects.toMatchObject(denied);
  });

  it("reports the remaining lifetime of the last active Dot subscription", async () => {
    const f = await fixture();
    const principal = await f.oauth.authenticate((await connect(f)).access_token);
    const broker = dotRunnerBroker(db);
    const now = Date.now();
    const bindingId = f.pairing.bindingId;
    await db.update(dotAgentBindings).set({ status: "ready", readyAt: new Date(now) }).where(eq(dotAgentBindings.id, bindingId));
    const subscription = { companyId: f.company.id, grantId: principal.grant.id, name: "paperclip.dot.mailbox_updated",
      bindingId, arguments: {}, deliveryMaterial: {}, verifiedAt: new Date(now) };
    await db.insert(mcpEventSubscriptions).values([
      { ...subscription, id: randomUUID(), expiresAt: new Date(now + 30_000) },
      { ...subscription, id: randomUUID(), expiresAt: new Date(now + 60_000) },
      { ...subscription, id: randomUUID(), expiresAt: new Date(now + 90_000), stoppedAt: new Date(now) },
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now);
      expect(await broker.bindingForAgent(f.company.id, f.agent.id)).toMatchObject({
        subscriptionVerified: true, subscriptionExpiresInMs: 60_000, subscriptionExpired: false, wakeVerified: true,
      });
      vi.setSystemTime(now + 60_000);
      expect(await broker.bindingForAgent(f.company.id, f.agent.id)).toMatchObject({
        subscriptionVerified: false, subscriptionExpiresInMs: null, subscriptionExpired: true, wakeVerified: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("continues to issue explicitly time-limited credentials for Dot", async () => {
    const f = await fixture();
    const id = await f.begin({ scope: "paperclip:agent" });
    const short = await connect({ ...f, id });
    expect(short.expires_in).toBe(900);
    expect(Boolean(short.refresh_token)).toBe(false);
    expect((await f.oauth.authenticate(short.access_token)).actor).toMatchObject({ type: "agent", agentId: f.agent.id });
  });

  it("honors a legacy Grok access token until expiry and ignores another grant's live token", async () => {
    const previousKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = randomBytes(32).toString("base64");
    try {
      const f = await fixture(undefined, "ready", "grok_bot");
      const tokens = await connect(f);
      const principal = await f.oauth.authenticate(tokens.access_token);
      // Model the durable grant and token rows issued before renewable access was required.
      await db.update(mcpOauthGrants).set({ scopes: ["paperclip:agent"] }).where(eq(mcpOauthGrants.id, principal.grant.id));
      await db.delete(mcpOauthTokens).where(and(eq(mcpOauthTokens.grantId, principal.grant.id), eq(mcpOauthTokens.kind, "refresh")));
      const legacy = await f.oauth.authenticate(tokens.access_token);
      const scope = { companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId };
      const deliver = vi.fn(async () => ({ delivery: "accepted" as const, httpStatus: 200 }));
      const routines = grokRoutineService(db, deliver);
      await routines.configure({ ...scope, operatorId: f.userId, expectedRevision: 0, botName: "Synthetic Grok",
        webhookUrl: "https://bot.example.test/routine", webhookKey: "synthetic-key" });
      const verification = await routines.reserve({ ...scope, sourceEventId: randomUUID(), kind: "verify" });
      await routines.send(scope.companyId, scope.agentId, verification.id);
      await routines.acknowledge(legacy, { correlationId: verification.id, bindingId: verification.bindingId,
        bindingGeneration: verification.bindingGeneration, challenge: String(verification.payload.challenge) });
      const broker = dotRunnerBroker(db);
      const ready = () => broker.canStartNewWork(scope.companyId, scope.agentId, scope.bindingId);
      expect(await ready()).toBe(true);

      const unrelated = await exchange(f, await f.oauth.consent(await f.begin({ scope: "paperclip:agent" }),
        { type: "board", source: "session", userId: f.userId },
        { decision: "approve", companyId: scope.companyId, allowWrites: false }));
      await db.update(mcpOauthTokens).set({ expiresAt: new Date(0) }).where(eq(mcpOauthTokens.grantId, principal.grant.id));
      await expect(f.oauth.authenticate(unrelated.access_token)).resolves.toMatchObject({ actor: { type: "none" } });
      await expect(f.oauth.authenticate(tokens.access_token)).rejects.toMatchObject({ code: "invalid_token" });
      expect(await broker.bindingForAgent(scope.companyId, scope.agentId)).toMatchObject({
        connected: false, wakeVerified: false, routine: { verified: false },
      });
      expect(await ready()).toBe(false);
      await expect(routines.reserve({ ...scope, sourceEventId: randomUUID(), kind: "verify" }))
        .rejects.toMatchObject({ code: "access_denied" });
      expect(deliver).toHaveBeenCalledTimes(1);
    } finally {
      if (previousKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;
      else process.env.PAPERCLIP_SECRETS_MASTER_KEY = previousKey;
    }
  });

  it("directs Dot to the inbox after OAuth consumes the one-use pairing code", async () => {
    const f = await fixture();
    const principal = await f.oauth.authenticate((await connect(f)).access_token);
    const broker = dotRunnerBroker(db);
    const { bindingId, pairingCode, instructions } = f.pairing;
    await expect(broker.mailbox(principal, 0)).resolves.toMatchObject({ bindingId });
    await expect(broker.pair(principal, pairingCode)).rejects.toThrow("Pairing code expired or was consumed");
    expect(instructions).not.toContain(pairingCode);
    expect(instructions).toContain("Approval completes pairing");
    expect(instructions).toMatch(/paperclip_dot_pair only with an unpaired dedicated agent grant and an unused code/);
    expect(instructions).toMatch(/paperclip_dot_inbox.*paperclip\.dot\.mailbox_updated.*companyId.*bindingId.*paperclip_dot_confirm_event/);
  });

  it("invalidates setup when a broker pairing is applied or revoked", async () => {
    const f = await fixture(undefined, "verifying");
    const consent = await f.oauth.consent(f.id, { type: "board", source: "session", userId: f.userId },
      { decision: "approve", companyId: f.company.id, allowWrites: false });
    const tokens = await f.oauth.token({ grant_type: "authorization_code", client_id: f.client.client_id,
      redirect_uri: callback, resource: config.resource, code: new URL(consent.redirectUrl).searchParams.get("code"), code_verifier: f.verifier });
    const principal = await f.oauth.authenticate(tokens.access_token);
    const broker = dotRunnerBroker(db);
    expect(principal.grant.agentId).toBeNull();
    await expect(broker.pair(principal, f.pairing.pairingCode)).resolves.toMatchObject({ bindingId: f.pairing.bindingId });
    const connected = await f.oauth.authenticate(tokens.access_token);
    await expect(broker.mailbox(connected, 0)).resolves.toMatchObject({ bindingId: f.pairing.bindingId });
    const [paired] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    expect(paired.adapterConfig.dotBindingId).toBe(f.pairing.bindingId);
    expect(paired.lifecycleVersion).toBe(f.agent.lifecycleVersion + 1);
    await expect(broker.pair(principal, f.pairing.pairingCode)).rejects.toThrow("Pairing code expired or was consumed");

    await broker.revoke(f.company.id, f.agent.id, f.userId);
    const [revoked] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    expect(revoked.adapterConfig).not.toHaveProperty("dotBindingId");
    expect(revoked.lifecycleVersion).toBe(paired.lifecycleVersion + 1);
    await expect(f.oauth.authenticate(tokens.access_token)).rejects.toThrow();
  });
  it.each(["preparing", "verifying"] as const)("allows Dot setup during %s without allowing task access", async (state) => {
    const f = await fixture(undefined, state);
    const tokens = await connect(f);
    const principal = await f.oauth.authenticate(tokens.access_token);
    const broker = dotRunnerBroker(db);
    await db.insert(mcpEventSubscriptions).values({ id: randomUUID(), companyId: f.company.id,
      grantId: principal.grant.id, name: "paperclip.dot.mailbox_updated", bindingId: f.pairing.bindingId,
      arguments: {}, deliveryMaterial: {}, verifiedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) });
    await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.pairing.bindingId,
      bindingGeneration: 1, kind: "assignment", sourceEventId: randomUUID(), references: { task: "hidden" } });
    await broker.challenge(f.company.id, f.agent.id);
    const inbox = await broker.mailbox(principal);
    expect(inbox.items.map(item => item.kind)).toEqual(["readiness_challenge"]);
    expect(inbox.nextCursor).toBe(0);
    const nonce = String(inbox.items[0]!.references.challenge);
    const retryAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const lifecycle = { id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 1, retryAt };
    const readAgent = async () => (await db.select().from(agents).where(eq(agents.id, f.agent.id)))[0];
    await db.update(agents).set({ lifecycleOperation: lifecycle }).where(eq(agents.id, f.agent.id));
    await expect(broker.confirmChallenge(principal, "invalid-test-challenge")).rejects.toThrow("does not match");
    expect((await readAgent())?.lifecycleOperation).toMatchObject({ retryAt });
    let committed = false;
    const publicationCommitStates: boolean[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(f.company.id, event => {
      if (event.type === "activity.logged" && event.payload.action === "dot.event_test_completed") {
        publicationCommitStates.push(committed);
      }
    });
    const transaction = db.transaction.bind(db);
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementationOnce(async (work, config) => {
      const result = await transaction(work, config);
      committed = true;
      return result;
    });
    try {
      await expect(broker.confirmChallenge(principal, nonce)).resolves.toEqual({
        status: "ready",
        avatarSetupInstructions: expect.stringContaining("paperclip_dot_set_avatar"),
      });
      expect(publicationCommitStates).toEqual([true]);
    } finally {
      transactionSpy.mockRestore();
      unsubscribe();
    }
    expect(await readAgent()).toMatchObject({ lifecycleState: state, status: "paused" });
    expect((await readAgent())?.lifecycleOperation?.retryAt).toBeUndefined();
    await db.update(agents).set({ lifecycleOperation: lifecycle }).where(eq(agents.id, f.agent.id));
    await expect(broker.confirmChallenge(principal, nonce)).rejects.toThrow("does not match");
    expect((await readAgent())?.lifecycleOperation).toMatchObject({ retryAt });
    await broker.challenge(f.company.id, f.agent.id);
    const repeat = (await broker.mailbox(principal)).items.findLast(item => item.kind === "readiness_challenge");
    expect(repeat).toBeDefined();
    await expect(broker.confirmChallenge(principal, String(repeat!.references.challenge))).resolves.toEqual({ status: "ready" });
    expect((await readAgent())?.lifecycleOperation).toMatchObject({ retryAt });
    expect(await broker.capabilities(principal)).toMatchObject({
      ready: false,
      toolUsageInstructions: expect.stringMatching(/follow_up.*get_task_history/),
    });
    await expect(broker.tasks(principal)).rejects.toThrow("authority");
    await expect(broker.snapshot(f.company.id, f.agent.id, f.pairing.bindingId)).rejects.toThrow("authority");
    await db.update(agents).set({ lifecycleState: "paused" }).where(eq(agents.id, f.agent.id));
    expect((await broker.mailbox(principal)).items).toEqual([]);
    await expect(broker.confirmChallenge(principal, "already-used")).rejects.toThrow("authority");
  });
  it("refreshes a Dot connection after years of inactivity, still rotates and revokes on replay", async () => {
    const f = await fixture();
    const tokens = await connect(f);
    const [stored] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(tokens.refresh_token!)));
    expect(stored!.expiresAt).toBeNull();
    const refresh = { grant_type: "refresh_token", client_id: f.client.client_id, resource: config.resource, refresh_token: tokens.refresh_token };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(Date.now() + 2 * 365 * 24 * 60 * 60_000));
      await expect(f.oauth.authenticate(tokens.access_token)).rejects.toThrow();
      const next = await f.oauth.token(refresh);
      expect(next.refresh_token).not.toBe(tokens.refresh_token);
      expect(next.expires_in).toBe(900);
      expect((await f.oauth.authenticate(next.access_token)).actor).toMatchObject({ type: "agent", agentId: f.agent.id });
      const [rotated] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(next.refresh_token!)));
      expect(rotated!.expiresAt).toBeNull();
      await expect(f.oauth.token(refresh)).rejects.toThrow();
      await expect(f.oauth.authenticate(next.access_token)).rejects.toThrow();
      expect(await dotRunnerBroker(db).bindingForAgent(f.company.id, f.agent.id)).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it("upgrades valid Dot refresh tokens without reviving expired, used or revoked credentials", async () => {
    const f = await fixture();
    const tokens = await connect(f);
    const grant = (await f.oauth.authenticate(tokens.access_token)).grant;
    const validExpiry = new Date(Date.now() + 30 * 24 * 60 * 60_000);
    await db.update(mcpOauthTokens).set({ expiresAt: validExpiry }).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(tokens.refresh_token!)));
    const stale = await fixture();
    const staleTokens = await connect(stale);
    const expired = new Date(0);
    await db.update(mcpOauthTokens).set({ expiresAt: expired }).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(staleTokens.refresh_token!)));
    const personalId = randomUUID();
    const revokedId = randomUUID();
    const usedHash = randomUUID();
    await db.insert(mcpOauthGrants).values([
      { ...grant, id: personalId, purpose: "personal", agentId: null, resource: config.origin + "/mcp/paperclip" },
      { ...grant, id: revokedId, revokedAt: new Date() },
    ]);
    await db.insert(mcpOauthTokens).values([
      { grantId: personalId, tokenHash: randomUUID(), kind: "refresh", expiresAt: validExpiry },
      { grantId: revokedId, tokenHash: randomUUID(), kind: "refresh", expiresAt: validExpiry },
      { grantId: grant.id, tokenHash: usedHash, kind: "refresh", expiresAt: validExpiry, usedAt: new Date() },
    ]);
    const migration = await readFile(new URL("../../../packages/db/src/migrations/0319_heavy_captain_midlands.sql", import.meta.url), "utf8");
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const statement of migration.split("--> statement-breakpoint")) await db.execute(sql.raw(statement));
    }
    const [personal] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId, personalId));
    const [revoked] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId, revokedId));
    const [used] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash, usedHash));
    const [staleToken] = await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash, hashMcpSecret(staleTokens.refresh_token!)));
    expect(personal!.expiresAt).toEqual(validExpiry);
    expect(revoked!.expiresAt).toEqual(validExpiry);
    expect(used!.expiresAt).toEqual(validExpiry);
    expect(staleToken!.expiresAt).toEqual(expired);
    await expect(stale.oauth.token({ grant_type: "refresh_token", client_id: stale.client.client_id, resource: config.resource, refresh_token: staleTokens.refresh_token })).rejects.toThrow();
    const next = await f.oauth.token({ grant_type: "refresh_token", client_id: f.client.client_id, resource: config.resource, refresh_token: tokens.refresh_token });
    expect((await f.oauth.authenticate(next.access_token)).actor).toMatchObject({ type: "agent", agentId: f.agent.id });
    await f.oauth.revokeToken(next.access_token, f.client.client_id);
    await expect(f.oauth.token({ grant_type: "refresh_token", client_id: f.client.client_id, resource: config.resource, refresh_token: next.refresh_token })).rejects.toThrow();
  });
  it("mints a Dot device through the signed Cloud route only with the current acknowledgment", async () => {
    const f = await fixture();
    const stackId = "dot-mint-stack", instanceId = "dot-mint-instance", kid = "dot-mint-test";
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "EdDSA" }] });
    const env = { PAPERCLIP_PUBLIC_URL: config.origin, PAPERCLIP_CLOUD_STACK_ID: stackId, PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS: jwks };
    const signed = (typ: string, aud: string, claims: Record<string, unknown>, iat: number, exp: number) => {
      const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ, kid })).toString("base64url");
      const payload = Buffer.from(JSON.stringify({ v: 1, iss: CLOUD_RUNTIME_IDENTITY_ISSUER, aud, sub: stackId, iat, exp, ...claims })).toString("base64url");
      const bytes = `${header}.${payload}`;
      return `${bytes}.${sign(null, Buffer.from(bytes, "ascii"), privateKey).toString("base64url")}`;
    };
    const now = Math.floor(Date.now() / 1_000);
    const receipt = {
      version: 1 as const, instanceId, origin: config.origin, revision: 50, enabled: true,
      frontDoor: "tenant-personal-v1" as const, dotProfile: "hosted-dot-v1" as const,
      deviceStatus: { keyId: "a".repeat(64), generation: "b".repeat(64), count: 0 }, generation: "",
    };
    receipt.generation = mcpClientMirrorGeneration(receipt);
    const mirror = {
      enabled: true, remoteResponsibility: true, revision: receipt.revision, receipt,
      dotDeviceCutover: { version: 1 as const, profile: "hosted-dot-v1" as const, stackId, instanceId, origin: config.origin },
    };
    const app = express();
    app.use(publicMcpIngressRoutes(f.oauth, vi.fn()));
    const form = { client_id: f.client.client_id, resource: config.resource, scope: "paperclip:agent offline_access",
      company_id: f.company.id, expected_instance_id: instanceId };
    const mint = (body: typeof form, signedBody = body, expiresAt = now + 60) => {
      const digest = createHash("sha256").update(JSON.stringify(["mcp-dot-device-mint-v1", signedBody.expected_instance_id,
        signedBody.resource, signedBody.client_id, signedBody.scope, signedBody.company_id])).digest("hex");
      const assertion = signed(CLOUD_CONTROL_JWS_TYPE, CLOUD_CONTROL_AUDIENCE,
        { action: "mcp-device:mint", requestId: `${randomUUID()}.${digest}` }, expiresAt - 60, expiresAt);
      return request(app).post("/mcp/runner/oauth/device_authorization").type("form").set(CLOUD_CONTROL_HEADER, assertion).send(body);
    };
    const devices = () => db.select({ clientId: mcpOauthDeviceRequests.clientId, ingressOwner: mcpOauthDeviceRequests.ingressOwner,
      requestedCompanyId: mcpOauthDeviceRequests.requestedCompanyId, scopes: mcpOauthDeviceRequests.scopes }).from(mcpOauthDeviceRequests)
      .where(eq(mcpOauthDeviceRequests.clientId, f.client.client_id));
    const catalogRoot = await mkdtemp(path.join(tmpdir(), "dot-mint-broker-"));
    const catalogKey = "cloud-mcp-broker";
    const pluginKey = "paperclip.cloud-mcp-broker";
    const pluginId = randomUUID();
    const processToken = Symbol("dot-mint-broker-worker");
    const pluginDir = path.join(catalogRoot, "distribution", catalogKey);
    await mkdir(path.join(pluginDir, "dist"), { recursive: true });
    await writeFile(
      path.join(pluginDir, "package.json"),
      JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
    );
    await writeFile(path.join(pluginDir, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(pluginDir, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(catalogRoot, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [{ key: catalogKey, pluginKey, version: "1.0.0", directory: catalogKey, digest: distributionBundleDigest(pluginDir) }],
      }),
    );
    const workerManager = {
      isRunning: (id: string) => id === pluginId,
      getWorker: (id: string) =>
        id === pluginId
          ? {
              pluginId,
              processToken,
              supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror"],
              manifest: { id: pluginKey, capabilities: ["mcp.broker.provide"] },
            }
          : undefined,
      listRunningWorkers: () => [
        {
          pluginId,
          processToken,
          supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror"],
          manifest: { id: pluginKey, capabilities: ["mcp.broker.provide"] },
        },
      ],
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "getMcpBrokerIdentity") {
          return { configured: true, instanceId, environment: "test" };
        }
        return null;
      }),
    } as unknown as PluginWorkerManager;
    try {
      await db.insert(plugins).values({
        id: pluginId,
        pluginKey,
        packageName: "@paperclipai/test-cloud-mcp-broker",
        version: "1.0.0",
        apiVersion: 1,
        categories: ["connector"],
        manifestJson: {
          id: pluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: "Test Cloud MCP Broker",
          description: "Test MCP broker",
          author: "Tests",
          categories: ["connector"],
          capabilities: ["mcp.broker.provide"],
          entrypoints: { worker: "./dist/worker.js" },
        },
        status: "ready",
      });
      registerDbPluginWorkerManager(db, workerManager);
      await initializeCloudRuntimeIdentity(db, env);
      await applyCloudRuntimeIdentityAssertion({ db, env, compactJws: signed(CLOUD_RUNTIME_IDENTITY_JWS_TYPE,
        CLOUD_RUNTIME_IDENTITY_AUDIENCE, { claimId: randomUUID(), previousOrigin: config.origin, canonicalOrigin: config.origin,
          stackSlug: "paperclip" }, now, now + 60) });
      vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", stackId);
      vi.stubEnv("PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS", jwks);
      vi.stubEnv(BUNDLED_CATALOG_ROOT_ENV_VAR, catalogRoot);
      vi.stubEnv(
        MANAGED_CONFIG_ENV_KEY,
        JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "1",
          features: {},
          plugins: { autoInstall: [catalogKey] },
        }),
      );
      await db.insert(mcpOauthClientMirrorState).values({ id: "public", ...mirror })
        .onConflictDoUpdate({ target: mcpOauthClientMirrorState.id, set: mirror });

      const denied = { error: "access_denied", error_description: "Cloud device authorization failed." };
      await mint({ ...form, scope: "paperclip:agent" }, form).expect(401, denied);
      await mint({ ...form, expected_instance_id: "wrong-instance" }).expect(401, denied);
      await mint(form, form, now - 1).expect(401, denied);
      expect(await devices()).toEqual([]);

      const granted = await mint(form).expect(200);
      expect(granted.body).toMatchObject({ device_code: expect.any(String), user_code: expect.any(String), expires_in: 600 });
      const durable = await devices();
      expect(durable).toEqual([{ clientId: form.client_id, ingressOwner: "cloud", requestedCompanyId: form.company_id,
        scopes: ["paperclip:agent", "offline_access"] }]);

      const stale = await mint(form).expect(503);
      expect(stale.body.error).toBe("temporarily_unavailable");
      expect(await devices()).toEqual(durable);
    } finally {
      unregisterDbPluginWorkerManager(db);
      await db.delete(plugins).where(eq(plugins.id, pluginId));
      await db.delete(instanceSettings).where(eq(instanceSettings.singletonKey, "cloud-runtime-identity/v1"));
      await db.update(mcpOauthClientMirrorState).set({ dotDeviceCutover: null, receipt: null })
        .where(eq(mcpOauthClientMirrorState.id, "public"));
      vi.unstubAllEnvs();
      resetCloudControlReplayFenceForTests();
      resetCloudRuntimeIdentityForTests();
      await rm(catalogRoot, { recursive: true, force: true });
    }
  });

  it("pins browser ingress without changing the issuer, resource or token endpoint", async () => {
    const browserOrigin = "https://paperclip-browser.example:10000";
    const f = await fixture(browserOrigin);
    const personal = createPublicMcpOAuth(db, { ...config, authorizationOrigin: browserOrigin, resource: config.origin + "/mcp/paperclip" });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "none" }; next(); });
    app.use(publicMcpIngressRoutes(f.oauth, vi.fn()));
    app.use("/api", publicMcpManagementRoutes(personal, f.oauth));
    const metadata = await request(app).get("/.well-known/oauth-authorization-server/mcp/runner/oauth");
    expect(metadata.body).toMatchObject({ issuer: config.origin + "/mcp/runner/oauth",
      authorization_endpoint: browserOrigin + "/mcp/runner/oauth/authorize", token_endpoint: config.origin + "/mcp/runner/oauth/token" });
    const authorization = await request(app).get("/mcp/runner/oauth/authorize").query(f.input);
    expect(authorization.status).toBe(303);
    expect(new URL(authorization.headers.location).origin).toBe(browserOrigin);
    expect(new URL(authorization.headers.location).pathname).toMatch(/^\/dot-connect\/pcmcp_request_[A-Za-z0-9_-]{43}$/);
    const path = `/api/mcp/requests/${f.id}/dot-pairing`;
    expect((await request(app).post(path).set("Origin", "https://other.example").send({ pairingCode: f.pairing.pairingCode })).status).toBe(403);
    const approval = await request(app).post(path).set("Origin", browserOrigin).send({ pairingCode: f.pairing.pairingCode });
    expect(approval.status).toBe(200);
    expect(new URL(approval.body.redirectUrl).searchParams.get("iss")).toBe(config.origin + "/mcp/runner/oauth");
    const device = await f.oauth.deviceAuthorize({ client_id: f.client.client_id, resource: config.resource, scope: "paperclip:agent" }, randomUUID());
    expect(device.verification_uri).toBe(browserOrigin + "/mcp-device");
    const defaultDevice = await f.oauth.deviceAuthorize({ client_id: f.client.client_id, resource: config.resource }, randomUUID());
    expect((await f.oauth.describeDevice(defaultDevice.user_code, { type: "none" })).offlineAccess).toBe(true);
  });
  it("validates a separately configured browser origin", () => {
    expect(publicMcpConfig({ PAPERCLIP_PUBLIC_URL: config.origin, PAPERCLIP_MCP_AUTHORIZATION_ORIGIN: "https://browser.example:10000" }))
      .toMatchObject({ origin: config.origin, resource: config.origin + "/mcp/paperclip", authorizationOrigin: "https://browser.example:10000" });
    for (const invalid of ["http://browser.example", "https://secret@browser.example", "https://browser.example/path", "https://browser.example?next=evil", "https://browser.example#fragment"])
      expect(() => publicMcpConfig({ PAPERCLIP_PUBLIC_URL: config.origin, PAPERCLIP_MCP_AUTHORIZATION_ORIGIN: invalid })).toThrow();
  });
  it.each(["mcp", "dot-mcp"])("connects via %s without a board session, binds the exact agent, and consumes the capability once", async prefix => {
    const f = await fixture();
    const personal = createPublicMcpOAuth(db, { ...config, resource: config.origin + "/mcp/paperclip" });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "none" }; next(); });
    app.use("/api", publicMcpManagementRoutes(personal, f.oauth));
    const path = `/api/${prefix}/requests/${f.id}/dot-pairing`;
    expect((await request(app).get(`/api/${prefix}/requests/${f.id}`)).body.agentConnection).toBe(true);
    expect((await request(app).post(path).send({ pairingCode: f.pairing.pairingCode })).status).toBe(403);
    const preview = await request(app).post(path + "/preview").set("Origin", config.origin).send({ pairingCode: f.pairing.pairingCode });
    expect(preview.status).toBe(200);
    expect(preview.body.accessDuration).toBe("Ongoing until revoked. This connection does not expire from inactivity.");
    // An explicit agent-only request gets no refresh token, so the preview must not promise ongoing access.
    const shortLived = await f.begin({ scope: "paperclip:agent" });
    const shortPreview = await request(app).post(`/api/${prefix}/requests/${shortLived}/dot-pairing/preview`).set("Origin", config.origin).send({ pairingCode: f.pairing.pairingCode });
    expect(shortPreview.status).toBe(200);
    expect(shortPreview.body.accessDuration).toBe("15 minutes. This client did not ask for ongoing access, so Paperclip cannot renew it. Reconnect it from the Dot setup prompt.");
    expect(preview.body).toMatchObject({ company: { id: f.company.id, name: f.company.name }, agent: { id: f.agent.id, name: f.agent.name } });
    expect(JSON.stringify(preview.body)).not.toContain(f.pairing.pairingCode);
    expect(await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.userId, f.userId))).toHaveLength(0);
    const approval = await request(app).post(path).set("Origin", config.origin).send({ pairingCode: f.pairing.pairingCode });
    expect(approval.status).toBe(200);
    const redirect = new URL(approval.body.redirectUrl);
    expect(redirect.origin + redirect.pathname).toBe(callback);
    const exchange = { grant_type: "authorization_code", client_id: f.client.client_id, redirect_uri: callback, resource: config.resource,
      code: redirect.searchParams.get("code"), code_verifier: f.verifier };
    await expect(f.oauth.token({ ...exchange, code_verifier: "x".repeat(43) })).rejects.toThrow();
    const tokens = await f.oauth.token(exchange);
    const principal = await f.oauth.authenticate(tokens.access_token);
    expect(principal.actor).toMatchObject({ type: "agent", agentId: f.agent.id, companyId: f.company.id });
    expect(principal.grant.scopes).toEqual(["paperclip:agent", "offline_access"]);
    await expect(personal.authenticate(tokens.access_token)).rejects.toThrow();
    expect(await dotRunnerBroker(db).mailbox(principal)).toMatchObject({ bindingId: f.pairing.bindingId });
    const [binding] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, f.pairing.bindingId));
    expect(binding).toMatchObject({ status: "connected", pairingCodeHash: null, pairingExpiresAt: null });
    expect((await db.select().from(agents).where(eq(agents.id, f.agent.id)))[0]!.adapterConfig.dotBindingId).toBe(f.pairing.bindingId);
    await expect(f.oauth.consentDotPairing(f.id, f.pairing.pairingCode)).rejects.toThrow();
    await expect(f.oauth.consentDotPairing(await f.begin(), f.pairing.pairingCode)).rejects.toThrow();
  });
  it("does not expose personal assistant requests through the public Dot pairing lane", async () => {
    const f = await fixture();
    const personal = createPublicMcpOAuth(db, { ...config, resource: config.origin + "/mcp/paperclip" });
    const client = await personal.register({ client_name: "Personal", redirect_uris: [callback], grant_types: ["authorization_code"] }, randomUUID());
    const id = (await personal.authorize({ ...f.input, client_id: client.client_id, resource: config.origin + "/mcp/paperclip", scope: "paperclip:read" })).split("/").at(-1)!;
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "none" }; next(); });
    app.use("/api", publicMcpManagementRoutes(personal, f.oauth));
    expect((await request(app).get(`/api/dot-mcp/requests/${id}`)).status).toBe(404);
    for (const suffix of ["", "/preview"]) {
      expect((await request(app).post(`/api/dot-mcp/requests/${id}/dot-pairing${suffix}`).set("Origin", config.origin).send({ pairingCode: f.pairing.pairingCode })).status).toBe(404);
    }
    expect((await request(app).get(`/api/mcp/requests/${id}`)).status).toBe(200);
  });
  it.each(["expired-code", "expired-request", "revoked", "paused", "viewer", "wrong-company", "dot-disabled"])("rejects %s without creating a grant", async failure => {
    const f = await fixture();
    let id = f.id;
    if (failure === "expired-code") await db.update(dotAgentBindings).set({ pairingExpiresAt: new Date(0) }).where(eq(dotAgentBindings.id, f.pairing.bindingId));
    if (failure === "expired-request") await db.update(mcpOauthRequests).set({ expiresAt: new Date(0) }).where(eq(mcpOauthRequests.id, id));
    if (failure === "revoked") await dotRunnerBroker(db).revoke(f.company.id, f.agent.id, f.userId);
    if (failure === "paused") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
    if (failure === "viewer") await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalId, f.userId)));
    if (failure === "wrong-company") id = await f.begin({ company_id: randomUUID() });
    if (failure === "dot-disabled") await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: false });
    await expect(f.oauth.describeDotPairing(id, f.pairing.pairingCode)).rejects.toThrow();
    await expect(f.oauth.consentDotPairing(id, f.pairing.pairingCode)).rejects.toThrow();
    expect(await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.userId, f.userId))).toHaveLength(0);
  });
  it("prevents concurrent requests and the personal endpoint from spending the same capability", async () => {
    const f = await fixture();
    const personal = createPublicMcpOAuth(db, { ...config, resource: config.origin + "/mcp/paperclip" });
    await expect(personal.consentDotPairing(f.id, f.pairing.pairingCode)).rejects.toMatchObject({ status: 403 });
    const other = await f.begin();
    const results = await Promise.allSettled([f.oauth.consentDotPairing(f.id, f.pairing.pairingCode), f.oauth.consentDotPairing(other, f.pairing.pairingCode)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.userId, f.userId))).toHaveLength(1);
  });
});

import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { eq } from "drizzle-orm";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys, agents, authUsers, boardApiKeys, budgetPolicies, chatEndpoints, chatGitHubRegistrations, chatIdentityLinks, chatSlackRegistrations, companies, companyMemberships, companySecrets, costEvents, createDb, invites, joinRequests,
  mcpOauthGrants, principalPermissionGrants, routines, routineTriggers, toolApplications, toolConnections, toolMcpGateways, toolMcpGatewayTokens, toolProfiles,
} from "@paperclipai/db";
import { createApp } from "../app.js";
import { createChatCredentials } from "../services/chat-channels/credentials.js";
import { createChatIdentityLinks } from "../services/chat-channels/identity-links.js";
import { createSlackSetupServices } from "../services/chat-channels/slack/setup-services.js";
import { githubChatManagementService } from "../services/chat-github-management.js";
import { createSlackRegistrationStore } from "../services/connectors/slack/setup/registration.js";
import { companyPortabilityService } from "../services/company-portability.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { SUPPORT_SESSION_CREDENTIALS_CODE, SUPPORT_SESSION_CREDENTIALS_MESSAGE } from "../services/cloud-support-session.js";
import { dotRunnerBroker } from "../services/dot-runner-broker.js";
import { createPublicMcpOAuth, DEVICE_GRANT } from "../services/public-mcp/oauth.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// The header stands in for the marker that Cloud puts on a support session.
vi.mock("../middleware/auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../middleware/auth.js")>();
  return {
    ...actual,
    actorMiddleware: (...args: Parameters<typeof actual.actorMiddleware>): express.RequestHandler => {
      const resolve = actual.actorMiddleware(...args);
      return (req, res, next) => void resolve(req, res, (error?: unknown) => {
        if (req.actor?.type === "board") {
          req.actor = { ...req.actor, source: "cloud_tenant", isInstanceAdmin: true, ...(req.get("x-test-support") ? { supportSession: true } : {}) };
        }
        next(error);
      });
    },
  };
});

/**
 * Every place in the server that creates a lasting credential, with the number
 * of times it does so. A new place fails this test. Before you add it here,
 * refuse it to support sessions: call `assertSupportSessionMayMintCredentials`
 * where the credential is created, or in the route when that code does not know
 * who asked.
 *
 * This matches text, so it can't see a new helper that wraps an insert, a
 * credential written under a name that is not listed here, or a missing check at
 * a listed place. The request tests below cover the check itself.
 */
const CREATES_A_CREDENTIAL: Record<string, Record<string, number>> = {
  "insert(agentApiKeys)": { "services/agents.ts": 1, "services/board-auth.ts": 1, "services/headless-identity.ts": 1 },
  "insert(boardApiKeys)": { "services/board-auth.ts": 2 },
  "insert(invites)": { "routes/access.ts": 1, "services/chat-channels/slack/identity-links.ts": 1, "services/plugin-host-services.ts": 1 },
  "insert(mcpOauthGrants)": { "services/public-mcp/oauth.ts": 2 },
  "insert(toolMcpGatewayTokens)": { "services/tool-gateway.ts": 1 },
  "insert(chatIdentityLinks)": {
    "services/chat-channels/discord/identity-links.ts": 1, "services/chat-channels/identity-links.ts": 1,
    "services/chat-channels/microsoft-teams/commands.ts": 1,
    "services/chat-channels/slack/commands.ts": 1, "services/chat-channels/slack/setup-services.ts": 1,
    "services/chat-channels/telegram/commands.ts": 1, "services/chat-github-management.ts": 1,
  },
  "update(chatIdentityLinks)": { "services/chat-channels/identity-links.ts": 2 },
  // The chat side starts the links in the three `commands.ts` files: the person asks from their own account.
  // Every other link writer takes who asked and refuses support sessions itself.
  "createLinkIntent(": { "routes/chat-channels.ts": 1, "services/chat-channels/identity-links.ts": 1, "services/connectors/slack/test-message.ts": 1 },
  "confirmIdentityLink(": { "routes/chat-channels.ts": 1, "services/chat-channels/identity-links.ts": 1 },
  "linkInstaller(": { "services/connectors/slack/setup/completion.ts": 1, "services/connectors/slack/test-message.ts": 1 },
  "linkObservedIdentity(": { "services/chat-github-management.ts": 2, "services/chat-github-wizard.ts": 2 },
  ".createApiKey(": { "routes/access.ts": 1, "routes/agents.ts": 1 },
  ".createNamedBoardApiKey(": { "routes/access.ts": 1 },
  ".approveCliAuthChallenge(": { "routes/access.ts": 1 },
  ".createNamedGatewayToken(": { "routes/tool-gateway.ts": 1, "services/heartbeat/run-preparation.ts": 2 },
  ".createPendingRevealGatewayToken(": { "routes/tool-gateway.ts": 1 },
  ".revealNamedGatewayToken(": { "routes/tool-gateway.ts": 1 },
  ".createPairing(": { "routes/dot-runner.ts": 1, "routes/grok-bot.ts": 1, "routes/claude-duet.ts": 1, "routes/muse.ts": 1 },
  "createWebhookSecret(": { "services/routines.ts": 3 },
  // A webhook trigger's publicId is the credential of a signingMode none trigger.
  "mintWebhookPublicId(": { "services/routines.ts": 4 },
  // Creates an outside agent that then connects with its own sign-in.
  "invitations.create(": { "routes/dot-runner.ts": 1, "routes/grok-bot.ts": 1, "routes/claude-duet.ts": 1, "routes/muse.ts": 1 },
  // Provider keys of a chat connection. Both functions refuse support sessions themselves.
  "persistCredentials(": {
    "services/chat-channels/credentials.ts": 1, "services/chat-channels/configuration.ts": 2, "services/chat-channels/github/app-setup.ts": 3,
    "services/chat-channels/github/installation-lifecycle.ts": 1, "services/chat-channels/github/setup-secret.ts": 1,
  },
  "saveSecrets(": {
    "services/connectors/slack/setup/registration.ts": 1, "services/connectors/slack/setup/customer-owned.ts": 1,
    "services/connectors/slack/setup/managed.ts": 1, "services/connectors/slack/setup/service.ts": 1,
  },
};

it("knows every place that creates a lasting credential", async () => {
  const root = join(import.meta.dirname, "..");
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.includes(".test."))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !file.includes("/__tests__/"));
  const found: typeof CREATES_A_CREDENTIAL = Object.fromEntries(Object.keys(CREATES_A_CREDENTIAL).map((call) => [call, {}]));
  for (const file of files) {
    const source = (await readFile(file, "utf8")).replace(/\s+(?=\.)|(?<=\()\s+/g, "");
    for (const call of Object.keys(found)) {
      const count = source.split(call).length - 1;
      if (count > 0) found[call]![relative(root, file)] = count;
    }
  }
  expect(found).toEqual(CREATES_A_CREDENTIAL);
});

const embedded = await getEmbeddedPostgresTestSupport();
const describePostgres = embedded.supported ? describe : describe.skip;
const PUBLIC_ORIGIN = "http://localhost:4931";
const CALLBACK = "https://client.example.test/callback";
const sha256 = (value: string, encoding: "hex" | "base64url" = "hex") => createHash("sha256").update(value).digest(encoding);

describePostgres("lasting credentials and a Paperclip support session", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let directory: string;
  let app: express.Express;
  let server: Server;
  let origin = "";
  const userId = randomUUID();
  let companyId = "";
  let agentId = "";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("support-session-credentials-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(join(tmpdir(), "support-session-credentials-"));
    vi.stubEnv("PAPERCLIP_HOME", directory);
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", PUBLIC_ORIGIN);
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableOpenAiDot: true });
    app = await createApp(db, {
      uiMode: "none", serverPort: 0, bindHost: "127.0.0.1", allowedHostnames: ["localhost"],
      deploymentMode: "authenticated", deploymentExposure: "private", authReady: true,
      companyDeletionEnabled: false, managedPluginAutoInstall: [],
      storageService: createStorageService(createLocalDiskStorageProvider(join(directory, "storage"))),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
      resolveSession: async () => ({ session: { id: "session", userId }, user: { id: userId, name: "Operator", email: `${userId}@example.test` } }) as never,
    }) as unknown as express.Express;
    await app.locals.bundledPluginsStartup;
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const [company] = await db.insert(companies).values({ name: "Credentials", issuePrefix: "CRD", requireBoardApprovalForNewAgents: false }).returning();
    companyId = company!.id;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: userId, permissionKey: "joins:approve" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Lead", role: "ceo", status: "idle", adapterType: "process",
      adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
    agentId = agent!.id;
  }, 120_000);

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server ? server.close(resolve) : resolve(null));
    await app?.locals.paperclipShutdown?.();
    vi.unstubAllEnvs();
    await db?.$client.end();
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function post(path: string, body: unknown, support: boolean) {
    const response = await fetch(`${origin}/api${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: PUBLIC_ORIGIN, ...(support ? { "x-test-support": "1" } : {}) },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
  }

  async function credentialCount() {
    const tables = [agentApiKeys, boardApiKeys, invites, mcpOauthGrants, toolMcpGatewayTokens, routineTriggers, chatIdentityLinks, agents, companySecrets, chatGitHubRegistrations, chatSlackRegistrations];
    return Promise.all(tables.map((table) => db.$count(table)));
  }

  /** Support is refused and nothing is created; then the same request works for the owner. */
  async function onlyForTheOwner(path: string, body: unknown) {
    const before = await credentialCount();
    const support = await post(path, body, true);
    expect(support, path).toMatchObject({ status: 403 });
    expect(support.body.error_description ?? support.body.error).toBe(SUPPORT_SESSION_CREDENTIALS_MESSAGE);
    expect(await credentialCount()).toEqual(before);
    const owner = await post(path, body, false);
    expect(owner.status, `${path} ${JSON.stringify(owner.body)}`).toBeLessThan(300);
    return owner.body;
  }

  it("keeps an agent key from the connect command", async () => {
    const connected = await onlyForTheOwner(`/companies/${companyId}/agents/connect`, { name: "Lead" });
    expect(connected.apiKey).toMatch(/^pcp_/);
  });

  it("keeps the approval of an outside assistant", async () => {
    const oauth = createPublicMcpOAuth(db, { origin: PUBLIC_ORIGIN, resource: `${PUBLIC_ORIGIN}/mcp/paperclip` });
    const client = await oauth.register({ client_name: "Assistant", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token", DEVICE_GRANT] });
    const begin = async () => (await oauth.authorize({ response_type: "code", client_id: client.client_id, redirect_uri: CALLBACK, resource: oauth.config.resource,
      scope: "paperclip:read offline_access", code_challenge: sha256("v".repeat(43), "base64url"), code_challenge_method: "S256" })).split("/").at(-1)!;
    const approval = { decision: "approve", companyId, allowWrites: false };
    const approved = await onlyForTheOwner(`/mcp/requests/${await begin()}/consent`, approval);
    expect(new URL(approved.redirectUrl).searchParams.get("code")).toBeTruthy();
    const device = await oauth.deviceAuthorize({ client_id: client.client_id, resource: oauth.config.resource, scope: "paperclip:read offline_access" });
    expect(await onlyForTheOwner("/mcp/device/consent", { ...approval, userCode: device.user_code })).toEqual({ status: "approved" });
    // Turning a request down leaves nothing behind.
    expect(await post(`/mcp/requests/${await begin()}/consent`, { ...approval, decision: "deny" }, true)).toMatchObject({ status: 200 });
  });

  it("keeps the pairing of an outside agent", async () => {
    const [agent] = await db.insert(agents).values({ companyId, name: "Dot", adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" },
      lifecycleState: "ready", status: "active" }).returning();
    const { pairingCode } = await onlyForTheOwner(`/companies/${companyId}/agents/${agent!.id}/dot-binding`, {});
    const oauth = createPublicMcpOAuth(db, { origin: PUBLIC_ORIGIN, resource: `${PUBLIC_ORIGIN}/mcp/runner` });
    const client = await oauth.register({ client_name: "Dot", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"] });
    const requestId = (await oauth.authorize({ response_type: "code", client_id: client.client_id, redirect_uri: CALLBACK, resource: oauth.config.resource,
      scope: "paperclip:agent offline_access", code_challenge: sha256("v".repeat(43), "base64url"), code_challenge_method: "S256" })).split("/").at(-1)!;
    const paired = await onlyForTheOwner(`/dot-mcp/requests/${requestId}/dot-pairing`, { pairingCode });
    expect(new URL(paired.redirectUrl).searchParams.get("code")).toBeTruthy();
    expect((await dotRunnerBroker(db).bindingForAgent(companyId, agent!.id))?.status).toBe("connected");
  });

  it("keeps gateway tokens, with or without a connection behind them", async () => {
    const [profile] = await db.insert(toolProfiles).values({ companyId, name: "Plain", profileKey: "plain" }).returning();
    const [gateway] = await db.insert(toolMcpGateways).values({ companyId, name: "Plain", slug: "plain", profileId: profile!.id }).returning();
    const created = await onlyForTheOwner(`/tool-gateway/gateways/${gateway!.id}/tokens`, { companyId, name: "Client", clientLabel: "Client" });
    expect(created.token).toMatch(/^pcgw_/);
    const [pending] = await db.insert(toolMcpGatewayTokens).values({ companyId, gatewayId: gateway!.id, name: "Pending", tokenHash: randomUUID(), pendingReveal: true }).returning();
    const revealed = await onlyForTheOwner(`/tool-gateway/gateway-tokens/${pending!.id}/reveal`, { companyId });
    expect(revealed.token).toMatch(/^pcgw_/);
  });

  it("keeps webhook secrets, and still lets support add a schedule", async () => {
    const [routine] = await db.insert(routines).values({ companyId, title: "Report", assigneeAgentId: agentId, responsibleUserId: userId }).returning();
    const schedule = { kind: "schedule", label: "Daily", cronExpression: "0 9 * * *", timezone: "UTC" };
    expect((await post(`/routines/${routine!.id}/triggers`, schedule, true)).status).toBe(201);
    const created = await onlyForTheOwner(`/routines/${routine!.id}/triggers`, { kind: "webhook", label: "Hook", signingMode: "bearer" });
    expect(created.secretMaterial.webhookSecret).toBeTruthy();
    const withWebhook = created.revision.id as string;
    const rotated = await onlyForTheOwner(`/routine-triggers/${created.trigger.id}/rotate-secret`, {});
    expect(rotated.secretMaterial.webhookSecret).not.toBe(created.secretMaterial.webhookSecret);
    const rotatedUrl = await onlyForTheOwner(`/routine-triggers/${created.trigger.id}/rotate-public-id`, {});
    expect(rotatedUrl.secretMaterial.webhookUrl).not.toBe(created.secretMaterial.webhookUrl);
    const removed = await fetch(`${origin}/api/routine-triggers/${created.trigger.id}`, { method: "DELETE", headers: { origin: PUBLIC_ORIGIN } });
    expect(removed.status).toBeLessThan(300);
    const restored = await onlyForTheOwner(`/routines/${routine!.id}/revisions/${withWebhook}/restore`, {});
    expect(restored.secretMaterials).toHaveLength(1);
  });

  it("keeps an import that brings a webhook", async () => {
    const files = {
      "COMPANY.md": "---\nname: Imported\nslug: imported\n---\n",
      "tasks/hook/TASK.md": "---\nname: Hook\nslug: hook\nrecurring: true\n---\nAnswer the hook.\n",
      ".paperclip.yaml": "schema: paperclip/v1\nroutines:\n  hook:\n    triggers:\n      - kind: webhook\n        signingMode: none\n",
    };
    const bundle = { source: { type: "inline", files }, include: { company: false, agents: false, projects: false, issues: true, skills: false },
      target: { mode: "existing_company", companyId }, collisionStrategy: "rename" };
    const webhooks = () => db.$count(routineTriggers, eq(routineTriggers.kind, "webhook"));
    const before = await webhooks();
    await onlyForTheOwner("/companies/import", bundle);
    expect(await webhooks()).toBe(before + 1);
    expect(await post(`/companies/${companyId}/imports/apply`, bundle, true)).toMatchObject({ status: 403, body: { code: SUPPORT_SESSION_CREDENTIALS_CODE } });
    // A catalog team is imported in this mode, where nobody gets a webhook.
    await expect(companyPortabilityService(db).importBundle(bundle as never, userId, { mode: "agent_safe", sourceCompanyId: companyId }))
      .rejects.toThrow(/does not allow routine task hook webhook triggers/);
    expect(await webhooks()).toBe(before + 1);
  });

  it("keeps the approval of a join request and the key that it releases", async () => {
    const claimSecret = `pcp_claim_${randomUUID()}`;
    const [invite] = await db.insert(invites).values({ companyId, inviteType: "company_join", tokenHash: randomUUID(), allowedJoinTypes: "agent",
      expiresAt: new Date(Date.now() + 60_000) }).returning();
    const [joining] = await db.insert(joinRequests).values({ companyId, inviteId: invite!.id, requestType: "agent", requestIp: "127.0.0.1", agentName: "Newcomer",
      adapterType: "process", claimSecretHash: sha256(claimSecret), claimSecretExpiresAt: new Date(Date.now() + 60_000) }).returning();
    expect(await onlyForTheOwner(`/companies/${companyId}/join-requests/${joining!.id}/approve`, {})).toMatchObject({ status: "approved" });
    expect((await onlyForTheOwner(`/join-requests/${joining!.id}/claim-api-key`, { claimSecret })).token).toMatch(/^pcp_/);
  });

  it("holds a joining agent that an agent approves while unpriced usage is blocked", async () => {
    const key = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId, agentId, name: "Approver", keyHash: sha256(key), responsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" }).onConflictDoNothing();
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "agent", principalId: agentId, permissionKey: "joins:approve" }).onConflictDoNothing();
    await db.insert(budgetPolicies).values({ companyId, scopeType: "company", scopeId: companyId, windowKind: "calendar_month_utc", amount: 5000 });
    await db.insert(costEvents).values({ companyId, agentId, provider: "google", biller: "google", billingType: "metered_api",
      model: "gemini-unpriced", inputTokens: 100, outputTokens: 20, costCents: 0, costStatus: "unpriced", occurredAt: new Date() });
    const approve = async (authorization?: string) => {
      const [invite] = await db.insert(invites).values({ companyId, inviteType: "company_join", tokenHash: randomUUID(), allowedJoinTypes: "agent",
        expiresAt: new Date(Date.now() + 60_000) }).returning();
      const [joining] = await db.insert(joinRequests).values({ companyId, inviteId: invite!.id, requestType: "agent", requestIp: "127.0.0.1",
        agentName: "Newcomer", adapterType: "process" }).returning();
      const response = await fetch(`${origin}/api/companies/${companyId}/join-requests/${joining!.id}/approve`, { method: "POST",
        headers: { "content-type": "application/json", origin: PUBLIC_ORIGIN, ...(authorization ? { authorization } : {}) }, body: "{}" });
      const body = await response.json() as { createdAgentId: string };
      expect(response.status, JSON.stringify(body)).toBe(200);
      return (await db.select({ holds: agents.lifecycleHolds }).from(agents).where(eq(agents.id, body.createdAgentId)))[0]!.holds;
    };
    try {
      expect(await approve(`Bearer ${key}`)).toContain("budget_unpriced");
      expect(await approve()).not.toContain("budget_unpriced");
    } finally {
      await db.delete(costEvents);
      await db.delete(budgetPolicies);
    }
  });

  it("refuses the other ways to leave access behind", async () => {
    const [application] = await db.insert(toolApplications).values({ companyId, name: "GitHub", type: "mcp_http" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: application!.id, name: "GitHub", uid: "github", transport: "mcp_remote" }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({ companyId, connectionId: connection!.id, provider: "github", assignedAgentId: agentId, publicId: randomUUID(),
      sponsorUserId: userId }).returning();
    const chat = `/chat-endpoints/${endpoint!.id}`;
    const githubApp = { appId: "1", privateKey: "key", webhookSecret: "w".repeat(16) };
    const requests: [string, unknown][] = [
      [`/execution-workspaces/${randomUUID()}/login-handoff`, {}],
      [`/companies/${companyId}/dot-invitations`, {}],
      [`/companies/${companyId}/grok-invitations`, {}],
      [`/companies/${companyId}/agents/${agentId}/grok-binding`, {}],
      [`/companies/${companyId}/duet-invitations`, {}],
      [`/companies/${companyId}/agents/${agentId}/duet-binding`, {}],
      [`/companies/${companyId}/muse-invitations`, {}],
      [`/companies/${companyId}/agents/${agentId}/muse-binding`, {}],
      [`/companies/${companyId}/agent-setup-progress`, { purpose: "aws_connection", subjectId: randomUUID() }],
      ["/chat-identity-links/confirm", { token: "t".repeat(43) }],
      ["/chat-identity-links/request-access", { token: "t".repeat(43) }],
      [`${chat}/principals/${randomUUID()}/link-intent`, {}],
      [`${chat}/github/identity`, { connectionId: randomUUID() }],
      [`${chat}/github/identity/start`, {}],
      [`${chat}/github/identity/confirm`, { githubUserId: "1" }],
      [`${chat}/setup-secret`, {}],
      [`${chat}/setup`, { action: "configure", credentials: githubApp }],
      [`${chat}/github/app`, githubApp],
      [`${chat}/github/registration`, { name: "Helper" }],
      [`${chat}/github/registration/restart`, { registrationId: randomUUID(), appNotCreated: true }],
      [`${chat}/github/setup`, {}],
      [`${chat}/slack/registration`, { requestId: randomUUID(), credentials: { configurationToken: "xoxe-test" } }],
      [`${chat}/slack/test-message`, { requestId: randomUUID() }],
      [`${chat}/slack/install`, {}],
      [`${chat}/slack/resume`, {}],
      [`${chat}/slack/managed/authorize`, {}],
    ];
    for (const [path, body] of requests) {
      const before = await credentialCount();
      expect(await post(path, body, true), path).toMatchObject({ status: 403, body: { code: SUPPORT_SESSION_CREDENTIALS_CODE } });
      expect(await credentialCount(), path).toEqual(before);
      // The owner gets past the check. The request itself has nothing to work on here.
      expect((await post(path, body, false)).body?.code, path).not.toBe(SUPPORT_SESSION_CREDENTIALS_CODE);
    }
    // The functions that save a chat connection's keys refuse too, so a new route can't go around the checks above.
    const actor = { type: "board", source: "cloud_tenant", supportSession: true, userId } as const;
    const assertOwned = vi.fn(async () => {});
    const { persistCredentials } = createChatCredentials(db, {} as Parameters<typeof createChatCredentials>[1]);
    await expect(persistCredentials(endpoint!, githubApp, { assertOwned }, userId, actor)).rejects.toMatchObject({ status: 403 });
    const { saveSecrets } = createSlackRegistrationStore(db, {} as Parameters<typeof createSlackRegistrationStore>[1]);
    await expect(saveSecrets({} as Parameters<typeof saveSecrets>[0], { botToken: "t" }, { userId, sessionId: null, bypassPermissionCheck: false, requester: actor }, { assertOwned }))
      .rejects.toMatchObject({ status: 403 });
    expect(assertOwned).not.toHaveBeenCalled();
    // So do the functions that link a chat account to a person.
    const links = createChatIdentityLinks(db, {} as Parameters<typeof createChatIdentityLinks>[1]);
    const token = "t".repeat(43);
    await expect(links.createLinkIntent(endpoint!.id, randomUUID(), 600, actor)).rejects.toMatchObject({ status: 403 });
    await expect(links.confirmIdentityLink(token, userId, actor)).rejects.toMatchObject({ status: 403 });
    await expect(links.requestIdentityAccess(token, userId, "127.0.0.1", actor)).rejects.toMatchObject({ status: 403 });
    await expect(githubChatManagementService(db).linkObservedIdentity(endpoint!.id, userId, { githubUserId: "1", login: "person" }, actor)).rejects.toMatchObject({ status: 403 });
    const { linkSlackAccount } = createSlackSetupServices(db, {} as Parameters<typeof createSlackSetupServices>[1]);
    await expect(linkSlackAccount(endpoint!.id, { id: "U1" }, { userId, sessionId: null, bypassPermissionCheck: false, requester: actor }, { assertOwned })).rejects.toMatchObject({ status: 403 });
  });
});

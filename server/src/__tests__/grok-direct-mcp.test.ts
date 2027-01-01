import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activityLog, agents, agentWakeupRequests, approvals, authUsers, companies, companyMemberships, createDb,
  dotRunnerAssignments, dotRunnerOperations, grokBotDispatches, heartbeatRuns, issueApprovals, issueComments, issues, mcpEventSubscriptions, mcpMutationReceipts, nativeRunFinalizations, projects,
} from "@paperclipai/db";
import { subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { and, eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { boardMutationGuard } from "../middleware/board-mutation-guard.js";
import { assertNoExternalOverlap, withExternalAdmissionGuard } from "../modules/external-agents/admission.js";
import { accessRoutes } from "../routes/access.js";
import { agentRoutes } from "../routes/agents.js";
import { issueRoutes } from "../routes/issues.js";
import { projectRoutes } from "../routes/projects.js";
import { publicMcpIngressRoutes } from "../routes/public-mcp.js";
import { accessService } from "../services/access.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { documentService } from "../services/documents.js";
import { createDotRunnerMcpTools, dotRunnerBroker } from "../services/dot-runner-broker.js";
import { grokRoutineService } from "../services/grok-bot/routine.js";
import { heartbeatService } from "../services/heartbeat.js";
import { assertNoExternalOverlapAndRunSlotFree } from "../services/heartbeat/run-slot-admission.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { publishLiveEvent } from "../services/live-events.js";
import { createMcpApiDispatch, createPublicMcpExecutor, type ApiDispatch } from "../services/public-mcp/capabilities.js";
import { stable } from "../services/public-mcp/contracts.js";
import { createPublicMcpEvents } from "../services/public-mcp/events.js";
import { createPublicMcpTransfers } from "../services/public-mcp/file-transfers.js";
import { createPublicMcpOAuth, type McpPrincipal } from "../services/public-mcp/oauth.js";
import { notifyQueuedRunDispatch } from "../services/run-dispatch-notifications.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const origin = "https://paperclip.example";
const testRedirect = "https://client.example/callback";
const grokTools = [
  "paperclip_grok_get_task",
  "paperclip_grok_create_task",
  "paperclip_grok_comment_task",
  "paperclip_grok_update_task",
];

const directProviders = [
  { provider: "grok_bot", prefix: "paperclip_grok", driver: "grok_bot_mcp" },
  { provider: "claude_duet", prefix: "paperclip_duet", driver: "claude_duet_mcp" },
  { provider: "openai_dot", prefix: "paperclip_dot", driver: "openai_dot_mcp" },
] as const;

describe("direct paired agent MCP through the task routes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let storageDir: string;
  let runnerOAuth: ReturnType<typeof createPublicMcpOAuth>;
  let personalOAuth: ReturnType<typeof createPublicMcpOAuth>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-grok-direct-");
    db = createDb(database.connectionString);
    storageDir = await mkdtemp(join(tmpdir(), "paperclip-grok-direct-files-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
    await instanceSettingsService(db).updateExperimental({ enableGrokBot: true, enableClaudeDuet: true, enableOpenAiDot: true, enableNativeRunner: true });
    runnerOAuth = createPublicMcpOAuth(db, { origin, resource: origin + "/mcp/runner" });
    personalOAuth = createPublicMcpOAuth(db, { origin, resource: origin + "/mcp/paperclip" });
  }, 90_000);

  afterAll(async () => {
    try {
      await db?.$client.end({ timeout: 1 });
      await database?.cleanup();
    } finally {
      vi.unstubAllEnvs();
      if (storageDir) await rm(storageDir, { recursive: true, force: true });
    }
  });

  function makeApp(wrapDispatch?: (dispatch: ApiDispatch) => ApiDispatch) {
    const storage = createStorageService(createLocalDiskStorageProvider(storageDir));
    const api = express.Router();
    api.use(boardMutationGuard());
    api.use(issueRoutes(db, storage));
    api.use(agentRoutes(db));
    api.use(projectRoutes(db));
    api.use(accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
    const apiDispatch = createMcpApiDispatch(api);
    const dispatch = wrapDispatch?.(apiDispatch) ?? apiDispatch;
    const transfers = createPublicMcpTransfers(db, runnerOAuth, dispatch, storage);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      if (req.header("x-test-drop-response") === "1") {
        res.end = () => {
          res.destroy();
          return res;
        };
      }
      next();
    });
    app.use(publicMcpIngressRoutes(
      runnerOAuth, createPublicMcpExecutor(db, runnerOAuth, dispatch), undefined,
      createDotRunnerMcpTools(db, heartbeatService(db), transfers, dispatch, () => runnerOAuth.config.origin),
    ));
    app.use(publicMcpIngressRoutes(personalOAuth, createPublicMcpExecutor(db, personalOAuth, dispatch)));
    return app;
  }

  async function addPerson(companyId: string, membershipRole: "owner" | "member" = "owner") {
    const id = randomUUID();
    await db.insert(authUsers).values({ id, name: "Operator", email: id + "@example.test", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: id, membershipRole, status: "active" });
    await accessService(db).setPrincipalPermission(companyId, "user", id, "agents:create", true, id);
    return id;
  }

  async function connect(
    oauth: ReturnType<typeof createPublicMcpOAuth>, scope: string,
    approve: (requestId: string) => Promise<{ redirectUrl: string }>,
    redirectUri = testRedirect,
  ) {
    const client = await oauth.register({ client_name: "MCP test client", redirect_uris: [redirectUri] }, randomUUID());
    const verifier = randomBytes(32).toString("base64url");
    const authorizeUrl = await oauth.authorize({
      client_id: client.client_id, redirect_uri: redirectUri, response_type: "code", resource: oauth.config.resource,
      scope, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    });
    const consent = await approve(authorizeUrl.split("/").at(-1)!);
    const tokens = await oauth.token({
      grant_type: "authorization_code", client_id: client.client_id, redirect_uri: redirectUri,
      resource: oauth.config.resource, code: new URL(consent.redirectUrl).searchParams.get("code"), code_verifier: verifier,
    });
    return { token: tokens.access_token, principal: await oauth.authenticate(tokens.access_token) };
  }

  async function verifyRoutine(f: { companyId: string; agentId: string; bindingId: string; principal: McpPrincipal }) {
    const routines = grokRoutineService(db, async () => ({ delivery: "accepted", httpStatus: 200 }));
    const { companyId, agentId, bindingId } = f;
    const wake = await routines.reserve({ companyId, agentId, bindingId, sourceEventId: randomUUID(), kind: "verify" });
    await routines.send(companyId, agentId, wake.id);
    await routines.acknowledge(f.principal, {
      correlationId: wake.id, bindingId, bindingGeneration: wake.bindingGeneration, challenge: String(wake.payload.challenge),
    });
    return wake.bindingGeneration;
  }

  async function fixture(provider: typeof directProviders[number]["provider"] = "grok_bot", membershipRole: "owner" | "member" = "owner") {
    const [company] = await db.insert(companies).values({ name: "MCP team", issuePrefix: uniqueIssuePrefix("GM") }).returning();
    const companyId = company!.id;
    const userId = await addPerson(companyId, membershipRole);
    if (provider === "claude_duet") await accessService(db).setPrincipalPermission(companyId, "user", userId, "agents:configure", true, userId);
    const [agent] = await db.insert(agents).values({
      companyId, name: provider, adapterType: "paperclip_runner", status: "active", adapterConfig: { provider, allowUnmeteredProvider: true },
    }).returning();
    const agentId = agent!.id;
    const broker = dotRunnerBroker(db);
    const { bindingId, pairingCode } = await broker.createPairing({ companyId, agentId, operatorId: userId, provider });
    const { token, principal } = await connect(runnerOAuth, "paperclip:agent offline_access",
      (id) => runnerOAuth.consentDotPairing(id, pairingCode),
      provider === "claude_duet" ? "https://claude.ai/api/mcp/auth_callback" : testRedirect);
    expect(principal.actor).toMatchObject({ type: "agent", companyId, agentId });
    const f = { companyId, issuePrefix: company!.issuePrefix, agentId, userId, bindingId, token, principal, broker };
    if (provider === "claude_duet") {
      const app = makeApp();
      expect(await broker.bindingForAgent(companyId, agentId)).toMatchObject({ status: "connected", wakeVerified: false });
      const initial = await rpc(app, token, "tools/list");
      expect(initial.body.result.tools.map((tool: { name: string }) => tool.name)).toContain("paperclip_duet_connect");
      expect((await send(app, token, "paperclip_duet_search_tasks", { query: "sample" })).body.result.isError).toBe(true);
      const expected = { companyId, agentId };
      expect(await direct(app, token, "paperclip_duet_capabilities", {})).toMatchObject({ ...expected, ready: false });
      for (const wrong of [{ companyId: randomUUID(), agentId }, { companyId, agentId: randomUUID() }]) {
        expect((await send(app, token, "paperclip_duet_connect", wrong)).body.result.isError).toBe(true);
        expect(await broker.bindingForAgent(companyId, agentId)).toMatchObject({ status: "connected" });
      }
      const probe = await direct(app, token, "paperclip_duet_connect", expected);
      expect(probe).toMatchObject({ companyId, agentId, wakeVerified: false });
      expect(await direct(app, token, "paperclip_duet_connect", expected)).toEqual(probe);
      const state = await broker.bindingForAgent(companyId, agentId);
      expect(state).toMatchObject({ status: "ready", subscriptionVerified: false, wakeVerified: false });
      return { ...f, bindingGeneration: state!.generation };
    }
    if (provider === "grok_bot") {
      const routines = grokRoutineService(db, async () => ({ delivery: "accepted", httpStatus: 200 }));
      await routines.configure({ companyId, agentId, bindingId, operatorId: userId,
        expectedRevision: 0, botName: "Synthetic Grok", webhookUrl: "https://bot.example.test/routine", webhookKey: "synthetic-key" });
      return { ...f, bindingGeneration: await verifyRoutine(f) };
    }
    const secret = "whsec_" + randomBytes(32).toString("base64");
    const events = createPublicMcpEvents(db, runnerOAuth, async () => { throw new Error("Unexpected personal MCP call"); }, {
      enableDotRunner: true,
      fetch: async (_url, init) => {
        const headers = new Headers(init.headers);
        const body = String(init.body);
        const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
          .update(`${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${body}`).digest("base64");
        expect(headers.get("webhook-signature")).toContain(`v1,${signature}`);
        const event = JSON.parse(body);
        return event.type === "verification" ? Response.json({ challenge: event.challenge }) : new Response(null, { status: 204 });
      },
    });
    try {
      await events.subscribe(principal, {
        name: "paperclip.dot.mailbox_updated", arguments: { companyId, bindingId },
        delivery: { mode: "webhook", url: "https://example.com/dot-hook", secret },
      });
      await events.tick();
      const challenge = (await broker.mailbox(principal)).items.find(item => item.kind === "readiness_challenge");
      expect(challenge).toBeDefined();
      await broker.confirmChallenge(principal, String(challenge!.references.challenge));
      return { ...f, bindingGeneration: (await broker.snapshot(companyId, agentId, bindingId)).bindingGeneration };
    } finally {
      await events.stop();
    }
  }

  async function queueManagedRun(f: { companyId: string; agentId: string }) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "queued", invocationSource: "assignment", triggerDetail: "system" }).returning();
    return run!;
  }

  function guardedAdmissionChecks(run: Awaited<ReturnType<typeof queueManagedRun>>) {
    const { companyId, agentId } = run;
    return [
      () => db.transaction(tx => withExternalAdmissionGuard(tx, companyId, agentId, () => assertNoExternalOverlap(tx, companyId, agentId))),
      () => db.transaction(tx => withExternalAdmissionGuard(tx, companyId, agentId, () => assertNoExternalOverlapAndRunSlotFree(tx, run))),
    ];
  }

  async function offerManagedWork(f: Awaited<ReturnType<typeof fixture>>) {
    const run = await queueManagedRun(f);
    const [offer] = await db.insert(dotRunnerAssignments).values({
      companyId: f.companyId, agentId: f.agentId, bindingId: f.bindingId, bindingGeneration: f.bindingGeneration!,
      runId: run.id, normalizedSessionId: randomUUID(), turnId: randomUUID(), controllerGeneration: 1,
      catalogDigest: "test", status: "offered", projection: {},
      acceptBy: new Date(Date.now() + 5 * 60_000), expiresAt: new Date(Date.now() + 10 * 60_000),
    }).returning();
    return { run, offer: offer! };
  }

  function rpc(app: ReturnType<typeof makeApp>, token: string, method: string, params = {}, path = "/mcp/runner") {
    return request(app).post(path)
      .set("Authorization", `Bearer ${token}`)
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: randomUUID(), method, params });
  }

  function send(app: ReturnType<typeof makeApp>, token: string, name: string, args: Record<string, unknown>, path?: string) {
    return rpc(app, token, "tools/call", { name, arguments: args }, path);
  }

  async function direct(app: ReturnType<typeof makeApp>, token: string, name: string, args: Record<string, unknown>) {
    const response = await send(app, token, name, args);
    expect(response.status).toBe(200);
    expect(response.body.result, `${name} returned ${JSON.stringify(response.body.result?.structuredContent ?? response.body.error)}`).toMatchObject({
      isError: false, structuredContent: { outcome: "completed" },
    });
    return response.body.result.structuredContent.result;
  }

  async function raceTaskUpdate(
    taskId: string,
    startUpdate: () => PromiseLike<request.Response>,
    changeTask: (tx: Pick<typeof db, "insert" | "update">) => Promise<void>,
  ) {
    let update: Promise<request.Response> | undefined;
    try {
      await db.transaction(async tx => {
        await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, taskId)).for("update");
        const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        update = Promise.resolve(startUpdate());
        await Promise.race([
          vi.waitFor(async () => {
            const [activity] = await db.execute<{ waiting: boolean }>(sql`select exists (
              select 1 from pg_stat_activity where datname = current_database() and ${backend!.pid} = any(pg_blocking_pids(pid))
            ) as waiting`);
            expect(activity?.waiting).toBe(true);
          }, { timeout: 8_000, interval: 25 }),
          update.then(response => { throw new Error(`Edit ended before waiting on the task lock: ${JSON.stringify(response.body.result?.structuredContent)}`); }),
        ]);
        await changeTask(tx);
      });
    } finally {
      await update;
    }
    return update!;
  }

  it("discovers and looks up ordinary company tasks by identifier and UUID without starting work", async () => {
    const f = await fixture();
    const app = makeApp();
    const listed = await rpc(app, f.token, "tools/list");
    expect(listed.status).toBe(200);
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining([
      ...grokTools, "paperclip_grok_request_turn", "paperclip_grok_read", "paperclip_grok_ack_wake",
    ]));
    expect(listed.body.result.tools).toContainEqual(expect.objectContaining({
      name: "paperclip_grok_get_task", annotations: expect.objectContaining({ readOnlyHint: true }),
    }));
    const [issue] = await db.insert(issues).values({
      companyId: f.companyId, title: "Existing task", identifier: `${f.issuePrefix}-12`, status: "todo", assigneeAgentId: f.agentId,
    }).returning();
    await db.insert(issueComments).values([
      { companyId: f.companyId, issueId: issue!.id, authorUserId: f.userId, body: "Earlier comment", createdAt: new Date("2026-01-01T00:00:00Z") },
      { companyId: f.companyId, issueId: issue!.id, authorUserId: f.userId, body: "Latest comment", createdAt: new Date("2026-01-01T00:00:01Z") },
    ]);
    for (const taskId of [issue!.identifier, issue!.id]) {
      expect(await direct(app, f.token, "paperclip_grok_get_task", { taskId })).toMatchObject({
        task: { id: issue!.id, title: issue!.title, status: issue!.status, assigneeName: "grok_bot" },
        comments: [{ body: "Latest comment" }, { body: "Earlier comment" }],
      });
    }
    const found = await direct(app, f.token, "paperclip_grok_search_tasks", { query: "Existing task" });
    expect(found.tasks).toMatchObject([{ id: issue!.id }]);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.companyId))).toHaveLength(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(0);
    expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.companyId, f.companyId))).toHaveLength(0);
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.companyId, f.companyId))).map(row => row.kind)).toEqual(["verify"]);
  });

  it.each(directProviders)("$provider answers a current task question without creating work", async ({ provider, prefix }) => {
    const paired = await fixture(provider);
    const app = makeApp();
    const response = await rpc(app, paired.token, "tools/list");
    expect(response.status).toBe(200);
    expect(response.body.result.tools).toContainEqual(expect.objectContaining({
      name: `${prefix}_get_task`, annotations: expect.objectContaining({ readOnlyHint: true }),
    }));
    const [task] = await db.insert(issues).values({
      companyId: paired.companyId, title: "Confirm shipping address", identifier: `${paired.issuePrefix}-42`,
      status: "todo", assigneeAgentId: paired.agentId,
    }).returning();
    const comment = { companyId: paired.companyId, issueId: task!.id, authorUserId: paired.userId };
    await db.insert(issueComments).values([
      ...Array.from({ length: 11 }, (_, i) => ({ ...comment, body: `Earlier comment ${i}`, createdAt: new Date(1_000 + i) })),
      { ...comment, body: "Deleted comment", createdAt: new Date(2_000), deletedAt: new Date(3_000) },
      { ...comment, body: "Use the address on the revised invoice." },
    ]);
    expect(await direct(app, paired.token, `${prefix}_get_task`, { taskId: task!.identifier, commentLimit: 1 })).toMatchObject({
      task: { id: task!.id, status: "todo", assigneeName: provider, commentCount: 12 },
      url: `${origin}/${paired.issuePrefix}/issues/${task!.identifier}`,
      comments: [{ body: "Use the address on the revised invoice." }],
    });
    expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, paired.companyId))).toEqual([{ id: task!.id }]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, paired.companyId))).toHaveLength(0);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, paired.companyId))).toHaveLength(0);
    expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.companyId, paired.companyId))).toHaveLength(0);
  });

  it("reads the current document, project and people directory and can file a task for one human", async () => {
    const dot = await fixture("openai_dot");
    const personId = await addPerson(dot.companyId, "member");
    await db.update(authUsers).set({ name: "Maya" }).where(eq(authUsers.id, personId));
    const [project] = await db.insert(projects).values({ companyId: dot.companyId, name: "Shipping" }).returning();
    const [task] = await db.insert(issues).values({
      companyId: dot.companyId, title: "Read this shipping plan", identifier: `${dot.issuePrefix}-55`, projectId: project!.id,
    }).returning();
    await documentService(db).upsertIssueDocument({ issueId: task!.id, key: "plan", format: "markdown", body: "Use the west hub.", createdByUserId: dot.userId });
    const app = makeApp();
    const active = await direct(app, dot.token, "paperclip_dot_capabilities", {});
    expect(active.idle).toMatchObject({
      read: expect.arrayContaining(["paperclip_dot_get_task", "paperclip_dot_list_people"]),
      write: expect.arrayContaining(["paperclip_dot_create_task", "paperclip_dot_update_task"]),
      start: "paperclip_dot_request_turn",
    });
    const [people, agentsRead, projectsRead, document] = await Promise.all([
      direct(app, dot.token, "paperclip_dot_list_people", { query: "maya" }),
      direct(app, dot.token, "paperclip_dot_list_agents", {}),
      direct(app, dot.token, "paperclip_dot_list_projects", {}),
      direct(app, dot.token, "paperclip_dot_read_document", { taskId: task!.identifier, key: "plan" }),
    ]);
    expect(people.people).toEqual([{ userId: personId, name: "Maya" }]);
    expect(agentsRead.agents).toMatchObject([{ id: dot.agentId }]);
    expect(projectsRead.projects).toMatchObject([{ id: project!.id, name: "Shipping" }]);
    expect(document.document).toMatchObject({ key: "plan", body: "Use the west hub." });
    const filed = await direct(app, dot.token, "paperclip_dot_create_task", {
      title: "Check the invoice", status: "backlog", assigneeUserId: personId, projectId: project!.id, requestId: randomUUID(),
    });
    expect(filed.task).toMatchObject({ assigneeUserId: personId, assigneeAgentId: null, status: "backlog" });
    expect((await direct(app, dot.token, "paperclip_dot_get_task", { taskId: filed.task.id })).task.assigneeName).toBe("Maya");
    expect(await db.select().from(issues).where(eq(issues.companyId, dot.companyId))).toHaveLength(2);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, dot.companyId))).toHaveLength(0);
  });

  it("rechecks Dot event authority in the task transaction and on receipt replay", async () => {
    const dot = await fixture("openai_dot");
    const app = makeApp();
    const first = { title: "Task before expiry", requestId: randomUUID() };
    const created = await direct(app, dot.token, "paperclip_dot_create_task", first);
    const expireAtDispatch = makeApp(dispatch => async (principal, method, path, body) => {
      if (method === "POST" && path === `/companies/${dot.companyId}/issues`) {
        await db.update(mcpEventSubscriptions).set({ expiresAt: new Date(0) })
          .where(eq(mcpEventSubscriptions.bindingId, dot.bindingId));
      }
      return dispatch(principal, method, path, body);
    });
    const write = await send(expireAtDispatch, dot.token, "paperclip_dot_create_task", { title: "Must be denied", requestId: randomUUID() });
    expect(write.body.result.isError).toBe(true);
    const replay = await send(app, dot.token, "paperclip_dot_create_task", first);
    expect(replay.body.result.isError).toBe(true);
    expect(JSON.stringify(replay.body.result)).not.toContain(created.task.id);
    const read = await send(app, dot.token, "paperclip_dot_get_task", { taskId: created.task.id });
    expect(read.body.result.isError).toBe(true);
    expect(await db.select({ title: issues.title }).from(issues).where(eq(issues.companyId, dot.companyId))).toEqual([{ title: first.title }]);
  });

  it("leaves an uncertain Dot write reconciliable through direct reads and refuses to execute it twice", async () => {
    const dot = await fixture("openai_dot");
    const input = { title: "Find the result of the interrupted call", requestId: randomUUID() };
    const interrupted = makeApp(dispatch => async (principal, method, path, body) => {
      const result = await dispatch(principal, method, path, body);
      if (method === "POST" && path === `/companies/${dot.companyId}/issues`) throw new Error("Response lost after the task committed");
      return result;
    });
    const lost = await send(interrupted, dot.token, "paperclip_dot_create_task", input);
    expect(lost.body.result.structuredContent).toMatchObject({ outcome: "unknown", requestId: input.requestId });
    const app = makeApp();
    const replay = await send(app, dot.token, "paperclip_dot_create_task", { ...input, requestId: input.requestId.toUpperCase() });
    expect(replay.body.result.structuredContent).toMatchObject({ outcome: "unknown", requestId: input.requestId.toUpperCase() });
    expect((await direct(app, dot.token, "paperclip_dot_search_tasks", { query: input.title })).tasks).toMatchObject([{ title: input.title }]);
    expect(await db.select({ title: issues.title }).from(issues).where(eq(issues.companyId, dot.companyId))).toEqual([{ title: input.title }]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, dot.companyId))).toHaveLength(0);
  });

  it.each(directProviders)("$provider creates an assigned task in backlog without scheduling a run", async ({ provider, prefix }) => {
    const f = await fixture(provider);
    const app = makeApp();
    const input = {
      title: "Order the next batch of cables",
      status: "backlog",
      assigneeAgentId: f.agentId,
      requestId: randomUUID(),
    };
    const created = await direct(app, f.token, `${prefix}_create_task`, input);
    expect(created.task).toMatchObject({ status: "backlog", assigneeAgentId: f.agentId });
    expect(await direct(app, f.token, `${prefix}_create_task`, input)).toEqual(created);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.companyId))).toMatchObject([
      { id: created.task.id, title: input.title, status: "backlog", assigneeAgentId: f.agentId, createdByAgentId: f.agentId },
    ]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(0);
  });

  it.each(directProviders)("$provider preserves one ordinary task, comment, and status change across dropped responses and duplicates", async ({ provider, prefix }) => {
    const f = await fixture(provider);
    const original = makeApp();
    const input = { title: "Account for supply inventory", description: "Count the spare cables.", requestId: "Dc9Efe74-Fd91-4817-83a0-D30e5198017D" };
    await expect(send(original, f.token, `${prefix}_create_task`, input).set("x-test-drop-response", "1"))
      .rejects.toThrow(/socket hang up|ECONNRESET/);
    const attempts = await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, f.companyId));
    expect(attempts).toHaveLength(1);
    const app = makeApp();
    const created = await direct(app, f.token, `${prefix}_create_task`, { ...input, requestId: input.requestId.toLowerCase() });
    const taskId = created.task.id as string;
    expect(taskId).toBe(attempts[0]!.id);
    expect(created.task).toMatchObject({ assigneeAgentId: null, status: "todo" });
    expect(created.url).toBe(`${origin}/${f.issuePrefix}/issues/${created.task.identifier}`);

    const comment = { taskId, body: "Verified there are 12 spare cables.", requestId: randomUUID() };
    const responses = await Promise.all([original, app, app].map((server) => send(server, f.token, `${prefix}_comment_task`, comment)));
    const replayedComment = await direct(app, f.token, `${prefix}_comment_task`, { ...comment, requestId: comment.requestId.toUpperCase() });
    for (const response of responses) {
      expect(response.status).toBe(200);
      const receipt = response.body.result.structuredContent;
      if (receipt?.outcome === "unknown") expect(response.body.result.isError).toBe(true);
      else expect(receipt).toMatchObject({ outcome: "completed", result: replayedComment });
    }
    expect((await direct(app, f.token, `${prefix}_get_task`, { taskId })).task.status).toBe("todo");
    const update = { taskId, status: "done", requestId: randomUUID() };
    const updated = await direct(original, f.token, `${prefix}_update_task`, update);
    expect(updated).toMatchObject({ task: { status: "done" }, url: created.url });
    expect(await direct(app, f.token, `${prefix}_update_task`, { ...update, requestId: update.requestId.toUpperCase() })).toEqual(updated);

    const conflict = await send(app, f.token, `${prefix}_create_task`, { ...input, title: input.title.toLowerCase() });
    expect(conflict.body.result.isError).toBe(true);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.companyId))).toMatchObject([{
      id: taskId, title: input.title, description: input.description, status: "done",
      createdByAgentId: f.agentId, createdByUserId: null, assigneeAgentId: null, executionRunId: null, originKind: "manual",
    }]);
    const savedComments = await db.select().from(issueComments).where(eq(issueComments.issueId, taskId));
    expect(savedComments).toMatchObject([{ body: comment.body, authorAgentId: f.agentId, authorUserId: null }]);
    expect(replayedComment.url).toBe(`${origin}/${f.issuePrefix}/issues/${taskId}#comment-${savedComments[0]!.id}`);
    const history = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.entityId, taskId)));
    for (const action of ["issue.created", "issue.comment_added", "issue.updated"]) {
      expect(history.filter(entry => entry.action === action)).toMatchObject([{ actorType: "agent", actorId: f.agentId, runId: null }]);
    }
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(0);
    expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.companyId, f.companyId))).toHaveLength(0);
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.companyId, f.companyId))).map(row => row.kind)).toEqual(provider === "grok_bot" ? ["verify"] : []);
  });

  it.each(directProviders)("$provider can move its task to backlog after its stopped run releases execution", async ({ provider, prefix }) => {
    const f = await fixture(provider);
    const app = makeApp();
    const [task] = await db.insert(issues).values({ companyId: f.companyId, title: "Restock spare cables",
      status: "in_progress", assigneeAgentId: f.agentId }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      issueId: task!.id, nativeIssueId: task!.id, status: "cancelled", invocationSource: "assignment", finishedAt: new Date() }).returning();
    const tool = `${prefix}_update_task`;
    const input = { taskId: task!.id, status: "backlog" };
    const request = { ...input, requestId: randomUUID() };
    const updated = await direct(app, f.token, tool, request);
    expect(updated.task).toMatchObject({ id: task!.id, status: "backlog", assigneeAgentId: f.agentId });
    expect(await direct(app, f.token, tool, request)).toEqual(updated);

    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toMatchObject([{ id: run!.id, status: "cancelled" }]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toHaveLength(0);
    const writes = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.entityId, task!.id), eq(activityLog.action, "issue.updated")));
    expect(writes).toMatchObject([{ actorType: "agent", actorId: f.agentId, runId: null }]);

    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, task!.id));
    const [approval] = await db.insert(approvals).values({ companyId: f.companyId, type: "approve_ceo_strategy", payload: {} }).returning();
    await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: task!.id, approvalId: approval!.id });
    const gated = await send(app, f.token, tool, { ...input, requestId: randomUUID() });
    expect(gated.body.result.structuredContent).toMatchObject({ outcome: "rejected", status: 403, code: "MCP_REVIEW_REQUIRED" });
    const [afterApproval] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, task!.id));
    expect(afterApproval?.status).toBe("in_progress");
  });

  it.each(directProviders)("$provider rejects an idle task status change if a different assignee takes over under the lock", async ({ provider, prefix }) => {
    const f = await fixture(provider);
    const app = makeApp();
    const [peer] = await db.insert(agents).values({ companyId: f.companyId, name: "Peer", role: "engineer" }).returning({ id: agents.id });
    const [task] = await db.insert(issues).values({ companyId: f.companyId, title: "Restock spare cables",
      status: "in_progress", assigneeAgentId: f.agentId }).returning({ id: issues.id });
    const taskId = task!.id;
    const response = await raceTaskUpdate(taskId,
      () => send(app, f.token, `${prefix}_update_task`, { taskId, status: "backlog", requestId: randomUUID() }),
      async tx => {
        await tx.update(issues).set({ assigneeAgentId: peer!.id }).where(eq(issues.id, taskId));
      });
    expect(response.body.result.structuredContent).toMatchObject({ outcome: "rejected", status: 409 });
    const [persisted] = await db.select().from(issues).where(eq(issues.id, taskId));
    expect(persisted).toMatchObject({ status: "in_progress", assigneeAgentId: peer!.id,
      checkoutRunId: null, executionRunId: null });
  });

  it("allows one of two concurrent writes at the current rate limit and keeps its receipt readable", async () => {
    const f = await fixture();
    const app = makeApp();
    await db.insert(activityLog).values(Array.from({ length: 19 }, () => ({
      companyId: f.companyId, actorType: "agent", actorId: f.agentId, agentId: f.agentId,
      action: "mcp.tool_called", entityType: "mcp_connection", entityId: f.principal.grant.id,
    })));
    const inputs = [
      { title: "Inventory A", requestId: randomUUID() },
      { title: "Inventory B", requestId: randomUUID() },
    ];
    const responses = await Promise.all(inputs.map(input => send(app, f.token, "paperclip_grok_create_task", input)));
    const receipts = responses.map(response => {
      expect(response.status).toBe(200);
      return response.body.result.structuredContent;
    });
    expect(receipts.map(receipt => receipt.outcome).sort()).toEqual(["completed", "rejected"]);
    expect(receipts.find(receipt => receipt.outcome === "rejected")).toMatchObject({ status: 429 });
    const winner = receipts.findIndex(receipt => receipt.outcome === "completed");
    const replay = await direct(app, f.token, "paperclip_grok_create_task", inputs[winner]!);
    expect(replay).toEqual(receipts[winner].result);
    expect(await db.select({ id: issues.id, title: issues.title }).from(issues).where(eq(issues.companyId, f.companyId))).toEqual([
      { id: replay.task.id, title: inputs[winner]!.title },
    ]);
  });

  it.each(directProviders)("$provider rechecks checkout ownership and approvals under the lock for direct metadata edits", async ({ provider, prefix }) => {
    const f = await fixture(provider);
    const app = makeApp();
    const [peer] = await db.insert(agents).values({ companyId: f.companyId, name: "Peer", role: "engineer" }).returning({ id: agents.id });
    const [task] = await db.insert(issues).values({ companyId: f.companyId, title: "Original title", status: "todo" }).returning();
    const taskId = task!.id;
    const edit = { taskId, title: "Edited title", description: "Edited description", priority: "high" };
    const updateTask = (fields: Record<string, unknown> = edit) =>
      send(app, f.token, `${prefix}_update_task`, { requestId: randomUUID(), ...fields });

    const checkedOutResponse = await raceTaskUpdate(taskId, updateTask, async tx => {
      const [run] = await tx.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: peer!.id,
        issueId: taskId, nativeIssueId: taskId, status: "running", invocationSource: "assignment",
      }).returning({ id: heartbeatRuns.id });
      await tx.update(issues).set({ status: "in_progress", assigneeAgentId: peer!.id,
        checkoutRunId: run!.id, executionRunId: run!.id }).where(eq(issues.id, taskId));
    });
    expect(checkedOutResponse.body.result.structuredContent).toMatchObject({ outcome: "rejected", status: 409, code: "MCP_ACTIVE_EXECUTION" });
    const [checkedOut] = await db.select().from(issues).where(eq(issues.id, taskId));
    expect(checkedOut).toMatchObject({ title: task!.title, description: task!.description, priority: task!.priority });

    await db.update(agents).set({ reportsTo: f.agentId }).where(eq(agents.id, peer!.id));
    expect((await updateTask()).body.result.structuredContent).toMatchObject({ outcome: "completed" });
    const [managed] = await db.select().from(issues).where(eq(issues.id, taskId));
    expect(managed).toMatchObject({ title: edit.title, description: edit.description, priority: edit.priority,
      checkoutRunId: checkedOut!.checkoutRunId, executionRunId: checkedOut!.executionRunId });

    const [approval] = await db.insert(approvals).values({ companyId: f.companyId, type: "approve_ceo_strategy", payload: {} }).returning();
    await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: taskId, approvalId: approval!.id });
    expect((await updateTask({ taskId, priority: "low" })).body.result.structuredContent).toMatchObject({
      outcome: "rejected", status: 403, code: "MCP_REVIEW_REQUIRED",
    });
    const [afterApproval] = await db.select().from(issues).where(eq(issues.id, taskId));
    expect(afterApproval).toMatchObject({ priority: "high", executionRunId: checkedOut!.executionRunId });
  });

  it.each(directProviders)("$provider keeps managed admission fenced while a durable direct write reservation is pending", async ({ provider, prefix }) => {
    const f = await fixture(provider);
    const run = await queueManagedRun(f);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const app = makeApp(dispatch => async (principal, method, path, body) => {
      if (method === "POST" && path === `/companies/${f.companyId}/issues`) {
        entered.resolve();
        await release.promise;
        const result = await dispatch(principal, method, path, body);
        dispatched.resolve();
        await finish.promise;
        return result;
      }
      return dispatch(principal, method, path, body);
    });
    const admission = guardedAdmissionChecks(run);
    for (const check of admission) await expect(check()).resolves.toBeUndefined();
    const queuedSignals = new Set<string>();
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.queuedRunDispatch, (event, hints) => {
      if (event === "settled") for (const hint of hints ?? []) queuedSignals.add(hint);
    });
    try {
      const signal = JSON.stringify({ companyId: f.companyId });
      await db.transaction(tx => notifyQueuedRunDispatch(tx, { companyId: f.companyId, agentId: f.agentId }));
      expect(queuedSignals.has(signal)).toBe(true);
      const input = { title: "Finish before managed admission", requestId: randomUUID() };
      const scope = and(eq(mcpMutationReceipts.companyId, f.companyId), eq(mcpMutationReceipts.requestId, input.requestId));
      const write = direct(app, f.token, `${prefix}_create_task`, input);
      const earlyResult = write.then(() => { throw new Error("Write finished before reaching the dispatch barrier"); });
      try {
        await Promise.race([entered.promise, earlyResult]);
        expect(await db.select().from(mcpMutationReceipts).where(scope)).toMatchObject([{ grantId: f.principal.grant.id, status: "reserved" }]);
        expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, f.companyId))).toEqual([]);
        for (const check of admission) await expect(check()).rejects.toMatchObject({ status: 409 });
        release.resolve();
        await Promise.race([dispatched.promise, earlyResult]);
        queuedSignals.clear();
      } finally {
        release.resolve();
        finish.resolve();
        await write;
      }
      expect(queuedSignals.has(signal)).toBe(true);
    } finally {
      unsubscribe();
    }
    for (const check of admission) await expect(check()).resolves.toBeUndefined();
    expect(await db.select({ title: issues.title }).from(issues).where(eq(issues.companyId, f.companyId))).toEqual([
      { title: "Finish before managed admission" },
    ]);
  });

  it("rejects a delayed direct write after its durable reservation expires", async () => {
    const f = await fixture();
    const admission = guardedAdmissionChecks(await queueManagedRun(f));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const app = makeApp(dispatch => async (principal, method, path, body) => {
      if (method === "POST" && path === `/companies/${f.companyId}/issues`) {
        entered.resolve();
        await release.promise;
      }
      return dispatch(principal, method, path, body);
    });
    const input = { title: "Expired direct task", requestId: randomUUID() };
    const write = send(app, f.token, "paperclip_grok_create_task", input).then(response => response);
    try {
      await Promise.race([entered.promise, write.then(() => { throw new Error("Write finished before reaching the dispatch barrier"); })]);
      for (const check of admission) await expect(check()).rejects.toMatchObject({ status: 409 });
      const [aged] = await db.update(mcpMutationReceipts).set({ createdAt: sql`statement_timestamp() - interval '1 hour'` }).where(and(
        eq(mcpMutationReceipts.companyId, f.companyId), eq(mcpMutationReceipts.grantId, f.principal.grant.id),
        eq(mcpMutationReceipts.requestId, input.requestId),
      )).returning({ status: mcpMutationReceipts.status });
      expect(aged).toEqual({ status: "reserved" });
      for (const check of admission) await expect(check()).resolves.toBeUndefined();
    } finally {
      release.resolve();
      await write;
    }
    const response = await write;
    expect(response.status).toBe(200);
    expect(response.body.result.isError).toBe(true);
    expect(["rejected", "unknown"]).toContain(response.body.result.structuredContent?.outcome);
    expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, f.companyId))).toEqual([]);
  });

  it("keeps managed admissions fenced by an aged reservation locked by a task transaction", async () => {
    const f = await fixture();
    const [reservation] = await db.insert(mcpMutationReceipts).values({
      companyId: f.companyId, userId: f.userId, grantId: f.principal.grant.id,
      operation: `paperclip_grok_create_task:${f.agentId}`, requestId: randomUUID(),
      argumentsHash: "test", createdAt: sql`statement_timestamp() - interval '1 hour'`,
    }).returning({ id: mcpMutationReceipts.id });
    const admission = guardedAdmissionChecks(await queueManagedRun(f));
    for (const check of admission) await expect(check()).resolves.toBeUndefined();
    await db.transaction(async tx => {
      const held = await tx.select({ id: mcpMutationReceipts.id }).from(mcpMutationReceipts).where(and(
        eq(mcpMutationReceipts.companyId, f.companyId), eq(mcpMutationReceipts.id, reservation!.id),
      )).for("update");
      expect(held).toEqual([reservation]);
      for (const check of admission) await expect(check()).rejects.toMatchObject({ status: 409 });
    });
    for (const check of admission) await expect(check()).resolves.toBeUndefined();
  });

  it.each(directProviders)("$provider replays an exact legacy receipt during a managed assignment and denies a fresh write or a private receipt", async ({ provider, prefix }) => {
    const f = await fixture(provider, "member");
    const app = makeApp();
    const original = { requestId: "51Ee9202-F3CB-4775-AA3d-18AE29F0D60B", title: "Created before managed work" };
    const result = await direct(app, f.token, `${prefix}_create_task`, original);
    const legacyHash = createHash("sha256").update(stable({ ...original, companyId: f.companyId })).digest("hex");
    const changed = await db.update(mcpMutationReceipts).set({ argumentsHash: legacyHash }).where(and(
      eq(mcpMutationReceipts.companyId, f.companyId), eq(mcpMutationReceipts.requestId, original.requestId),
    )).returning({ id: mcpMutationReceipts.id });
    expect(changed).toHaveLength(1);
    await offerManagedWork(f);
    expect(await direct(app, f.token, `${prefix}_create_task`, original)).toEqual(result);
    const fresh = await send(app, f.token, `${prefix}_create_task`, { requestId: randomUUID(), title: "Must stay fenced" });
    expect(fresh.body.result.isError).toBe(true);
    const privateOwnerId = await addPerson(f.companyId);
    const taskId = result.task.id as string;
    await db.update(issues).set({ visibility: "private", privacyRootIssueId: taskId, responsibleUserId: privateOwnerId, createdByUserId: privateOwnerId })
      .where(eq(issues.id, taskId));
    const hiddenReplay = await send(app, f.token, `${prefix}_create_task`, original);
    expect(hiddenReplay.body.result.isError).toBe(true);
    expect(JSON.stringify(hiddenReplay.body.result)).not.toContain(taskId);
    expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, f.companyId))).toEqual([{ id: taskId }]);
  });

  it("denies Duet intake into unreadable projects before creating a task or run", async () => {
    const f = await fixture("claude_duet", "member");
    const ownerId = await addPerson(f.companyId);
    const [foreignCompany] = await db.insert(companies).values({ name: "Other team", issuePrefix: uniqueIssuePrefix("OT") }).returning();
    const targets = await db.insert(projects).values([
      { companyId: f.companyId, name: "Private", visibility: "private", privacyOwnerUserId: ownerId },
      { companyId: foreignCompany!.id, name: "Other company" },
    ]).returning();
    for (const { id } of targets) {
      await expect(f.broker.requestTurn(f.principal, "Draft an update", randomUUID(), id))
        .rejects.toThrow("Project not found");
    }
    expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, f.companyId))).toEqual([]);
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId))).toEqual([]);
  });

  it("rejects cross-company and private tasks, caller-selected authorities and resources, and stale bindings", async () => {
    const f = await fixture("grok_bot", "member");
    const other = await fixture();
    const privateOwnerId = await addPerson(f.companyId);
    const [foreign, hidden] = await db.insert(issues).values([
      { companyId: other.companyId, title: "Foreign secret", identifier: "FOREIGN-982" },
      { companyId: f.companyId, title: "Private secret", visibility: "private", assigneeAgentId: f.agentId, createdByUserId: privateOwnerId, responsibleUserId: privateOwnerId },
    ]).returning();
    await db.update(issues).set({ privacyRootIssueId: hidden!.id }).where(eq(issues.id, hidden!.id));
    const app = makeApp();
    for (const taskId of [foreign!.id, foreign!.identifier, hidden!.id]) {
      const response = await send(app, f.token, "paperclip_grok_get_task", { taskId });
      expect(response.body.result.isError).toBe(true);
      expect(JSON.stringify(response.body)).not.toMatch(/Foreign secret|Private secret/);
    }
    const search = await direct(app, f.token, "paperclip_grok_search_tasks", { query: "secret" });
    expect(search.tasks).toEqual([]);
    const deniedComment = await send(app, f.token, "paperclip_grok_comment_task", { taskId: hidden!.id, body: "Unauthorized", requestId: randomUUID() });
    expect(deniedComment.body.result.isError).toBe(true);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, hidden!.id))).toHaveLength(0);
    for (const args of [
      { companyId: other.companyId }, { assignmentId: randomUUID() }, { actor: { type: "board", userId: f.userId } }, { path: "/agents" },
    ]) {
      const response = await send(app, f.token, "paperclip_grok_create_task", { title: "Disallowed task", requestId: randomUUID(), ...args });
      expect(response.body.result).toMatchObject({ isError: true, structuredContent: { phase: "validation" } });
    }
    const valid = { title: "Authority check", requestId: randomUUID() };
    const config = { provider: "grok_bot", allowUnmeteredProvider: true, externalBindingId: f.bindingId };
    await db.update(agents).set({ adapterConfig: { ...config, externalBindingId: other.bindingId } }).where(eq(agents.id, f.agentId));
    const wrongBinding = await send(app, f.token, "paperclip_grok_create_task", valid);
    expect(wrongBinding.status === 401 || wrongBinding.body.result?.isError === true).toBe(true);
    await db.update(agents).set({ adapterConfig: config }).where(eq(agents.id, f.agentId));
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    const paused = await send(app, f.token, "paperclip_grok_create_task", valid);
    expect(paused.status === 401 || paused.body.result?.isError === true).toBe(true);
    await db.update(agents).set({ status: "active" }).where(eq(agents.id, f.agentId));
    await direct(app, f.token, "paperclip_grok_create_task", valid);

    await f.broker.revoke(f.companyId, f.agentId, f.userId, undefined, f.bindingId);
    const revoked = await send(app, f.token, "paperclip_grok_create_task", valid);
    expect(revoked.status).toBe(401);
    const titles = (await db.select({ title: issues.title }).from(issues).where(eq(issues.companyId, f.companyId))).map(row => row.title);
    expect(titles.sort()).toEqual(["Authority check", "Private secret"]);
  });

  it.each(directProviders)("$provider answers independent questions during a live ordinary assignment without starting work or borrowing its identity", async ({ provider, prefix, driver }) => {
    const f = await fixture(provider);
    const { run, offer } = await offerManagedWork(f);
    const [work, lookup] = await db.insert(issues).values([
      { companyId: f.companyId, title: "Current work", assigneeAgentId: f.agentId, executionRunId: run.id },
      { companyId: f.companyId, title: "Parallel lookup", identifier: `${f.issuePrefix}-91`, status: "done" },
    ]).returning();
    await db.update(heartbeatRuns).set({
      status: "running", runtimeMode: "native", driverKind: driver, nativePhase: "running",
      nativeIssueId: work!.id, nativeSessionId: offer.normalizedSessionId,
    }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({
      runId: run.id, companyId: f.companyId, issueId: work!.id, phase: "running",
      controllerGeneration: offer.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    const app = makeApp(dispatch => async (principal, method, path, body) => {
      expect(principal.actor).toMatchObject({ type: "agent", agentId: f.agentId, authorizingUserId: f.userId });
      expect(principal.actor.runId).toBeUndefined();
      expect(method).toBe("GET");
      return dispatch(principal, method, path, body);
    });
    const read = { taskId: lookup!.identifier };
    const get = () => direct(app, f.token, `${prefix}_get_task`, read);
    const denied = async () => expect((await send(app, f.token, `${prefix}_get_task`, read)).body.result.isError).toBe(true);
    const projection = { tools: [{ operationId: "get_task" }, { operationId: "search_tasks" }] };
    await db.update(dotRunnerAssignments).set({ projection }).where(eq(dotRunnerAssignments.id, offer.id));
    expect((await get()).task).toMatchObject({ id: lookup!.id, status: "done" });
    await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: new Date() }).where(eq(dotRunnerAssignments.id, offer.id));
    const [burst, search, write] = await Promise.all([
      Promise.all(Array.from({ length: 8 }, (_, i) =>
        direct(app, f.token, `${prefix}_get_task`, { ...read, commentLimit: i + 1 }))),
      direct(app, f.token, `${prefix}_search_tasks`, { query: "Parallel lookup" }),
      send(app, f.token, `${prefix}_comment_task`, { taskId: lookup!.id, body: "Forbidden", requestId: randomUUID() }),
    ]);
    for (const result of burst) expect(result.task).toMatchObject({ id: lookup!.id, status: "done" });
    expect(search.tasks).toMatchObject([{ id: lookup!.id }]);
    expect(write.body.result.isError).toBe(true);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, lookup!.id))).toHaveLength(0);
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId))).toEqual([{ id: run.id }]);
    await db.update(issues).set({ reviewPolicy: "human_only" }).where(eq(issues.id, work!.id));
    await denied();
    await db.update(issues).set({ reviewPolicy: null }).where(eq(issues.id, work!.id));
    await db.update(heartbeatRuns).set({ contextSnapshot: { executionPolicy: {
      trustPreset: "low_trust_review",
      authorizationPolicy: { trustBoundary: { mode: "low_trust_review", projectIds: [randomUUID()] } },
    } } }).where(eq(heartbeatRuns.id, run.id));
    await denied();
    await db.update(heartbeatRuns).set({ contextSnapshot: {} }).where(eq(heartbeatRuns.id, run.id));
    await get();
    await db.update(dotRunnerAssignments).set({ projection: {} }).where(eq(dotRunnerAssignments.id, offer.id));
    await denied();
    await db.update(dotRunnerAssignments).set({ projection, bindingGeneration: offer.bindingGeneration + 1 }).where(eq(dotRunnerAssignments.id, offer.id));
    await denied();
  });

  it("waits for Grok task read-back after a recorded finish and still requires fresh admission", async () => {
    const f = await fixture();
    const { run, offer } = await offerManagedWork(f);
    const [task, unrelated] = await db.insert(issues).values([
      { companyId: f.companyId, title: "Finished work", identifier: `${f.issuePrefix}-91`, status: "done", assigneeAgentId: f.agentId },
      { companyId: f.companyId, title: "Unrelated lookup", status: "done" },
    ]).returning();
    await db.update(heartbeatRuns).set({ status: "running", driverKind: "grok_bot_mcp", runtimeMode: "native",
      nativeIssueId: task!.id, nativeSessionId: offer.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.update(dotRunnerAssignments).set({ status: "settled", acceptedAt: new Date(), settledAt: new Date() })
      .where(eq(dotRunnerAssignments.id, offer.id));
    const app = makeApp();
    const checkTask = (taskId = task!.identifier!) => send(app, f.token, "paperclip_grok_get_task", { taskId });
    const expectBusy = (response: request.Response) => expect(response.body.result).toMatchObject({
      isError: true, content: [{ text: expect.stringContaining("A managed assignment is active.") }],
    });
    expectBusy(await checkTask());
    await db.insert(dotRunnerOperations).values({
      companyId: f.companyId, assignmentId: offer.id, requestId: randomUUID(), digest: "finish", command: { action: "finish" },
      status: "completed", outcome: { status: "completed" },
    });
    expectBusy(await checkTask(unrelated!.id));
    expect((await send(app, f.token, "paperclip_grok_update_task", {
      taskId: task!.id, title: "Forbidden update", requestId: randomUUID(),
    })).body.result.isError).toBe(true);

    const signal = () => publishLiveEvent({ companyId: f.companyId, type: "heartbeat.run.status",
      payload: { agentId: f.agentId, runId: run.id, status: "succeeded" },
    });
    const timer = vi.spyOn(globalThis, "setTimeout");
    const waitForRead = () => vi.waitFor(() => expect(timer.mock.calls.some(([, ms]) => ms === 3_500)).toBe(true), { timeout: 3_000 });
    try {
      const stillRunning = Promise.resolve(checkTask(task!.id));
      await waitForRead();
      signal();
      expect((await stillRunning).body.result).toMatchObject({ isError: true,
        content: [{ text: expect.stringContaining("Its work may still be finalizing.") }],
      });

      timer.mockClear();
      const settling = Promise.resolve(checkTask());
      await waitForRead();
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
      signal();
      expect((await settling).body.result).toMatchObject({ isError: false,
        structuredContent: { outcome: "completed", result: { task: { id: task!.id, title: "Finished work", status: "done" } } },
      });
    } finally {
      timer.mockRestore();
    }
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId))).toEqual([{ id: run.id }]);
  });

  it("fences direct reads and writes during an unresolved offer and its recovery hold", async () => {
    const f = await fixture();
    const app = makeApp();
    const [issue] = await db.insert(issues).values({ companyId: f.companyId, title: "Look up after recovery" }).returning();
    const read = { taskId: issue!.id };
    const write = { title: "Create after recovery", requestId: randomUUID() };
    await direct(app, f.token, "paperclip_grok_get_task", read);

    const { run, offer } = await offerManagedWork(f);
    const blocked = async () => {
      expect((await send(app, f.token, "paperclip_grok_get_task", read)).body.result.isError).toBe(true);
      expect((await send(app, f.token, "paperclip_grok_create_task", write)).body.result.isError).toBe(true);
    };
    await blocked();
    await f.broker.stopGrokWork(f.companyId, f.agentId, f.userId, run.id);
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, offer.id)))[0]?.status).toBe("fenced");
    const routines = grokRoutineService(db);
    expect(await routines.recoveryNeeded(f.companyId, f.agentId)).toBe(true);
    await blocked();
    await routines.recover(f.companyId, f.agentId, f.userId);
    await blocked();
    expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, f.companyId))).toEqual([{ id: issue!.id }]);

    await verifyRoutine(f);
    await direct(app, f.token, "paperclip_grok_get_task", read);
    await direct(app, f.token, "paperclip_grok_create_task", write);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.companyId))).toHaveLength(2);
  });

  it("keeps Dot, Grok, and personal tool discovery and calls isolated", async () => {
    const f = await fixture();
    const dot = await fixture("openai_dot");
    const personal = await connect(personalOAuth, "paperclip:read paperclip:write",
      id => personalOAuth.consent(id, { type: "board", source: "session", userId: f.userId },
        { decision: "approve", companyId: f.companyId, allowWrites: true }));
    const app = makeApp();
    const listNames = async (token: string, path?: string) => {
      const response = await rpc(app, token, "tools/list", {}, path);
      expect(response.status).toBe(200);
      return (response.body.result.tools as { name: string }[]).map(tool => tool.name);
    };
    const dotNames = await listNames(dot.token);
    expect(dotNames).toContain("paperclip_dot_read");
    const dotNamesExpected = grokTools.map(name => name.replace("paperclip_grok_", "paperclip_dot_"));
    expect(dotNames).toEqual(expect.arrayContaining(dotNamesExpected));
    const personalNames = await listNames(personal.token, "/mcp/paperclip");
    expect(personalNames).toContain("paperclip_create_task");
    for (const names of [dotNames, personalNames]) {
      for (const directName of grokTools) expect(names).not.toContain(directName);
    }
    const args = { title: "Rejected crossover", requestId: randomUUID() };
    const rejected = [
      await send(app, dot.token, "paperclip_grok_create_task", args),
      await send(app, f.token, "paperclip_dot_create_task", args),
      await send(app, personal.token, "paperclip_dot_create_task", args, "/mcp/paperclip"),
      await send(app, personal.token, "paperclip_grok_create_task", args, "/mcp/paperclip"),
    ];
    for (const response of rejected) expect(response.body.result.isError).toBe(true);
    expect((await send(app, personal.token, "paperclip_grok_create_task", args)).status).toBe(401);
    expect((await send(app, f.token, "paperclip_create_task", args, "/mcp/paperclip")).status).toBe(401);
    const grokNames = await listNames(f.token);
    expect(grokNames).not.toContain("paperclip_dot_read");
    for (const name of dotNamesExpected) {
      expect(grokNames).not.toContain(name);
      expect(personalNames).not.toContain(name);
    }
    expect(grokNames).not.toContain("paperclip_create_task");
    expect(await db.select().from(issues).where(eq(issues.companyId, f.companyId))).toHaveLength(0);
    expect(await db.select().from(issues).where(eq(issues.companyId, dot.companyId))).toHaveLength(0);
  });

  it("advertises the inline Dot finish only to Dot and preserves the Duet finish schema", async () => {
    const [dot, duet, grok] = await Promise.all([fixture("openai_dot"), fixture("claude_duet"), fixture()]);
    const app = makeApp();
    const list = async (token: string) => {
      const response = await rpc(app, token, "tools/list", {});
      expect(response.status).toBe(200);
      const tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] = response.body.result.tools;
      return new Map(tools.map(tool => [tool.name, tool.inputSchema.properties]));
    };
    const [dotTools, duetTools, grokTools] = await Promise.all([list(dot.token), list(duet.token), list(grok.token)]);
    const replyName = "paperclip_dot_accept_and_reply";
    const report = { report: expect.any(Object), reportRequestId: expect.any(Object) };
    expect(dotTools.get(replyName)).toMatchObject({ ...report, assignmentId: expect.any(Object), requestId: expect.any(Object) });
    expect(dotTools.get("paperclip_dot_accept")).not.toHaveProperty("report");
    expect(dotTools.get("paperclip_dot_finish")).toMatchObject(report);
    expect(duetTools.get("paperclip_duet_finish")).toMatchObject({ result: expect.any(Object) });
    expect(duetTools.get("paperclip_duet_finish")).not.toHaveProperty("report");
    expect([...duetTools.keys(), ...grokTools.keys()].filter(name => name === "paperclip_dot_finish" || name.endsWith("_accept_and_reply"))).toEqual([]);
    for (const token of [duet.token, grok.token]) {
      const ids = { assignmentId: randomUUID(), requestId: randomUUID() };
      for (const name of [replyName, "paperclip_dot_finish"]) expect((await send(app, token, name, ids)).body.result).toMatchObject({ isError: true });
    }
  });
});

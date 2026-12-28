import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
  agentWakeupRequests, chatActions, chatConversations, chatEndpointResources, chatEndpoints,
  heartbeatRuns, issueComments, issues,
} from "@paperclipai/db";
import { executeConnectorTool } from "../../services/connector-runtime.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { createChatChannelHarness } from "./harness.js";
import { describeEmbeddedPostgres, fakeSlackFetch, makeMessage, makeThread, type TestDb } from "./providers.js";

describeEmbeddedPostgres("Slack task-started threads", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });

  it.each(["confirmed", "reconciled", "receipt rollback"])("routes one unaddressed reply across duplicate delivery and restart (%s send)", async (mode) => {
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
    const fixture = await h.seedCompany();
    const configured = await h.configuredSlackEndpoint(fixture, {
      allowUnlinkedPeople: false, linkedBoardUser: true, requireAtMention: true,
    });
    const { endpoint, service, callbacks, wakeup } = configured;
    await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpoint.id));
    await db.insert(chatEndpointResources).values({
      companyId: fixture.companyId, endpointId: endpoint.id, type: "channel",
      providerResourceId: "CROOT", label: "#root", availability: "available", enabled: true,
    });
    const [issue] = await db.insert(issues).values({
      companyId: fixture.companyId, title: "Agent starts the exchange", status: "todo",
      assigneeAgentId: fixture.assignedAgentId, responsibleUserId: "owner-user",
    }).returning();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId,
      status: "running", responsibleUserId: "owner-user", contextSnapshot: { issueId: issue.id },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId, runId, issueId: issue.id,
      responsibleUserId: "owner-user", cause: "instruction",
    });
    const binding = { companyId: fixture.companyId, agentId: fixture.assignedAgentId,
      runId, issueId: issue.id, endpointId: endpoint.id };
    const { executeSlackTool } = await import("../../services/connectors/slack.js");
    const { resolveSlackTaskAuthority } = await import("../../services/connectors/slack-authority.js");
    const authority = await resolveSlackTaskAuthority(db, binding);
    const send = { channel: "CROOT", text: "Please reply here.", idempotencyKey: randomUUID() };
    const fallback = fakeSlackFetch();
    const provider = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/chat.postMessage")) {
        if (mode === "reconciled") throw new Error("Connection lost after Slack accepted the root");
        return Response.json({ ok: true, channel: "CROOT", ts: "7200.1" });
      }
      if (String(input).endsWith("/conversations.history"))
        return Response.json({ ok: true, messages: [{ ts: "7200.1", client_msg_id: send.idempotencyKey,
          user: authority.endpoint.botExternalId }] });
      return fallback(input, init);
    });
    vi.stubGlobal("fetch", provider);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    if (mode === "receipt rollback") {
      await db.execute(sql`create function reject_outbound_receipt() returns trigger language plpgsql as $$
        begin
          if NEW.kind = 'slack_tool_write' and NEW.status = 'processed' then
            raise exception 'Synthetic receipt commit failure';
          end if;
          return NEW;
        end $$`);
      await db.execute(sql`create trigger reject_outbound_receipt before update on chat_actions
        for each row execute function reject_outbound_receipt()`);
      onTestFinished(async () => {
        await db.execute(sql`drop trigger if exists reject_outbound_receipt on chat_actions`);
        await db.execute(sql`drop function if exists reject_outbound_receipt()`);
      });
    }
    if (mode === "confirmed") {
      await expect(executeConnectorTool(db, binding, "slack_post_message", send))
        .resolves.toMatchObject({ status: "completed" });
      await executeConnectorTool(db, binding, "slack_post_message", send);
    } else {
      const sending = executeConnectorTool(db, binding, "slack_post_message", send);
      if (mode === "reconciled")
        await expect(sending).rejects.toMatchObject({ details: { state: "uncertain" } });
      else {
        await expect(sending).rejects.toThrow();
        expect(await db.select().from(chatConversations).where(eq(chatConversations.endpointId, endpoint.id)))
          .toHaveLength(0);
        await db.execute(sql`drop trigger reject_outbound_receipt on chat_actions`);
      }
      const [action] = await db.select().from(chatActions).where(and(
        eq(chatActions.endpointId, endpoint.id),
        eq(chatActions.providerActionId, `slack-tool:${issue.id}:${send.idempotencyKey}`),
      ));
      expect(action.status).toBe("uncertain");
      await expect(executeSlackTool(db, binding, "slack_delivery", { actionId: action.id }, provider as typeof fetch))
        .resolves.toMatchObject({ state: "delivered", receipt: { reconciled: true } });
      await executeSlackTool(db, binding, "slack_delivery", { actionId: action.id }, provider as typeof fetch);
    }
    expect(provider.mock.calls.filter(([url]) => String(url).endsWith("/chat.postMessage"))).toHaveLength(1);

    const thread = makeThread({ channelId: "slack:CROOT", id: "slack:CROOT:7200.1", name: "root" });
    const reply = { endpointId: endpoint.id, thread: thread.thread,
      message: makeMessage({ id: "7200.2", text: "Proceed with this task.", userId: "UBOARD" }),
      trigger: "subscribed_message" as const };
    await h.deliverMessage({ callbacks, ...reply });
    await h.deliverMessage({ callbacks, ...reply });
    const comments = () => db.select().from(issueComments).where(eq(issueComments.issueId, issue.id));
    expect(await comments()).toHaveLength(1);
    expect(wakeup).toHaveBeenCalledTimes(1);
    const conversations = () => db.select().from(chatConversations).where(and(
      eq(chatConversations.endpointId, endpoint.id), eq(chatConversations.externalThreadId, thread.thread.id),
    ));
    expect(await conversations()).toMatchObject([{
      issueId: issue.id, externalConversationId: "slack:CROOT", externalThreadId: "slack:CROOT:7200.1",
    }]);
    await service.shutdown();
    const restarted = h.createService();
    await restarted.service.handleWebhook(endpoint.publicId, "slack", h.signedSlackWebhookRequest({
      url: "https://paperclip.example/slack", contentType: "application/json",
      body: JSON.stringify({ type: "event_callback", team_id: "T-PAPERCLIP",
        event_id: randomUUID(), event: { type: "message", channel: "CROOT", ts: "7200.2", thread_ts: "7200.1", user: "UBOARD", text: "Proceed with this task." } }),
    }));
    const restoredCallbacks = restarted.runtime.configurations.get(endpoint.id)!.callbacks;
    await h.deliverMessage({ callbacks: restoredCallbacks, ...reply });
    await restarted.service.processPendingDeliveries();
    expect(await comments()).toHaveLength(1);
    expect(await conversations()).toHaveLength(1);
    expect(restarted.wakeup).not.toHaveBeenCalled();
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId)))
      .toHaveLength(1);
    if (mode === "confirmed") {
      await restarted.service.shutdown();
      // Reuse the linked-thread restart control: a new Node worker opens the
      // same isolated PostgreSQL database and synthetic secrets directory.
      const options = db.$client.options;
      const databaseUrl = new URL("postgresql://localhost");
      databaseUrl.hostname = options.host[0];
      databaseUrl.port = String(options.port[0]);
      databaseUrl.username = options.user;
      const password: unknown = options.pass;
      if (typeof password !== "string") throw new Error("The isolated restart fixture requires a static test database password");
      databaseUrl.password = password;
      databaseUrl.pathname = `/${options.database}`;
      const child = await promisify(execFile)(process.execPath, [
        fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json"))), "run", "--config",
        "vitest.slack-outbound-restart.config.ts",
      ], {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)),
        timeout: 180_000, maxBuffer: 1024 * 1024,
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG,
          TMPDIR: process.env.TMPDIR, NODE_ENV: "test",
          PAPERCLIP_SLACK_RESTART_DATABASE_URL: databaseUrl.toString(),
          PAPERCLIP_SLACK_RESTART_KEY_FILE: process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE,
          PAPERCLIP_SLACK_RESTART_ENDPOINT_ID: endpoint.id,
          PAPERCLIP_SLACK_RESTART_ENDPOINT_PUBLIC_ID: endpoint.publicId,
          PAPERCLIP_SLACK_RESTART_ISSUE_ID: issue.id,
          PAPERCLIP_SLACK_RESTART_COMPANY_ID: fixture.companyId,
        },
      });
      expect(child.stdout).toContain("1 passed");
    }
  }, 240_000);
});

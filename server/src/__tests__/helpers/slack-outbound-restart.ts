// Fresh-process duplicate control. Started only by the outbound-thread suite.
import { afterAll, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agentWakeupRequests, closeRegisteredClients, createDb, issueComments } from "@paperclipai/db";
import { chatChannelService } from "../../services/chat-channels.js";
import type { ChatSdkRuntime } from "../../services/chat-sdk-runtime.js";
import { FakeChatSdkRuntime, fakeSlackFetch, makeMessage, makeThread } from "../chat-channels/providers.js";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing isolated restart fixture field ${name}`);
  return value;
};
process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = required("PAPERCLIP_SLACK_RESTART_KEY_FILE");
const db = createDb(required("PAPERCLIP_SLACK_RESTART_DATABASE_URL"));
const runtime = new FakeChatSdkRuntime();
const wakeup = vi.fn(async () => ({ accepted: true }));
const service = chatChannelService(db, {
  fetch: fakeSlackFetch() as typeof fetch,
  heartbeat: { wakeup, cancelRun: vi.fn(async () => ({ status: "cancelled" })) },
  publicBaseUrl: "https://paperclip.example", runtime: runtime as unknown as ChatSdkRuntime,
});
afterAll(async () => {
  await service.shutdown();
  await closeRegisteredClients(required("PAPERCLIP_SLACK_RESTART_DATABASE_URL"));
});

it("retains one task comment and wake in a fresh Node process", async () => {
  const endpointId = required("PAPERCLIP_SLACK_RESTART_ENDPOINT_ID");
  const issueId = required("PAPERCLIP_SLACK_RESTART_ISSUE_ID");
  const companyId = required("PAPERCLIP_SLACK_RESTART_COMPANY_ID");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type: "event_callback", team_id: "T-PAPERCLIP",
    event_id: randomUUID(), event: { type: "message", channel: "CROOT", ts: "7200.2", thread_ts: "7200.1", user: "UBOARD", text: "Proceed with this task." } });
  const signature = createHmac("sha256", "test-signing-secret").update(`v0:${timestamp}:${body}`).digest("hex");
  await service.handleWebhook(required("PAPERCLIP_SLACK_RESTART_ENDPOINT_PUBLIC_ID"), "slack", new Request("https://paperclip.example/slack", {
    method: "POST", body, headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${signature}` },
  }));
  const callbacks = runtime.configurations.get(endpointId)!.callbacks;
  const thread = makeThread({ channelId: "slack:CROOT", id: "slack:CROOT:7200.1", name: "root" });
  const duplicate = { endpointId, provider: "slack" as const, thread: thread.thread,
    message: makeMessage({ id: "7200.2", text: "Proceed with this task.", userId: "UBOARD" }),
    trigger: "subscribed_message" as const };
  await Promise.all([callbacks.onMessage(duplicate), callbacks.onMessage(duplicate)]);
  await service.processPendingDeliveries();
  expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(1);
  expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId))).toHaveLength(1);
  expect(wakeup).not.toHaveBeenCalled();
});

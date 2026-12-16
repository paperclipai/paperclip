import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import { chatDeliveries, chatEndpointResources } from "@paperclipai/db";
import type { ChatThreadReplyMode } from "@paperclipai/shared";
import { createChatChannelHarness } from "./harness.js";
import { type TestDb, describeEmbeddedPostgres, makeMessage, makeThread } from "./providers.js";

describeEmbeddedPostgres("chat channels: slack thread reply modes", () => {
  const harness = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = harness.db; });

  async function openSlackThread(options: { threadReplyMode?: ChatThreadReplyMode; isDM?: boolean }) {
    const fixture = await harness.seedCompany();
    const { callbacks, endpoint, service, wakeup } = await harness.configuredSlackEndpoint(fixture);
    if (options.threadReplyMode) await service.update(endpoint.id, { threadReplyMode: options.threadReplyMode });
    const isDM = options.isDM ?? false;
    const channelId = isDM ? "D-SHARED" : "C-SHARED";
    const thread = makeThread({ channelId, id: `slack:${channelId}:1800000000.000100`, isDM });
    const send = async (input: { sequence: number; userId: string; mentioned?: boolean }) => {
      const mentioned = input.mentioned ?? false;
      const wakeupsBefore = wakeup.mock.calls.length;
      await harness.deliverMessage({
        callbacks,
        endpointId: endpoint.id,
        thread: thread.thread,
        message: makeMessage({
          id: `1800000000.000${input.sequence}00`,
          text: mentioned ? "@maya please check" : "Private side discussion",
          mentioned,
          userId: input.userId,
        }),
        trigger: isDM ? "direct_message" : mentioned ? "mention" : "subscribed_message",
      });
      return wakeup.mock.calls.length - wakeupsBefore;
    };
    const setChannelMode = async (threadReplyMode: ChatThreadReplyMode | null) => {
      const [channel] = await db.select().from(chatEndpointResources).where(and(
        eq(chatEndpointResources.endpointId, endpoint.id),
        eq(chatEndpointResources.providerResourceId, channelId),
      ));
      const resources = await service.replaceResources(endpoint.id, [{ id: channel.id, threadReplyMode }]);
      return resources.find((resource) => resource.id === channel.id);
    };
    return { endpoint, send, service, setChannelMode, fixture };
  }

  it("requires a mention from everyone after a second person writes in the thread", async () => {
    const { endpoint, send } = await openSlackThread({ threadReplyMode: "until_second_person" });
    expect(await send({ sequence: 1, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 2, userId: "U-FIRST" })).toBe(1);
    expect(await send({ sequence: 3, userId: "U-SECOND" })).toBe(0);
    expect(await send({ sequence: 4, userId: "U-FIRST" })).toBe(0);
    expect(await send({ sequence: 5, userId: "U-SECOND", mentioned: true })).toBe(1);
    expect(await send({ sequence: 6, userId: "U-FIRST", mentioned: true })).toBe(1);

    const deliveries = await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, endpoint.id));
    const filtered = deliveries.filter((delivery) => delivery.state === "filtered");
    expect(filtered).toHaveLength(2);
    for (const delivery of filtered) {
      expect(delivery.redactedError).toBe("Message did not @mention the bot");
      expect(JSON.stringify(delivery.normalizedEvent)).not.toContain("Private side discussion");
    }
  });

  it("counts a person who wrote before the first mention", async () => {
    const { send } = await openSlackThread({ threadReplyMode: "until_second_person" });
    expect(await send({ sequence: 1, userId: "U-SECOND" })).toBe(0);
    expect(await send({ sequence: 2, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 3, userId: "U-FIRST" })).toBe(0);
  });

  it("does not count the same person's own unmentioned root message", async () => {
    const { send } = await openSlackThread({ threadReplyMode: "until_second_person" });
    expect(await send({ sequence: 1, userId: "U-FIRST" })).toBe(0);
    expect(await send({ sequence: 2, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 3, userId: "U-FIRST" })).toBe(1);
  });

  it("ignores a later message from another person when an earlier message arrives late", async () => {
    const { send } = await openSlackThread({ threadReplyMode: "until_second_person" });
    expect(await send({ sequence: 1, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 3, userId: "U-SECOND" })).toBe(0);
    expect(await send({ sequence: 2, userId: "U-FIRST" })).toBe(1);
  });

  it("answers only mentions when the connection requires them for each reply", async () => {
    const { send } = await openSlackThread({ threadReplyMode: "mentions_only" });
    expect(await send({ sequence: 1, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 2, userId: "U-FIRST" })).toBe(0);
    expect(await send({ sequence: 3, userId: "U-FIRST", mentioned: true })).toBe(1);
  });

  it("answers every reply by default and in direct messages", async () => {
    for (const options of [{}, { threadReplyMode: "mentions_only" as const, isDM: true }]) {
      const { send } = await openSlackThread(options);
      expect(await send({ sequence: 1, userId: "U-FIRST", mentioned: true })).toBe(1);
      expect(await send({ sequence: 2, userId: "U-SECOND" })).toBe(1);
      expect(await send({ sequence: 3, userId: "U-FIRST" })).toBe(1);
    }
  });

  it("lets a channel override the connection setting and return to it", async () => {
    const { send, setChannelMode } = await openSlackThread({ threadReplyMode: "mentions_only" });
    expect(await send({ sequence: 1, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await setChannelMode("every_reply")).toMatchObject({ enabled: true, threadReplyMode: "every_reply" });
    expect(await send({ sequence: 2, userId: "U-FIRST" })).toBe(1);
    expect(await setChannelMode(null)).toMatchObject({ enabled: true, threadReplyMode: null });
    expect(await send({ sequence: 3, userId: "U-FIRST" })).toBe(0);
  });

  it("rejects the setting for other providers", async () => {
    const { fixture, service } = await openSlackThread({});
    const other = await service.create(fixture.companyId, { provider: "github", assignedAgentId: fixture.assignedAgentId });
    await expect(service.update(other.id, { threadReplyMode: "mentions_only" })).rejects.toMatchObject({ status: 422 });
  });
});

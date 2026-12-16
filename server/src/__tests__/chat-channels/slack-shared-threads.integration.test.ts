import { eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import { chatDeliveries } from "@paperclipai/db";
import { createChatChannelHarness } from "./harness.js";
import { type TestDb, describeEmbeddedPostgres, makeMessage, makeThread } from "./providers.js";

describeEmbeddedPostgres("chat channels: slack shared threads", () => {
  const harness = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = harness.db; });

  async function openSlackThread(options: { requireAtMention: boolean; isDM?: boolean }) {
    const fixture = await harness.seedCompany();
    const { callbacks, endpoint, wakeup } = await harness.configuredSlackEndpoint(fixture, {
      requireAtMention: options.requireAtMention,
    });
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
    return { endpoint, send };
  }

  it("requires a mention from everyone after a second person writes in the thread", async () => {
    const { endpoint, send } = await openSlackThread({ requireAtMention: true });
    expect(await send({ sequence: 1, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 2, userId: "U-FIRST" })).toBe(1);
    expect(await send({ sequence: 3, userId: "U-SECOND" })).toBe(0);
    expect(await send({ sequence: 4, userId: "U-FIRST" })).toBe(0);
    expect(await send({ sequence: 5, userId: "U-SECOND", mentioned: true })).toBe(1);
    expect(await send({ sequence: 6, userId: "U-FIRST", mentioned: true })).toBe(1);

    const filtered = await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, endpoint.id))
      .then((deliveries) => deliveries.filter((delivery) => delivery.state === "filtered"));
    expect(filtered).toHaveLength(2);
    for (const delivery of filtered) {
      expect(delivery.redactedError).toBe("Message did not @mention the bot");
      expect(JSON.stringify(delivery.normalizedEvent)).not.toContain("Private side discussion");
    }
  });

  it("counts a person who wrote before the first mention", async () => {
    const { send } = await openSlackThread({ requireAtMention: true });
    expect(await send({ sequence: 1, userId: "U-SECOND" })).toBe(0);
    expect(await send({ sequence: 2, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 3, userId: "U-FIRST" })).toBe(0);
  });

  it("does not count the same person's own unmentioned root message", async () => {
    const { send } = await openSlackThread({ requireAtMention: true });
    expect(await send({ sequence: 1, userId: "U-FIRST" })).toBe(0);
    expect(await send({ sequence: 2, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 3, userId: "U-FIRST" })).toBe(1);
  });

  it("ignores a later message from another person when an earlier message arrives late", async () => {
    const { send } = await openSlackThread({ requireAtMention: true });
    expect(await send({ sequence: 1, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 3, userId: "U-SECOND" })).toBe(0);
    expect(await send({ sequence: 2, userId: "U-FIRST" })).toBe(1);
  });

  it.each([
    { requireAtMention: false, isDM: false },
    { requireAtMention: true, isDM: true },
  ])("keeps answering every reply (requireAtMention=$requireAtMention, DM=$isDM)", async (options) => {
    const { send } = await openSlackThread(options);
    expect(await send({ sequence: 1, userId: "U-FIRST", mentioned: true })).toBe(1);
    expect(await send({ sequence: 2, userId: "U-SECOND" })).toBe(1);
    expect(await send({ sequence: 3, userId: "U-FIRST" })).toBe(1);
  });
});

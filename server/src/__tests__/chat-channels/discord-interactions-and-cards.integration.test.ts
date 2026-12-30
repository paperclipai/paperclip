import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, vi } from "vitest";
import { encodeDiscordCustomId } from "@chat-adapter/discord";
import {
  authUsers,
  chatActions,
  chatExternalPrincipals,
  chatPublications,
  companyMemberships,
  heartbeatRuns,
  issueThreadInteractions,
} from "@paperclipai/db";
import type { Message } from "chat";
import {
  DISCORD_MAX_EMBED_DESCRIPTION_CHARS,
  DISCORD_OVERSIZED_CARD_NOTICE,
  discordMultiSelectControlActionId,
  type DiscordButtonComponent,
  type DiscordCardWirePayload,
  type DiscordStringSelectComponent,
} from "../../services/chat-channels/discord/cards.js";
import { createChatSdkEndpointRuntime } from "../../services/chat-sdk-runtime.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { createChatSdkStatePersistence } from "../../services/chat-channels/sdk-state.js";
import {
  type TestDb,
  describeEmbeddedPostgres,
  makeMessage,
  makeThread,
} from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

describeEmbeddedPostgres("chat channels: discord Q01-Q11 interactions and cards", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => {
    db = h.db;
  });

  async function setupDiscordConversation() {
    const previousPublicUrl = process.env.PAPERCLIP_PUBLIC_URL;
    process.env.PAPERCLIP_PUBLIC_URL = "https://paperclip.example";
    const fixture = await h.seedCompany();
    let continuationWakeCount = 0;
    const { callbacks, endpoint, runtime, service } =
      await h.configuredDiscordEndpoint(fixture, {
        publicBaseUrl: "https://paperclip.example.com",
        wakeup: async (agentId, options) => {
          if (
            typeof options.contextSnapshot?.interactionId === "string" ||
            options.reason?.includes("interaction")
          ) {
            continuationWakeCount += 1;
          }
          const runId = randomUUID();
          const [created] = await db
            .insert(heartbeatRuns)
            .values({
              id: runId,
              companyId: fixture.companyId,
              agentId,
              status: "succeeded",
              contextSnapshot: options.contextSnapshot,
            })
            .onConflictDoNothing()
            .returning();
          return created;
        },
      });

    const guildId = "1457808928258658549";
    const channelId = "333333333333333340";
    const rootMessageId = `5555555555555${Math.floor(10000 + Math.random() * 89999)}`;
    const externalUserId = `4444444444444${Math.floor(10000 + Math.random() * 89999)}`;
    const threadId = `discord:${guildId}:${channelId}:${rootMessageId}`;

    await h.deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "discord",
      thread: makeThread({
        channelId,
        id: threadId,
        name: "discord-q01-q11",
      }).thread,
      message: makeMessage({
        id: rootMessageId,
        text: "@maya start q01-q11 check",
        mentioned: true,
        userId: externalUserId,
      }) as Message,
      trigger: "mention",
    });

    await h.qualifySetupRoundTrip(service, endpoint.id, externalUserId);
    await service.test(endpoint.id);
    const activeEndpoint = await service.get(endpoint.id);
    const [conversation] = await service.listConversations(endpoint.id);
    if (!conversation || !activeEndpoint.providerAccountId) {
      throw new Error("Expected active Discord conversation");
    }

    const linkedUserId = `discord-q-user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: linkedUserId,
      name: "Discord Operator",
      email: `${linkedUserId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId: fixture.companyId,
      principalType: "user",
      principalId: linkedUserId,
      status: "active",
      membershipRole: "operator",
    });
    const principal = await db
      .select()
      .from(chatExternalPrincipals)
      .where(
        and(
          eq(chatExternalPrincipals.companyId, fixture.companyId),
          eq(chatExternalPrincipals.provider, "discord"),
          eq(
            chatExternalPrincipals.providerAccountId,
            activeEndpoint.providerAccountId,
          ),
          eq(chatExternalPrincipals.externalId, externalUserId),
        ),
      )
      .then((rows) => rows[0]);
    if (!principal) throw new Error("Expected Discord principal");
    const intent = await service.createLinkIntent(
      endpoint.id,
      principal.id,
      1_800,
      null,
    );
    const linkToken = new URL(intent.confirmationUrl).searchParams.get("token");
    if (!linkToken) throw new Error("Discord identity token was absent");
    await service.confirmIdentityLink(linkToken, linkedUserId, null);

    const configuration = runtime.configurations.get(endpoint.id)!;
    const applicationId =
      configuration.providerConfig.provider === "discord"
        ? configuration.providerConfig.credentials.applicationId
        : "1457808928258658500";
    const pinned = createChatSdkEndpointRuntime({
      ...configuration,
      callbacks,
      enableDiscordGateway: false,
      logger: "silent",
      persistence: createChatSdkStatePersistence(db),
    });
    await pinned.initialize();

    const parsedAdapter = pinned.getProviderAdapter() as unknown as {
      buildMessagePayload(
        message: unknown,
        options?: { clearContentForCard?: boolean },
      ): {
        payload: DiscordCardWirePayload & { content?: string };
      };
      editMessage(
        threadId: string,
        messageId: string,
        message: unknown,
      ): Promise<{ id: string; threadId: string; raw: Record<string, unknown> }>;
      handleGatewayInteraction(interaction: Record<string, unknown>): Promise<void>;
    };

    const sentPayloads: Array<{
      method: "POST" | "PATCH";
      body: DiscordCardWirePayload & { content?: string };
      messageId: string;
    }> = [];
    const adapterEditSpy = vi
      .spyOn(parsedAdapter, "editMessage")
      .mockImplementation(async (editedThreadId, messageId, editedMessage) => {
        const payload = parsedAdapter.buildMessagePayload(editedMessage, {
          clearContentForCard: true,
        }).payload;
        sentPayloads.push({
          method: "PATCH",
          body: payload,
          messageId,
        });
        return { id: messageId, threadId: editedThreadId, raw: {} };
      });
    const providerRuntime = runtime.endpoints.get(endpoint.id)!;
    const originalThread = providerRuntime.thread.bind(providerRuntime);
    const threadSpy = vi
      .spyOn(providerRuntime, "thread")
      .mockImplementation((id) => {
        const original = originalThread(id);
        return {
          ...original,
          post: async (message: Parameters<typeof original.post>[0]) => {
            const payload = parsedAdapter.buildMessagePayload(message).payload;
            const result = await original.post(message);
            sentPayloads.push({
              method: "POST",
              body: payload,
              messageId: result.id,
            });
            return result;
          },
          adapter: {
            ...original.adapter,
            editMessage: async (
              editedThreadId: string,
              messageId: string,
              editedMessage: unknown,
            ) => {
              const payload = parsedAdapter.buildMessagePayload(editedMessage, {
                clearContentForCard: true,
              }).payload;
              const result = await original.adapter.editMessage(
                editedThreadId,
                messageId,
                editedMessage,
              );
              sentPayloads.push({
                method: "PATCH",
                body: payload,
                messageId,
              });
              return result;
            },
          },
        };
      });

    const gatewayHandle = parsedAdapter.handleGatewayInteraction.bind(parsedAdapter);

    let interactionSnowflake = 800000000000000000n;
    const makeComponentInteraction = (args: {
      customId: string;
      messageId: string;
      componentType?: 2 | 3;
      values?: string[];
    }) => {
      const deferUpdate = vi.fn(async () => undefined);
      const reply = vi.fn(async (_payload: Record<string, unknown>) => undefined);
      const showModal = vi.fn(async (_modal: Record<string, unknown>) => undefined);
      const interaction = {
        id: (++interactionSnowflake).toString(),
        applicationId,
        type: 3,
        version: 1,
        guildId,
        channelId: rootMessageId,
        channel: { id: rootMessageId, type: 11, parentId: channelId },
        user: { id: externalUserId, username: "operator", globalName: "Discord Operator", bot: false },
        message: { id: args.messageId },
        componentType: args.componentType ?? 2,
        customId: args.customId,
        token: "synthetic-interaction-token",
        ...(args.values !== undefined ? { values: args.values } : {}),
        isModalSubmit: () => false,
        isChatInputCommand: () => false,
        isMessageComponent: () => true,
        deferUpdate,
        reply,
        showModal,
      };
      return { interaction, deferUpdate, reply, showModal };
    };

    const makeModalSubmitInteraction = (args: {
      customId: string;
      messageId: string;
      components: Array<Record<string, unknown>>;
    }) => {
      const reply = vi.fn(async (_payload: Record<string, unknown>) => undefined);
      const interaction = {
        id: (++interactionSnowflake).toString(),
        applicationId,
        type: 5,
        version: 1,
        guildId,
        channelId: rootMessageId,
        channel: { id: rootMessageId, type: 11, parentId: channelId },
        user: { id: externalUserId, username: "operator", globalName: "Discord Operator", bot: false },
        message: { id: args.messageId },
        customId: args.customId,
        token: "synthetic-interaction-token",
        components: args.components,
        isModalSubmit: () => true,
        isChatInputCommand: () => false,
        isMessageComponent: () => false,
        reply,
      };
      return { interaction, reply };
    };

    const cleanup = async () => {
      if (previousPublicUrl === undefined) delete process.env.PAPERCLIP_PUBLIC_URL;
      else process.env.PAPERCLIP_PUBLIC_URL = previousPublicUrl;
      adapterEditSpy.mockRestore();
      threadSpy.mockRestore();
      await pinned.shutdown();
    };

    return {
      fixture,
      endpoint,
      conversation,
      service,
      linkedUserId,
      sentPayloads,
      gatewayHandle,
      makeComponentInteraction,
      makeModalSubmitInteraction,
      getContinuationWakeCount: () => continuationWakeCount,
      cleanup,
    };
  }

  it("handles Q02 direct buttons, Q03 inline + paginated StringSelect, and Q04 multi-select with ephemeral bounds notice", async () => {
    const ctx = await setupDiscordConversation();
    try {
      const interactions = issueThreadInteractionService(db);
      const issue = { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId };

      // Q02: short single choice (<= 5 options -> direct buttons on 1 ActionRow)
      const q02 = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            questions: [
              {
                id: "env",
                prompt: "Which environment?",
                selectionMode: "single",
                required: true,
                options: [
                  { id: "staging", label: "Staging", description: "Preview cluster" },
                  { id: "prod", label: "Production", description: "Live cluster" },
                ],
              },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q02Post = ctx.sentPayloads.at(-1)!;
      expect(q02Post.body.embeds[0]?.description).toContain("Preview cluster");
      expect(q02Post.body.components).toHaveLength(1);
      const stagingBtn = q02Post.body.components[0]!.components[0] as DiscordButtonComponent;
      expect(stagingBtn.type).toBe(2);
      if (stagingBtn.style === 5) throw new Error("Expected callback button");

      const q02Click = ctx.makeComponentInteraction({
        customId: stagingBtn.custom_id,
        messageId: q02Post.messageId,
      });
      await ctx.gatewayHandle(q02Click.interaction);
      expect(q02Click.deferUpdate).toHaveBeenCalledTimes(1);
      await ctx.service.processPendingPublications(25);

      const q02Resolved = (await interactions.listForIssue(issue.id)).find((i) => i.id === q02.id);
      expect(q02Resolved?.status).toBe("answered");
      expect(q02Resolved?.kind === "ask_user_questions" && q02Resolved.result?.answers).toEqual([
        { questionId: "env", optionIds: ["staging"] },
      ]);
      const q02Settled = ctx.sentPayloads.at(-1)!;
      expect(q02Settled.method).toBe("PATCH");
      expect(q02Settled.body.embeds[0]?.description).toContain("Answered: Staging.");
      expect(q02Settled.body.components).toEqual([]);

      // Q03: paginated StringSelect (30 options -> 25/page + Next/Prev)
      const q03 = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            questions: [
              {
                id: "region",
                prompt: "Choose region",
                selectionMode: "single",
                required: true,
                options: Array.from({ length: 30 }, (_, i) => ({
                  id: `reg_${i + 1}`,
                  label: `Region ${i + 1}`,
                })),
              },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q03Post = ctx.sentPayloads.at(-1)!;
      expect(q03Post.body.components).toHaveLength(2);
      const nextBtn = q03Post.body.components[1]!.components[1] as DiscordButtonComponent;
      if (nextBtn.style === 5) throw new Error("Expected Next button");

      const pageTurn = ctx.makeComponentInteraction({
        customId: nextBtn.custom_id,
        messageId: q03Post.messageId,
      });
      await ctx.gatewayHandle(pageTurn.interaction);
      expect(pageTurn.deferUpdate).toHaveBeenCalledTimes(1);
      const q03Page2 = ctx.sentPayloads.at(-1)!;
      expect(q03Page2.method).toBe("PATCH");
      const selectPage2 = q03Page2.body.components[0]!.components[0] as DiscordStringSelectComponent;
      expect(selectPage2.options).toHaveLength(5);
      expect(selectPage2.options[2]!.label).toBe("Region 28");

      const q03Select = ctx.makeComponentInteraction({
        customId: selectPage2.custom_id,
        messageId: q03Post.messageId,
        componentType: 3,
        values: [selectPage2.options[2]!.value],
      });
      await ctx.gatewayHandle(q03Select.interaction);
      expect(q03Select.deferUpdate).toHaveBeenCalledTimes(1);
      await ctx.service.processPendingPublications(25);

      const q03Resolved = (await interactions.listForIssue(issue.id)).find((i) => i.id === q03.id);
      expect(q03Resolved?.status).toBe("answered");
      expect(q03Resolved?.kind === "ask_user_questions" && q03Resolved.result?.answers).toEqual([
        { questionId: "region", optionIds: ["reg_28"] },
      ]);

      // Q04: multi-select StringSelect + empty submit ephemeral notice + valid submit
      const q04 = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            questions: [
              {
                id: "platforms",
                prompt: "Select target platforms",
                selectionMode: "multi",
                required: true,
                options: [
                  { id: "web", label: "Web" },
                  { id: "ios", label: "iOS" },
                  { id: "android", label: "Android" },
                ],
              },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q04Post = ctx.sentPayloads.at(-1)!;
      const q04Select = q04Post.body.components[0]!.components[0] as DiscordStringSelectComponent;
      const q04SubmitBtn = q04Post.body.components[1]!.components[0] as DiscordButtonComponent;
      if (q04SubmitBtn.style === 5) throw new Error("Expected Submit button");

      // Empty submit -> ephemeral notice (flags: 64), interaction stays pending
      const emptySubmit = ctx.makeComponentInteraction({
        customId: q04SubmitBtn.custom_id,
        messageId: q04Post.messageId,
      });
      await ctx.gatewayHandle(emptySubmit.interaction);
      expect(emptySubmit.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          flags: 64,
          content: expect.stringContaining("Choose at least one option"),
        }),
      );
      expect((await interactions.listForIssue(issue.id)).find((i) => i.id === q04.id)?.status).toBe("pending");

      // Select Web + Android via StringSelect, then Submit answer
      const pickTwo = ctx.makeComponentInteraction({
        customId: q04Select.custom_id,
        messageId: q04Post.messageId,
        componentType: 3,
        values: [q04Select.options[0]!.value, q04Select.options[2]!.value],
      });
      await ctx.gatewayHandle(pickTwo.interaction);
      expect(pickTwo.deferUpdate).toHaveBeenCalledTimes(1);

      const validSubmit = ctx.makeComponentInteraction({
        customId: q04SubmitBtn.custom_id,
        messageId: q04Post.messageId,
      });
      await ctx.gatewayHandle(validSubmit.interaction);
      expect(validSubmit.deferUpdate).toHaveBeenCalledTimes(1);
      await ctx.service.processPendingPublications(25);

      const q04Resolved = (await interactions.listForIssue(issue.id)).find((i) => i.id === q04.id);
      expect(q04Resolved?.status).toBe("answered");
      expect(q04Resolved?.kind === "ask_user_questions" && q04Resolved.result?.answers).toEqual([
        { questionId: "platforms", optionIds: ["web", "android"] },
      ]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("handles Q05 choice + Other… modal (legacy & v1), Q06 regex draft-preserving correction, and Q09 per-item verdicts modal + >2 handoff", async () => {
    const ctx = await setupDiscordConversation();
    try {
      const interactions = issueThreadInteractionService(db);
      const issue = { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId };

      // Q05: legacy allowOther: true with 5 options -> inline StringSelect + Other… button
      const q05 = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            questions: [
              {
                id: "db",
                prompt: "Which database?",
                selectionMode: "single",
                allowOther: true,
                required: true,
                options: [
                  { id: "pg", label: "PostgreSQL" },
                  { id: "mysql", label: "MySQL" },
                  { id: "sqlite", label: "SQLite" },
                  { id: "mongo", label: "MongoDB" },
                  { id: "redis", label: "Redis" },
                ],
              },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q05Post = ctx.sentPayloads.at(-1)!;
      expect(q05Post.body.components).toHaveLength(2);
      expect(q05Post.body.components[0]!.components[0]!.type).toBe(3);
      const otherBtn = q05Post.body.components[1]!.components[0] as DiscordButtonComponent;
      expect(otherBtn.label).toBe("Other…");
      if (otherBtn.style === 5) throw new Error("Expected Other… callback button");

      const openOther = ctx.makeComponentInteraction({
        customId: otherBtn.custom_id,
        messageId: q05Post.messageId,
      });
      await ctx.gatewayHandle(openOther.interaction);
      expect(openOther.showModal).toHaveBeenCalledTimes(1);
      const q05Modal = openOther.showModal.mock.calls[0]![0] as {
        custom_id: string;
        components: Array<{ component: { custom_id: string } }>;
      };
      const q05Submit = ctx.makeModalSubmitInteraction({
        customId: q05Modal.custom_id,
        messageId: q05Post.messageId,
        components: [
          { type: 18, component: { type: 4, customId: q05Modal.components[0]!.component.custom_id, value: "CockroachDB" } },
        ],
      });
      await ctx.gatewayHandle(q05Submit.interaction);
      expect(q05Submit.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: "Your response was received.", flags: 64 }),
      );
      const q05Resolved = (await interactions.listForIssue(issue.id)).find((i) => i.id === q05.id);
      expect(q05Resolved?.status).toBe("answered");
      expect(q05Resolved?.kind === "ask_user_questions" && q05Resolved.result?.answers).toEqual([
        { questionId: "db", optionIds: [], otherText: "CockroachDB" },
      ]);

      // Q06: regex textValidation.pattern -> invalid draft preserved via pcfr:, zero pcff: leakage
      const q06 = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            title: "Release tag",
            questions: [
              {
                id: "tag",
                prompt: "Enter semver tag",
                selectionMode: "single",
                allowOther: true,
                required: true,
                options: [{ id: "text", label: "Text", freeText: true }],
              },
            ],
            questionSet: {
              schema: "paperclip.question_set.v1",
              title: "Release tag",
              questions: [
                {
                  id: "tag",
                  prompt: "Enter semver tag",
                  required: true,
                  answerMode: "text",
                  textValidation: { pattern: "^v\\d+\\.\\d+\\.\\d+$" },
                },
              ],
            },
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q06Post = ctx.sentPayloads.at(-1)!;
      const respondBtn = q06Post.body.components[0]!.components[0] as DiscordButtonComponent;
      if (respondBtn.style === 5) throw new Error("Expected Respond button");

      const openQ06 = ctx.makeComponentInteraction({
        customId: respondBtn.custom_id,
        messageId: q06Post.messageId,
      });
      await ctx.gatewayHandle(openQ06.interaction);
      const q06Modal = openQ06.showModal.mock.calls[0]![0] as {
        custom_id: string;
        components: Array<{ component: { custom_id: string } }>;
      };
      const fieldId = q06Modal.components[0]!.component.custom_id;

      // Submit invalid regex value
      const badQ06 = ctx.makeModalSubmitInteraction({
        customId: q06Modal.custom_id,
        messageId: q06Post.messageId,
        components: [{ type: 18, component: { type: 4, customId: fieldId, value: "not-semver" } }],
      });
      await ctx.gatewayHandle(badQ06.interaction);
      const badReply = badQ06.reply.mock.calls[0]![0] as {
        content: string;
        flags: number;
        components?: Array<{ components: Array<{ custom_id: string; label: string }> }>;
      };
      expect(badReply.flags).toBe(64);
      expect(badReply.content).not.toContain("pcff:");
      expect(badReply.content).toContain("Use the required format");
      const editBtn = badReply.components?.[0]?.components?.[0];
      expect(editBtn?.label).toBe("Edit answers");
      expect(editBtn?.custom_id).toMatch(/^pcfr:/);

      // Reopen modal via Edit answers -> pre-filled with "not-semver"
      const reopenQ06 = ctx.makeComponentInteraction({
        customId: editBtn!.custom_id,
        messageId: "999999999999999999",
      });
      await ctx.gatewayHandle(reopenQ06.interaction);
      const reopenedModal = reopenQ06.showModal.mock.calls[0]![0] as {
        custom_id: string;
        components: Array<{ component: { custom_id: string; value?: string } }>;
      };
      expect(reopenedModal.components[0]!.component.value).toBe("not-semver");

      // Submit corrected value
      const goodQ06 = ctx.makeModalSubmitInteraction({
        customId: reopenedModal.custom_id,
        messageId: q06Post.messageId,
        components: [{ type: 18, component: { type: 4, customId: fieldId, value: "v2.5.0" } }],
      });
      await ctx.gatewayHandle(goodQ06.interaction);
      expect(goodQ06.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: "Your response was received.", flags: 64 }),
      );
      const q06Resolved = (await interactions.listForIssue(issue.id)).find((i) => i.id === q06.id);
      expect(q06Resolved?.status).toBe("answered");

      // Q09: 2-item verdicts modal with conditional required reason preserved via pcfr:
      const q09 = await interactions.create(
        issue,
        {
          kind: "request_item_verdicts",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            prompt: "Review 2 changes",
            verdicts: ["approve", "reject"],
            requireReasonOn: ["reject"],
            items: [
              { id: "item-1", label: "Migration SQL" },
              { id: "item-2", label: "Rollout doc" },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q09Post = ctx.sentPayloads.at(-1)!;
      const reviewBtn = q09Post.body.components[0]!.components[0] as DiscordButtonComponent;
      expect(reviewBtn.label).toBe("Review decisions");
      if (reviewBtn.style === 5) throw new Error("Expected Review decisions button");

      const openQ09 = ctx.makeComponentInteraction({
        customId: reviewBtn.custom_id,
        messageId: q09Post.messageId,
      });
      await ctx.gatewayHandle(openQ09.interaction);
      const q09Modal = openQ09.showModal.mock.calls[0]![0] as {
        custom_id: string;
        components: Array<{
          component: {
            type: number;
            custom_id: string;
            options?: Array<{ label: string; value: string; default?: boolean }>;
            value?: string;
          };
        }>;
      };
      expect(q09Modal.components).toHaveLength(4);
      const v1Select = q09Modal.components[0]!.component;
      const r1Input = q09Modal.components[1]!.component;
      const v2Select = q09Modal.components[2]!.component;
      const r2Input = q09Modal.components[3]!.component;
      const approve1 = v1Select.options!.find((o) => o.label === "Approve")!.value;
      const reject2 = v2Select.options!.find((o) => o.label === "Reject")!.value;

      // Reject item-2 without reason -> pcfr: correction preserves verdict selections
      const badQ09 = ctx.makeModalSubmitInteraction({
        customId: q09Modal.custom_id,
        messageId: q09Post.messageId,
        components: [
          { type: 18, component: { type: 3, customId: v1Select.custom_id, values: [approve1] } },
          { type: 18, component: { type: 4, customId: r1Input.custom_id, value: "Looks solid" } },
          { type: 18, component: { type: 3, customId: v2Select.custom_id, values: [reject2] } },
          { type: 18, component: { type: 4, customId: r2Input.custom_id, value: "" } },
        ],
      });
      await ctx.gatewayHandle(badQ09.interaction);
      const badQ09Reply = badQ09.reply.mock.calls[0]![0] as {
        content: string;
        components?: Array<{ components: Array<{ custom_id: string }> }>;
      };
      expect(badQ09Reply.content).toContain("Explain why you chose reject");
      expect(badQ09Reply.content).not.toContain("pcff:");
      const editQ09Btn = badQ09Reply.components![0]!.components[0]!;

      const reopenQ09 = ctx.makeComponentInteraction({
        customId: editQ09Btn.custom_id,
        messageId: "999999999999999998",
      });
      await ctx.gatewayHandle(reopenQ09.interaction);
      const reopenedQ09 = reopenQ09.showModal.mock.calls[0]![0] as typeof q09Modal;
      expect(reopenedQ09.components[1]!.component.value).toBe("Looks solid");
      expect(reopenedQ09.components[2]!.component.options!.find((o) => o.value === reject2)?.default).toBe(true);

      // Submit with required reason
      const goodQ09 = ctx.makeModalSubmitInteraction({
        customId: reopenedQ09.custom_id,
        messageId: q09Post.messageId,
        components: [
          { type: 18, component: { type: 3, customId: v1Select.custom_id, values: [approve1] } },
          { type: 18, component: { type: 4, customId: r1Input.custom_id, value: "Looks solid" } },
          { type: 18, component: { type: 3, customId: v2Select.custom_id, values: [reject2] } },
          { type: 18, component: { type: 4, customId: r2Input.custom_id, value: "Missing rollback steps" } },
        ],
      });
      await ctx.gatewayHandle(goodQ09.interaction);
      expect(goodQ09.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: "Your response was received.", flags: 64 }),
      );
      await ctx.service.processPendingPublications(25);
      const q09Settled = ctx.sentPayloads.at(-1)!;
      expect(q09Settled.body.embeds[0]?.description).toContain("Migration SQL: approve — Looks solid");
      expect(q09Settled.body.embeds[0]?.description).toContain("Rollout doc: reject — Missing rollback steps");

      // Q09 (> 2 items): publishes Review decisions in Paperclip link button
      const q09Large = await interactions.create(
        issue,
        {
          kind: "request_item_verdicts",
          payload: {
            version: 1,
            prompt: "Review 3 changes",
            items: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
              { id: "c", label: "C" },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q09LargePost = ctx.sentPayloads.at(-1)!;
      const linkBtn = q09LargePost.body.components[0]!.components[0] as DiscordButtonComponent;
      expect(linkBtn.style).toBe(5);
      expect(linkBtn.label).toBe("Review decisions in Paperclip");
      await interactions.submitItemVerdicts(
        issue,
        q09Large.id,
        { verdicts: [{ id: "a", verdict: "approve" }, { id: "b", verdict: "approve" }, { id: "c", verdict: "reject", reason: "No" }] },
        { userId: ctx.linkedUserId },
      );
      await ctx.service.processPendingPublications(25);
      expect(ctx.sentPayloads.at(-1)!.body.embeds[0]?.description).toContain("C: reject — No");
    } finally {
      await ctx.cleanup();
    }
  });

  it("handles Q07 confirmations, Q08 checklist bounds, Q10 suggested tasks, Q11 connection decline, and oversized fallback", async () => {
    const ctx = await setupDiscordConversation();
    try {
      const interactions = issueThreadInteractionService(db);
      const issue = { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId };

      // Q07: ordinary confirmation Accept/Reject
      const q07 = await interactions.create(
        issue,
        {
          kind: "request_confirmation",
          continuationPolicy: "wake_assignee",
          payload: { version: 1, prompt: "Deploy to staging?" },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q07Post = ctx.sentPayloads.at(-1)!;
      const acceptBtn = q07Post.body.components[0]!.components[0] as DiscordButtonComponent;
      const rejectBtn = q07Post.body.components[0]!.components[1] as DiscordButtonComponent;
      expect(acceptBtn.style).toBe(1);
      expect(rejectBtn.style).toBe(4);
      if (acceptBtn.style === 5) throw new Error("Expected Accept button");
      const q07Click = ctx.makeComponentInteraction({
        customId: acceptBtn.custom_id,
        messageId: q07Post.messageId,
      });
      await ctx.gatewayHandle(q07Click.interaction);
      await ctx.service.processPendingPublications(25);
      expect((await interactions.listForIssue(issue.id)).find((i) => i.id === q07.id)?.status).toBe("accepted");

      // Q08: checklist with default + bounds notice + save
      const q08 = await interactions.create(
        issue,
        {
          kind: "request_checkbox_confirmation",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            prompt: "Release checks",
            minSelected: 1,
            maxSelected: 1,
            defaultSelectedOptionIds: ["staging"],
            options: [
              { id: "staging", label: "Staging" },
              { id: "canary", label: "Canary" },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q08Post = ctx.sentPayloads.at(-1)!;
      const q08Select = q08Post.body.components[0]!.components[0] as DiscordStringSelectComponent;
      const q08SaveBtn = q08Post.body.components[1]!.components[0] as DiscordButtonComponent;
      expect(q08Select.options[0]!.default).toBe(true);
      if (q08SaveBtn.style === 5) throw new Error("Expected Save checks button");

      // Select both -> violates maxSelected: 1
      await ctx.gatewayHandle(
        ctx.makeComponentInteraction({
          customId: q08Select.custom_id,
          messageId: q08Post.messageId,
          componentType: 3,
          values: [q08Select.options[0]!.value, q08Select.options[1]!.value],
        }).interaction,
      );
      const overSave = ctx.makeComponentInteraction({
        customId: q08SaveBtn.custom_id,
        messageId: q08Post.messageId,
      });
      await ctx.gatewayHandle(overSave.interaction);
      expect(overSave.reply).toHaveBeenCalledWith(
        expect.objectContaining({ flags: 64, content: expect.stringContaining("Select exactly 1") }),
      );
      expect((await interactions.listForIssue(issue.id)).find((i) => i.id === q08.id)?.status).toBe("pending");

      // Narrow to Canary and save
      await ctx.gatewayHandle(
        ctx.makeComponentInteraction({
          customId: q08Select.custom_id,
          messageId: q08Post.messageId,
          componentType: 3,
          values: [q08Select.options[1]!.value],
        }).interaction,
      );
      await ctx.gatewayHandle(
        ctx.makeComponentInteraction({
          customId: q08SaveBtn.custom_id,
          messageId: q08Post.messageId,
        }).interaction,
      );
      await ctx.service.processPendingPublications(25);
      expect((await interactions.listForIssue(issue.id)).find((i) => i.id === q08.id)?.status).toBe("accepted");
      expect(ctx.sentPayloads.at(-1)!.body.embeds[0]?.description).toContain("Saved checks: Canary");

      // Q10: multi-proposal suggested tasks
      const q10 = await interactions.create(
        issue,
        {
          kind: "suggest_tasks",
          payload: {
            version: 1,
            tasks: [
              { clientKey: "docs", title: "Write Discord guide" },
              { clientKey: "tests", title: "Add smoke test" },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const q10Post = ctx.sentPayloads.at(-1)!;
      const q10Select = q10Post.body.components[0]!.components[0] as DiscordStringSelectComponent;
      const q10CreateBtn = q10Post.body.components[1]!.components[0] as DiscordButtonComponent;
      if (q10CreateBtn.style === 5) throw new Error("Expected Create selected button");

      const emptyCreate = ctx.makeComponentInteraction({
        customId: q10CreateBtn.custom_id,
        messageId: q10Post.messageId,
      });
      await ctx.gatewayHandle(emptyCreate.interaction);
      expect(emptyCreate.reply).toHaveBeenCalledWith(
        expect.objectContaining({ flags: 64, content: expect.stringContaining("No tasks were created") }),
      );

      await ctx.gatewayHandle(
        ctx.makeComponentInteraction({
          customId: q10Select.custom_id,
          messageId: q10Post.messageId,
          componentType: 3,
          values: [q10Select.options[0]!.value],
        }).interaction,
      );
      await ctx.gatewayHandle(
        ctx.makeComponentInteraction({
          customId: q10CreateBtn.custom_id,
          messageId: q10Post.messageId,
        }).interaction,
      );
      await ctx.service.processPendingPublications(25);
      const q10Settled = ctx.sentPayloads.at(-1)!;
      expect(q10Settled.body.embeds[0]?.description).toContain("Created:");
      expect(q10Settled.body.embeds[0]?.description).toContain("Write Discord guide");

      // Q11: connection request with passive link + native Not now decline
      const sourceRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: sourceRunId,
        companyId: ctx.fixture.companyId,
        agentId: ctx.fixture.assignedAgentId,
        status: "running",
        responsibleUserId: ctx.linkedUserId,
        contextSnapshot: { issueId: issue.id },
      });
      const q11 = await interactions.createConnectionIntent(issue, {
        sourceRunId,
        addresseeUserId: ctx.linkedUserId,
        idempotencyKey: `discord-q11-${randomUUID()}`,
        payload: {
          version: 1,
          serviceSlug: "notion",
          serviceName: "Notion",
          requestingAgentId: ctx.fixture.assignedAgentId,
          requestingAgentName: "Maya",
          phase: "requested",
        },
      });
      await ctx.service.processPendingPublications(25);
      const q11Post = ctx.sentPayloads.at(-1)!;
      const reviewLink = q11Post.body.components[0]!.components[0] as DiscordButtonComponent;
      const notNowBtn = q11Post.body.components[0]!.components[1] as DiscordButtonComponent;
      expect(reviewLink.style).toBe(5);
      expect(reviewLink.label).toBe("Review connection");
      expect(notNowBtn.label).toBe("Not now");
      if (notNowBtn.style === 5) throw new Error("Expected Not now button");

      await ctx.gatewayHandle(
        ctx.makeComponentInteraction({
          customId: notNowBtn.custom_id,
          messageId: q11Post.messageId,
        }).interaction,
      );
      await ctx.service.processPendingPublications(25);
      expect((await interactions.listForIssue(issue.id)).find((i) => i.id === q11.id)?.status).toBe("rejected");
      expect(ctx.sentPayloads.at(-1)!.body.embeds[0]?.description).toBe(
        "Declined: Notion. No access was granted.",
      );

      // Oversized card fallback: zero orphaned chat_actions rows
      const oversized = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          summary: "Oversized option list",
          payload: {
            version: 1,
            questions: [
              {
                id: "big",
                prompt: "Oversized prompt",
                selectionMode: "single",
                required: true,
                options: Array.from({ length: 15 }, (_, index) => ({
                  id: `opt_${index + 1}`,
                  label: `Option ${index + 1}`,
                  description: `Detailed option guidance ${index + 1}: ${"X".repeat(320)}`,
                })),
              },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications(25);
      const oversizedPost = ctx.sentPayloads.at(-1)!;
      expect(oversizedPost.body.embeds[0]?.description).toContain(
        DISCORD_OVERSIZED_CARD_NOTICE,
      );
      const oversizedActions = await db
        .select()
        .from(chatActions)
        .where(eq(chatActions.companyId, ctx.fixture.companyId));
      const orphanedForOversized = oversizedActions.filter(
        (row) => row.payload?.interactionId === oversized.id,
      );
      expect(orphanedForOversized).toEqual([]);
      // Ensure unused import lint stays clean
      expect(encodeDiscordCustomId(discordMultiSelectControlActionId("pcq:aaaaaaaaaaaaaaaaaaaaaa"), issue.id)).toContain("pcsv:");
      expect(ctx.getContinuationWakeCount()).toBeGreaterThanOrEqual(1);
    } finally {
      await ctx.cleanup();
    }
  });
});

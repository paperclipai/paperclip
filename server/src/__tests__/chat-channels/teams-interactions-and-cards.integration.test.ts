import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { ActionEvent, ModalElement } from "chat";
import {
  agentWakeupRequests,
  authUsers,
  chatActions,
  chatDeliveries,
  chatExternalPrincipals,
  chatPublications,
  companyMemberships,
  heartbeatRuns,
  issueQuestionResponseDeliveries,
  issueThreadInteractions,
  issues,
  toolConnections,
} from "@paperclipai/db";
import type { SafeChatPublicationPayload } from "@paperclipai/shared";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import {
  isPassiveTeamsAction,
  normalizeTeamsSelectionAction,
  serializedTeamsAdaptiveCardBytes,
  TEAMS_MAX_SERIALIZED_CARD_BYTES,
  TEAMS_OVERSIZED_CARD_NOTICE,
  teamsPublicationCard,
  teamsSelectionValues,
} from "../../services/chat-channels/microsoft-teams/cards.js";
import {
  CHAT_NO_TASKS_SELECTED_NOTICE,
  CHAT_SELECTION_REQUIRED_NOTICE,
  chatCheckboxSelectionCountNotice,
} from "../../services/chat-channels/interactions/notices.js";
import {
  describeEmbeddedPostgres,
  makeMessage,
  makeThread,
  type TestDb,
} from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

describeEmbeddedPostgres(
  "chat channels: microsoft teams Q01-Q11 interactions and adaptive cards",
  () => {
    const h = createChatChannelHarness();
    let db!: TestDb;
    beforeAll(() => {
      db = h.db;
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const {
      configuredTeamsEndpoint,
      deliverMessage,
      qualifySetupRoundTrip,
      readChatConversationsByEndpointId,
      seedCompany,
    } = h;

    async function setupLinkedTeamsConversation(
      serviceOptions: Parameters<typeof configuredTeamsEndpoint>[1] = {},
    ) {
      vi.stubEnv(
        "PAPERCLIP_AUTH_PUBLIC_BASE_URL",
        "https://paperclip.example",
      );
      const fixture = await seedCompany();
      const configured = await configuredTeamsEndpoint(fixture, serviceOptions);
      const { callbacks, endpoint, runtime, service } = configured;
      if (!callbacks.onAction || !callbacks.onModalSubmit) {
        throw new Error("Expected Teams action and modal callbacks");
      }
      const providerRuntime = runtime.endpoints.get(endpoint.id);
      if (!providerRuntime) {
        throw new Error("Expected FakeEndpointRuntime for Teams endpoint");
      }

      const externalUserId = `29:teams-q-user-${randomUUID()}`;
      const teamsConversationId = `19:teams-q-${randomUUID()}@thread.tacv2`;
      const initialServiceUrl = "https://smba.trafficmanager.net/amer/";
      const channel = makeThread({
        channelId: `teams:${Buffer.from(teamsConversationId).toString("base64url")}:${Buffer.from(initialServiceUrl).toString("base64url")}`,
        id: `teams:${Buffer.from(`${teamsConversationId};messageid=root-1`).toString("base64url")}:${Buffer.from(initialServiceUrl).toString("base64url")}`,
        name: "teams-q01-q11",
      });
      const callbackThread = {
        ...channel.thread,
        channelId: `teams:${Buffer.from(teamsConversationId).toString("base64url")}`,
        id: `teams:${Buffer.from(`${teamsConversationId};messageid=root-1`).toString("base64url")}`,
      };

      await deliverMessage({
        callbacks,
        endpointId: endpoint.id,
        provider: "microsoft-teams",
        thread: channel.thread,
        message: makeMessage({
          id: `root-msg-${randomUUID()}`,
          text: "@maya start interactive review",
          mentioned: true,
          userId: externalUserId,
        }),
        trigger: "mention",
      });
      await qualifySetupRoundTrip(service, endpoint.id, externalUserId);
      await service.test(endpoint.id);
      const [conversation] = await readChatConversationsByEndpointId(
        endpoint.id,
      );
      if (!conversation) {
        throw new Error("Expected active Teams conversation");
      }

      const linkedUserId = `teams-operator-${randomUUID()}`;
      const now = new Date();
      await db.insert(authUsers).values({
        id: linkedUserId,
        name: "Teams Operator",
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
      const [principal] = await db
        .select()
        .from(chatExternalPrincipals)
        .where(
          and(
            eq(chatExternalPrincipals.companyId, fixture.companyId),
            eq(chatExternalPrincipals.provider, "microsoft-teams"),
            eq(chatExternalPrincipals.externalId, externalUserId),
          ),
        );
      if (!principal) {
        throw new Error("Expected external Teams principal");
      }
      const intent = await service.createLinkIntent(
        endpoint.id,
        principal.id,
        1_800,
        null,
      );
      const token = new URL(intent.confirmationUrl).searchParams.get("token");
      if (!token) throw new Error("Missing link token");
      await service.confirmIdentityLink(token, linkedUserId, null);

      const teamsActor = {
        userId: externalUserId,
        userName: "teams-operator",
        fullName: "Teams Operator",
        isBot: false,
        isMe: false,
        isSystem: false,
      };

      const findInteractionPublications = async (interactionId: string) =>
        (
          await db
            .select()
            .from(chatPublications)
            .where(
              and(
                eq(chatPublications.endpointId, endpoint.id),
                eq(chatPublications.issueId, conversation.issueId),
              ),
            )
        ).filter((row) => row.payload.interactionId === interactionId);

      const dispatchCardAction = async (input: {
        actionId: string;
        messageId: string;
        value?: string;
        formValues?: Record<string, unknown>;
        openModal?: (modal: ModalElement) => Promise<{ viewId: string } | undefined>;
        serviceUrl?: string;
        triggerId?: string;
      }) => {
        const sourceEvent = {
          actionId: input.actionId,
          adapter: {} as never,
          messageId: input.messageId,
          openModal:
            input.openModal ??
            vi.fn(async (_modal: ModalElement) => ({ viewId: "teams-dialog" })),
          raw: {
            serviceUrl: input.serviceUrl ?? initialServiceUrl,
            value: {
              action: {
                type: "Action.Submit",
                data: {
                  actionId: input.actionId,
                  ...(input.value !== undefined ? { value: input.value } : {}),
                  ...(input.formValues ?? {}),
                },
              },
            },
          },
          thread: channel.thread,
          threadId: callbackThread.id,
          triggerId: input.triggerId ?? `teams-trigger-${randomUUID()}`,
          user: teamsActor,
          ...(input.value !== undefined ? { value: input.value } : {}),
        } as unknown as ActionEvent;

        if (isPassiveTeamsAction(sourceEvent)) return { ignoredPassive: true };
        const normalized = normalizeTeamsSelectionAction(sourceEvent);
        const selectionValues = teamsSelectionValues(sourceEvent);
        await callbacks.onAction!({
          endpointId: endpoint.id,
          provider: "microsoft-teams",
          event: normalized,
          ...(selectionValues ? { selectionValues } : {}),
        });
        return { ignoredPassive: false, openModal: sourceEvent.openModal };
      };

      const dispatchModalSubmit = async (input: {
        callbackId: string;
        values: Record<string, string>;
        includeRelatedContext?: boolean;
        relatedMessageId?: string;
        serviceUrl?: string;
      }) =>
        callbacks.onModalSubmit!({
          endpointId: endpoint.id,
          provider: "microsoft-teams",
          event: {
            adapter: {} as never,
            callbackId: input.callbackId,
            raw: {
              serviceUrl: input.serviceUrl ?? initialServiceUrl,
            },
            ...(input.includeRelatedContext
              ? {
                  relatedThread: callbackThread,
                  ...(input.relatedMessageId
                    ? {
                        relatedMessage: {
                          id: input.relatedMessageId,
                        } as never,
                      }
                    : {}),
                }
              : {}),
            user: teamsActor,
            values: input.values,
            viewId: "teams-dialog",
          },
        });

      return {
        callbacks,
        callbackThread,
        channel,
        conversation,
        dispatchCardAction,
        dispatchModalSubmit,
        endpoint,
        externalUserId,
        findInteractionPublications,
        fixture,
        initialServiceUrl,
        linkedUserId,
        principal,
        providerRuntime,
        service,
        teamsActor,
      };
    }

    it("supports Q01 free-text dialogs and Q06 constrained text validation with draft retention and 2nd-submit route fallback", async () => {
      const ctx = await setupLinkedTeamsConversation();
      const interactions = issueThreadInteractionService(db);
      const issue = {
        id: ctx.conversation.issueId,
        companyId: ctx.fixture.companyId,
      };

      // Q01: free-text with initialText + context
      const q01 = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          title: "Incident summary",
          summary: "Share what happened right before the timeout.",
          payload: {
            version: 1,
            questionSet: {
              schema: "paperclip.question_set.v1",
              description: "Your summary will be attached to the run notes.",
              questions: [
                {
                  id: "notes",
                  prompt: "What triggered the timeout?",
                  helpText: "Include endpoint and timestamp if known.",
                  answerMode: "text",
                  required: true,
                  initialText: "POST /v1/deploy timed out at ",
                },
              ],
            },
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q01Pub] = await ctx.findInteractionPublications(q01.id);
      expect(q01Pub?.providerMessageId).toBeTruthy();
      const q01Card = teamsPublicationCard(
        q01Pub!.payload as SafeChatPublicationPayload,
      )!;
      expect(q01Card.paperclipTeamsAdaptiveCard.actions).toEqual([
        expect.objectContaining({
          type: "Action.Submit",
          title: "Respond",
          data: expect.objectContaining({
            value: q01.id,
            msteams: { type: "task/fetch" },
          }),
        }),
      ]);

      let openedQ01Modal: ModalElement | null = null;
      const q01OpenAction = q01Pub!.payload.card!.actions![0]!;
      if (q01OpenAction.type !== "callback") {
        throw new Error("Expected Respond callback");
      }
      await ctx.dispatchCardAction({
        actionId: q01OpenAction.actionId,
        messageId: q01Pub!.providerMessageId!,
        value: q01.id,
        openModal: async (modal) => {
          openedQ01Modal = modal;
          return { viewId: "q01-dialog" };
        },
      });
      expect(openedQ01Modal).not.toBeNull();
      const q01TextInput = openedQ01Modal!.children.find(
        (child) => child.type === "text_input",
      );
      expect(q01TextInput).toMatchObject({
        type: "text_input",
        initialValue: "POST /v1/deploy timed out at ",
        multiline: true,
      });

      const q01SubmitRes = await ctx.dispatchModalSubmit({
        callbackId: openedQ01Modal!.callbackId,
        includeRelatedContext: true,
        relatedMessageId: q01Pub!.providerMessageId!,
        values: {
          [q01TextInput!.id]: "POST /v1/deploy timed out at 14:02 UTC",
        },
      });
      expect(q01SubmitRes).toEqual({ action: "clear" });

      await vi.waitFor(async () => {
        await ctx.service.processPendingPublications();
        const pubs = await ctx.findInteractionPublications(q01.id);
        expect(
          pubs.some(
            (row) =>
              row.id !== q01Pub!.id &&
              row.state === "published" &&
              row.payload.card?.body?.includes(
                "POST /v1/deploy timed out at 14:02 UTC",
              ),
          ),
        ).toBe(true);
      });
      const resolvedQ01 = (await interactions.listForIssue(issue.id)).find(
        (item) => item.id === q01.id,
      );
      expect(resolvedQ01?.status).toBe("answered");
      if (resolvedQ01?.kind !== "ask_user_questions") {
        throw new Error("Expected ask_user_questions interaction");
      }
      expect(resolvedQ01.result?.answers).toEqual([
        {
          questionId: "notes",
          optionIds: [],
          otherText: "POST /v1/deploy timed out at 14:02 UTC",
        },
      ]);

      // Q06: constrained text with minLength AND regex pattern
      const q06 = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          title: "Target release tag",
          payload: {
            version: 1,
            questionSet: {
              schema: "paperclip.question_set.v1",
              questions: [
                {
                  id: "semver",
                  prompt: "Enter semantic version tag",
                  helpText: "Must match ^v\\d+\\.\\d+\\.\\d+$",
                  answerMode: "text",
                  required: true,
                  textValidation: {
                    minLength: 6,
                    maxLength: 24,
                    pattern: "^v\\d+\\.\\d+\\.\\d+$",
                  },
                },
              ],
            },
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q06Pub] = await ctx.findInteractionPublications(q06.id);
      const q06Open = q06Pub!.payload.card!.actions![0]!;
      if (q06Open.type !== "callback") throw new Error("Expected Q06 opener");

      let openedQ06Modal: ModalElement | null = null;
      await ctx.dispatchCardAction({
        actionId: q06Open.actionId,
        messageId: q06Pub!.providerMessageId!,
        value: q06.id,
        openModal: async (modal) => {
          openedQ06Modal = modal;
          return { viewId: "q06-dialog" };
        },
      });
      const q06Field = openedQ06Modal!.children.find(
        (child) => child.type === "text_input",
      )!;

      // 1st submit: minLength violation -> returns { action: "update", modal } with draft preserved
      const tooShort = await ctx.dispatchModalSubmit({
        callbackId: openedQ06Modal!.callbackId,
        includeRelatedContext: true,
        relatedMessageId: q06Pub!.providerMessageId!,
        values: { [q06Field.id]: "v1" },
      });
      expect(tooShort).toMatchObject({
        action: "update",
        modal: expect.objectContaining({
          callbackId: openedQ06Modal!.callbackId,
        }),
      });
      expect(JSON.stringify(tooShort)).not.toContain(`**${q06Field.id}**`);
      if (tooShort?.action !== "update") {
        throw new Error("Expected action:update on length error");
      }
      expect(tooShort.modal.children).toContainEqual(
        expect.objectContaining({
          type: "text_input",
          id: q06Field.id,
          initialValue: "v1",
        }),
      );

      // 2nd submit: passes minLength (>= 6) but fails regex pattern -> { action: "update", modal }
      const badPattern = await ctx.dispatchModalSubmit({
        callbackId: openedQ06Modal!.callbackId,
        includeRelatedContext: false,
        values: { [q06Field.id]: "release-2.4.0" },
      });
      expect(badPattern).toMatchObject({
        action: "update",
        modal: expect.objectContaining({
          callbackId: openedQ06Modal!.callbackId,
        }),
      });
      if (badPattern?.action !== "update") {
        throw new Error("Expected action:update on regex error");
      }
      expect(badPattern.modal.children).toContainEqual(
        expect.objectContaining({
          type: "text",
          content:
            "Enter semantic version tag: Use the required format shown above.",
        }),
      );
      expect(badPattern.modal.children).toContainEqual(
        expect.objectContaining({
          type: "text_input",
          id: q06Field.id,
          initialValue: "release-2.4.0",
        }),
      );

      // 3rd submit: relatedThread is undefined (consumed after 1st submit in Chat SDK) AND rotated serviceUrl
      const rotatedServiceUrl = "https://smba.trafficmanager.net/emea/";
      const routesBefore = ctx.providerRuntime.recordedMicrosoftTeamsRoutes.length;
      const validPattern = await ctx.dispatchModalSubmit({
        callbackId: openedQ06Modal!.callbackId,
        includeRelatedContext: false,
        serviceUrl: rotatedServiceUrl,
        values: { [q06Field.id]: "v2.4.0" },
      });
      expect(validPattern).toEqual({ action: "clear" });
      expect(
        ctx.providerRuntime.recordedMicrosoftTeamsRoutes.slice(routesBefore),
      ).toContainEqual({
        threadId: ctx.conversation.externalThreadId,
        serviceUrl: rotatedServiceUrl,
      });

      const deliveries = await db
        .select()
        .from(issueQuestionResponseDeliveries)
        .where(eq(issueQuestionResponseDeliveries.interactionId, q06.id));
      expect(deliveries).toHaveLength(1);
    });

    it("supports Q02 direct buttons (<= 5), Q03 inline compact ChoiceSet (> 5), Q04 multi-select ChoiceSet, and Q05 choices + Other… (modern & legacy)", async () => {
      const ctx = await setupLinkedTeamsConversation();
      const interactions = issueThreadInteractionService(db);
      const issue = {
        id: ctx.conversation.issueId,
        companyId: ctx.fixture.companyId,
      };

      // Q02: <= 5 options with duplicate callback collapse
      const q02 = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            questionSet: {
              schema: "paperclip.question_set.v1",
              questions: [
                {
                  id: "strategy",
                  prompt: "Rollout strategy?",
                  answerMode: "single_select",
                  required: true,
                  options: [
                    {
                      id: "canary",
                      label: "Canary 5%",
                      description: "Safest progressive rollout",
                      recommended: true,
                    },
                    {
                      id: "all_at_once",
                      label: "All at once",
                      description: "Immediate cutover",
                    },
                  ],
                },
              ],
            },
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q02Pub] = await ctx.findInteractionPublications(q02.id);
      const canaryAction = q02Pub!.payload.card!.actions![0]!;
      if (canaryAction.type !== "callback") throw new Error("Expected button");

      await Promise.all([
        ctx.dispatchCardAction({
          actionId: canaryAction.actionId,
          messageId: q02Pub!.providerMessageId!,
          value: q02.id,
        }),
        ctx.dispatchCardAction({
          actionId: canaryAction.actionId,
          messageId: q02Pub!.providerMessageId!,
          value: q02.id,
        }),
      ]);

      const q02Deliveries = await db
        .select()
        .from(issueQuestionResponseDeliveries)
        .where(eq(issueQuestionResponseDeliveries.interactionId, q02.id));
      expect(q02Deliveries).toHaveLength(1);
      await vi.waitFor(async () => {
        const pubs = await ctx.findInteractionPublications(q02.id);
        expect(
          pubs.some(
            (row) =>
              row.id !== q02Pub!.id &&
              row.state === "published" &&
              row.payload.card?.body === "Answered: Canary 5%.",
          ),
        ).toBe(true);
      });

      // Q03: 13 options inline compact Input.ChoiceSet (empty submit notice + valid submit)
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
                prompt: "Choose deployment region",
                selectionMode: "single",
                required: true,
                options: Array.from({ length: 13 }, (_, idx) => ({
                  id: `reg_${idx + 1}`,
                  label: `Region ${idx + 1}`,
                })),
              },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q03Pub] = await ctx.findInteractionPublications(q03.id);
      const q03Selection = q03Pub!.payload.card!.selection!;
      expect(q03Selection.actionId).toBe(`pcs:${q03.id}`);
      expect(q03Selection.options).toHaveLength(13);

      ctx.channel.postEphemeral.mockClear();
      await ctx.dispatchCardAction({
        actionId: q03Selection.actionId,
        messageId: q03Pub!.providerMessageId!,
        value: q03.id,
        formValues: { [`pcsv:${q03Selection.actionId}`]: "" },
      });
      expect(ctx.channel.postEphemeral).toHaveBeenCalledWith(
        ctx.teamsActor,
        { markdown: CHAT_SELECTION_REQUIRED_NOTICE },
        { fallbackToDM: false },
      );
      expect(
        (await interactions.listForIssue(issue.id)).find((i) => i.id === q03.id)
          ?.status,
      ).toBe("pending");

      const thirteenthToken = q03Selection.options[12]!.actionId;
      await ctx.dispatchCardAction({
        actionId: q03Selection.actionId,
        messageId: q03Pub!.providerMessageId!,
        value: q03.id,
        formValues: { [`pcsv:${q03Selection.actionId}`]: thirteenthToken },
      });
      const resolvedQ03 = (await interactions.listForIssue(issue.id)).find(
        (i) => i.id === q03.id,
      );
      if (resolvedQ03?.kind !== "ask_user_questions") {
        throw new Error("Expected Q03 ask_user_questions");
      }
      expect(resolvedQ03.result?.answers).toEqual([
        { questionId: "region", optionIds: ["reg_13"] },
      ]);

      // Q04: Multi-select Input.ChoiceSet (empty required notice + multi-choice submit)
      const q04 = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            questionSet: {
              schema: "paperclip.question_set.v1",
              questions: [
                {
                  id: "platforms",
                  prompt: "Which clients need testing?",
                  answerMode: "multi_select",
                  required: true,
                  options: [
                    { id: "desktop", label: "Teams Desktop" },
                    { id: "web", label: "Teams Web" },
                    { id: "mobile", label: "Teams Mobile" },
                  ],
                },
              ],
            },
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q04Pub] = await ctx.findInteractionPublications(q04.id);
      const q04Selection = q04Pub!.payload.card!.selection!;
      expect(q04Selection.multiple).toBe(true);

      ctx.channel.postEphemeral.mockClear();
      await ctx.dispatchCardAction({
        actionId: q04Selection.actionId,
        messageId: q04Pub!.providerMessageId!,
        value: q04.id,
        formValues: { [`pcsv:${q04Selection.actionId}`]: "" },
      });
      expect(ctx.channel.postEphemeral).toHaveBeenCalledWith(
        ctx.teamsActor,
        { markdown: CHAT_SELECTION_REQUIRED_NOTICE },
        { fallbackToDM: false },
      );

      await ctx.dispatchCardAction({
        actionId: q04Selection.actionId,
        messageId: q04Pub!.providerMessageId!,
        value: q04.id,
        formValues: {
          [`pcsv:${q04Selection.actionId}`]: `${q04Selection.options[0]!.actionId},${q04Selection.options[2]!.actionId}`,
        },
      });
      const resolvedQ04 = (await interactions.listForIssue(issue.id)).find(
        (i) => i.id === q04.id,
      );
      if (resolvedQ04?.kind !== "ask_user_questions") {
        throw new Error("Expected Q04 ask_user_questions");
      }
      expect(resolvedQ04.result?.answers).toEqual([
        { questionId: "platforms", optionIds: ["desktop", "mobile"] },
      ]);

      // Q05a: modern question_set.v1 customAnswer.enabled -> custom dialog submission
      const q05Modern = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            questionSet: {
              schema: "paperclip.question_set.v1",
              questions: [
                {
                  id: "db_engine",
                  prompt: "Which database engine?",
                  answerMode: "single_select",
                  required: true,
                  options: [
                    { id: "postgres", label: "PostgreSQL", recommended: true },
                    { id: "sqlite", label: "SQLite" },
                  ],
                  customAnswer: {
                    enabled: true,
                    label: "Custom database",
                    placeholder: "e.g. CockroachDB",
                  },
                },
              ],
            },
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q05ModernPub] = await ctx.findInteractionPublications(
        q05Modern.id,
      );
      expect(
        q05ModernPub!.payload.card!.actions!.map((a) => a.label),
      ).toEqual(["PostgreSQL", "SQLite", "Other…"]);
      const otherBtn = q05ModernPub!.payload.card!.actions![2]!;
      if (otherBtn.type !== "callback") throw new Error("Expected Other…");

      let q05Modal: ModalElement | null = null;
      await ctx.dispatchCardAction({
        actionId: otherBtn.actionId,
        messageId: q05ModernPub!.providerMessageId!,
        value: q05Modern.id,
        openModal: async (modal) => {
          q05Modal = modal;
          return { viewId: "q05-dialog" };
        },
      });
      const q05Input = q05Modal!.children.find(
        (child) => child.type === "text_input",
      )!;
      expect(
        await ctx.dispatchModalSubmit({
          callbackId: q05Modal!.callbackId,
          values: { [q05Input.id]: "CockroachDB" },
        }),
      ).toEqual({ action: "clear" });
      const resolvedQ05Modern = (
        await interactions.listForIssue(issue.id)
      ).find((i) => i.id === q05Modern.id);
      if (resolvedQ05Modern?.kind !== "ask_user_questions") {
        throw new Error("Expected Q05 ask_user_questions");
      }
      expect(resolvedQ05Modern.result?.answers).toEqual([
        { questionId: "db_engine", optionIds: [], otherText: "CockroachDB" },
      ]);

      // Q05b: legacy allowOther: true -> listed option click also expires Other… form tokens
      const q05Legacy = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            questions: [
              {
                id: "cache",
                prompt: "Cache backend?",
                selectionMode: "single",
                allowOther: true,
                options: [
                  { id: "redis", label: "Redis" },
                  { id: "valkey", label: "Valkey" },
                ],
              },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q05LegacyPub] = await ctx.findInteractionPublications(
        q05Legacy.id,
      );
      expect(
        q05LegacyPub!.payload.card!.actions!.map((a) => a.label),
      ).toEqual(["Redis", "Valkey", "Other…"]);
      const redisBtn = q05LegacyPub!.payload.card!.actions![0]!;
      if (redisBtn.type !== "callback") throw new Error("Expected Redis button");
      await ctx.dispatchCardAction({
        actionId: redisBtn.actionId,
        messageId: q05LegacyPub!.providerMessageId!,
        value: q05Legacy.id,
      });
      const q05LegacyTokens = await db
        .select()
        .from(chatActions)
        .where(eq(chatActions.endpointId, ctx.endpoint.id));
      const remainingIssuedForLegacy = q05LegacyTokens.filter(
        (row) =>
          row.payload.interactionId === q05Legacy.id &&
          row.status === "issued",
      );
      expect(remainingIssuedForLegacy).toEqual([]);
    });

    it("supports Q07 native & governed confirmations, Q08 checklists, Q09 item-verdict dialogs, Q10 task suggestions, and Q11 connection decline", async () => {
      const ctx = await setupLinkedTeamsConversation();
      const interactions = issueThreadInteractionService(db);
      const issue = {
        id: ctx.conversation.issueId,
        companyId: ctx.fixture.companyId,
      };

      // Q07a: ordinary binary confirmation -> native Accept / Reject
      const q07Native = await interactions.create(
        issue,
        {
          kind: "request_confirmation",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            prompt: "Run production smoke tests now?",
            acceptLabel: "Run tests",
            rejectLabel: "Cancel",
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q07NativePub] = await ctx.findInteractionPublications(
        q07Native.id,
      );
      const q07Wire = teamsPublicationCard(
        q07NativePub!.payload as SafeChatPublicationPayload,
      )!.paperclipTeamsAdaptiveCard;
      expect(q07Wire.actions).toEqual([
        expect.objectContaining({
          type: "Action.Submit",
          title: "Run tests",
          style: "positive",
        }),
        expect.objectContaining({
          type: "Action.Submit",
          title: "Cancel",
          style: "destructive",
        }),
      ]);
      const acceptQ07 = q07NativePub!.payload.card!.actions![0]!;
      if (acceptQ07.type !== "callback") throw new Error("Expected callback");
      await ctx.dispatchCardAction({
        actionId: acceptQ07.actionId,
        messageId: q07NativePub!.providerMessageId!,
        value: q07Native.id,
      });
      await vi.waitFor(async () => {
        const pubs = await ctx.findInteractionPublications(q07Native.id);
        expect(
          pubs.some(
            (row) =>
              row.id !== q07NativePub!.id &&
              row.state === "published" &&
              row.payload.card?.body === "Accepted",
          ),
        ).toBe(true);
      });

      // Q07b: governed confirmation (rejectRequiresReason) -> Review in Paperclip link handoff
      const q07Governed = await interactions.create(
        issue,
        {
          kind: "request_confirmation",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            prompt: "Approve database migration plan?",
            rejectRequiresReason: true,
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q07GovPub] = await ctx.findInteractionPublications(
        q07Governed.id,
      );
      expect(q07GovPub!.payload.card!.actions).toEqual([
        {
          type: "link",
          label: "Review in Paperclip",
          url: `https://paperclip.example/issues/${issue.id}`,
        },
      ]);

      // Q08: request_checkbox_confirmation with defaults + bounds check
      const q08 = await interactions.create(
        issue,
        {
          kind: "request_checkbox_confirmation",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            prompt: "Select rollout environments",
            minSelected: 1,
            maxSelected: 2,
            defaultSelectedOptionIds: ["staging"],
            options: [
              { id: "staging", label: "Staging" },
              { id: "canary", label: "Canary" },
              { id: "prod", label: "Production" },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q08Pub] = await ctx.findInteractionPublications(q08.id);
      const q08Selection = q08Pub!.payload.card!.selection!;
      expect(
        q08Selection.options.map((o) => Boolean(o.selected)),
      ).toEqual([true, false, false]);

      ctx.channel.postEphemeral.mockClear();
      await ctx.dispatchCardAction({
        actionId: q08Selection.actionId,
        messageId: q08Pub!.providerMessageId!,
        value: q08.id,
        formValues: {
          [`pcsv:${q08Selection.actionId}`]: q08Selection.options
            .map((o) => o.actionId)
            .join(","),
        },
      });
      expect(ctx.channel.postEphemeral).toHaveBeenCalledWith(
        ctx.teamsActor,
        { markdown: chatCheckboxSelectionCountNotice(1, 2) },
        { fallbackToDM: false },
      );

      await ctx.dispatchCardAction({
        actionId: q08Selection.actionId,
        messageId: q08Pub!.providerMessageId!,
        value: q08.id,
        formValues: {
          [`pcsv:${q08Selection.actionId}`]: `${q08Selection.options[0]!.actionId},${q08Selection.options[1]!.actionId}`,
        },
      });
      await vi.waitFor(async () => {
        const pubs = await ctx.findInteractionPublications(q08.id);
        expect(
          pubs.some(
            (row) =>
              row.id !== q08Pub!.id &&
              row.state === "published" &&
              row.payload.card?.body === "Saved checks: Staging; Canary",
          ),
        ).toBe(true);
      });

      // Q09: request_item_verdicts dialog with required reason on reject + replay collapse
      const q09 = await interactions.create(
        issue,
        {
          kind: "request_item_verdicts",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            prompt: "Review release checklist items",
            verdicts: ["approve", "reject"],
            requireReasonOn: ["reject"],
            items: [
              { id: "schema", label: "Schema migration" },
              { id: "cache_ttl", label: "Cache TTL change" },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q09Pub] = await ctx.findInteractionPublications(q09.id);
      const q09Open = q09Pub!.payload.card!.actions![0]!;
      expect(q09Open).toMatchObject({
        type: "callback",
        label: "Review decisions",
      });
      if (q09Open.type !== "callback") throw new Error("Expected callback");

      let q09Modal: ModalElement | null = null;
      await ctx.dispatchCardAction({
        actionId: q09Open.actionId,
        messageId: q09Pub!.providerMessageId!,
        value: q09.id,
        openModal: async (modal) => {
          q09Modal = modal;
          return { viewId: "q09-dialog" };
        },
      });
      const radioFields = q09Modal!.children.filter(
        (child) => child.type === "radio_select",
      );
      const reasonFields = q09Modal!.children.filter(
        (child) => child.type === "text_input",
      );
      expect(radioFields).toHaveLength(2);
      expect(reasonFields).toHaveLength(2);

      const schemaApprove = radioFields[0]!.options.find(
        (opt) => opt.label === "Approve",
      )!.value;
      const cacheReject = radioFields[1]!.options.find(
        (opt) => opt.label === "Reject",
      )!.value;

      // Missing required reason on reject -> action:update preserving radio selections!
      const missingReason = await ctx.dispatchModalSubmit({
        callbackId: q09Modal!.callbackId,
        values: {
          [radioFields[0]!.id]: schemaApprove,
          [reasonFields[0]!.id]: "Safe additive column",
          [radioFields[1]!.id]: cacheReject,
          [reasonFields[1]!.id]: "",
        },
      });
      expect(missingReason).toMatchObject({
        action: "update",
        modal: expect.objectContaining({ callbackId: q09Modal!.callbackId }),
      });
      if (missingReason?.action !== "update") {
        throw new Error("Expected action:update on missing reject reason");
      }
      expect(missingReason.modal.children).toContainEqual(
        expect.objectContaining({
          type: "radio_select",
          id: radioFields[1]!.id,
          initialOption: cacheReject,
        }),
      );

      // 2nd submit with reason + duplicate replay
      const validQ09Values = {
        [radioFields[0]!.id]: schemaApprove,
        [reasonFields[0]!.id]: "Safe additive column",
        [radioFields[1]!.id]: cacheReject,
        [reasonFields[1]!.id]: "Keep 5m TTL during peak traffic",
      };
      expect(
        await ctx.dispatchModalSubmit({
          callbackId: q09Modal!.callbackId,
          includeRelatedContext: false,
          values: validQ09Values,
        }),
      ).toEqual({ action: "clear" });
      expect(
        await ctx.dispatchModalSubmit({
          callbackId: q09Modal!.callbackId,
          includeRelatedContext: false,
          values: validQ09Values,
        }),
      ).toEqual({ action: "clear" });

      await vi.waitFor(async () => {
        const pubs = await ctx.findInteractionPublications(q09.id);
        expect(
          pubs.some(
            (row) =>
              row.id !== q09Pub!.id &&
              row.state === "published" &&
              row.payload.card?.body?.includes(
                "Cache TTL change: reject — Keep 5m TTL during peak traffic",
              ),
          ),
        ).toBe(true);
      });

      // Q10: multi-proposal suggest_tasks -> empty notice, partial selection child creation, public board URL
      const q10 = await interactions.create(
        issue,
        {
          kind: "suggest_tasks",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            tasks: [
              {
                clientKey: "docs",
                title: "Document Teams Q01-Q11 matrix",
                description: "Add deterministic qualification notes",
              },
              {
                clientKey: "bench",
                title: "Run latency benchmark",
                description: "Optional follow-up benchmark",
              },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q10Pub] = await ctx.findInteractionPublications(q10.id);
      const q10Selection = q10Pub!.payload.card!.selection!;
      expect(q10Pub!.payload.card!.actions).toContainEqual({
        type: "link",
        label: "Revise in Paperclip",
        url: `https://paperclip.example/issues/${issue.id}`,
      });

      ctx.channel.postEphemeral.mockClear();
      await ctx.dispatchCardAction({
        actionId: q10Selection.actionId,
        messageId: q10Pub!.providerMessageId!,
        value: q10.id,
        formValues: { [`pcsv:${q10Selection.actionId}`]: "" },
      });
      expect(ctx.channel.postEphemeral).toHaveBeenCalledWith(
        ctx.teamsActor,
        { markdown: CHAT_NO_TASKS_SELECTED_NOTICE },
        { fallbackToDM: false },
      );

      await ctx.dispatchCardAction({
        actionId: q10Selection.actionId,
        messageId: q10Pub!.providerMessageId!,
        value: q10.id,
        formValues: {
          [`pcsv:${q10Selection.actionId}`]: q10Selection.options[0]!.actionId,
        },
      });
      const companyIssues = await db
        .select()
        .from(issues)
        .where(eq(issues.companyId, ctx.fixture.companyId));
      const createdChild = companyIssues.find(
        (candidate) => candidate.title === "Document Teams Q01-Q11 matrix",
      );
      expect(createdChild).toBeTruthy();
      expect(
        companyIssues.some(
          (candidate) => candidate.title === "Run latency benchmark",
        ),
      ).toBe(false);

      await vi.waitFor(async () => {
        const pubs = await ctx.findInteractionPublications(q10.id);
        expect(
          pubs.some(
            (row) =>
              row.id !== q10Pub!.id &&
              row.state === "published" &&
              row.payload.card?.body?.includes(
                `Document Teams Q01-Q11 matrix\nhttps://paperclip.example/issues/${createdChild!.id}`,
              ),
          ),
        ).toBe(true);
      });

      // Q11: connection_intent -> passive Review connection link never grants access; Not now declines cleanly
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
        idempotencyKey: `teams-conn-${randomUUID()}`,
        payload: {
          version: 1,
          serviceSlug: "notion",
          serviceName: "Notion",
          requestingAgentId: ctx.fixture.assignedAgentId,
          requestingAgentName: "Maya",
          phase: "requested",
        },
      });
      await ctx.service.processPendingPublications();
      const [q11Pub] = await ctx.findInteractionPublications(q11.id);
      expect(q11Pub!.payload.card!.actions).toEqual([
        {
          type: "link",
          label: "Review connection",
          url: `https://paperclip.example/issues/${issue.id}`,
        },
        expect.objectContaining({
          type: "callback",
          label: "Not now",
        }),
      ]);

      ctx.channel.postEphemeral.mockClear();
      const passiveClick = await ctx.dispatchCardAction({
        actionId: "link-0",
        messageId: q11Pub!.providerMessageId!,
        value: q11.id,
      });
      expect(passiveClick.ignoredPassive).toBe(true);
      expect(ctx.channel.postEphemeral).not.toHaveBeenCalled();

      const notNowBtn = q11Pub!.payload.card!.actions![1]!;
      if (notNowBtn.type !== "callback") throw new Error("Expected Not now");
      await ctx.dispatchCardAction({
        actionId: notNowBtn.actionId,
        messageId: q11Pub!.providerMessageId!,
        value: q11.id,
      });

      const connections = await db
        .select()
        .from(toolConnections)
        .where(eq(toolConnections.companyId, ctx.fixture.companyId));
      expect(
        connections.filter((conn) => conn.connectionPurpose !== "channel"),
      ).toEqual([]);

      await vi.waitFor(async () => {
        const pubs = await ctx.findInteractionPublications(q11.id);
        expect(
          pubs.some(
            (row) =>
              row.id !== q11Pub!.id &&
              row.state === "published" &&
              row.payload.card?.body ===
                "Declined: Notion. No access was granted.",
          ),
        ).toBe(true);
      });
      const q11Wakeups = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, ctx.fixture.companyId));
      expect(
        q11Wakeups.filter(
          (w) =>
            (w.payload as { interactionId?: string } | null)?.interactionId ===
            q11.id,
        ),
      ).toEqual([]);
    });

    it("degrades > 25 KB oversized cards to a bounded Paperclip board link and handles mid-dialog viewer demotion without pcff leakage", async () => {
      let pauseBeforePersist = false;
      let persistEnteredResolve!: () => void;
      const persistEntered = new Promise<void>((resolve) => {
        persistEnteredResolve = resolve;
      });
      let releasePersist!: () => void;
      const persistGate = new Promise<void>((resolve) => {
        releasePersist = resolve;
      });

      const ctx = await setupLinkedTeamsConversation({
        questionResolutionPersistBarrier: async () => {
          if (!pauseBeforePersist) return;
          pauseBeforePersist = false;
          persistEnteredResolve();
          await persistGate;
        },
      } as Parameters<typeof setupLinkedTeamsConversation>[0]);
      const interactions = issueThreadInteractionService(db);
      const issue = {
        id: ctx.conversation.issueId,
        companyId: ctx.fixture.companyId,
      };

      // > 25 KB prompt fallback (multiple questions with 3,800-char helpText each)
      const oversized = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          payload: {
            version: 1,
            questions: Array.from({ length: 8 }, (_, idx) => ({
              id: `huge_${idx}`,
              prompt: `Review specification section ${idx + 1}`,
              helpText: "S".repeat(3_800),
              selectionMode: "single" as const,
              options: [
                { id: "yes", label: "Approve" },
                { id: "no", label: "Revise" },
              ],
            })),
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [oversizedPub] = await ctx.findInteractionPublications(
        oversized.id,
      );
      expect(oversizedPub!.payload.card!.actions).toEqual([
        {
          type: "link",
          label: "Open in Paperclip",
          url: `https://paperclip.example/issues/${issue.id}`,
        },
      ]);
      const oversizedTokens = (
        await db
          .select()
          .from(chatActions)
          .where(eq(chatActions.endpointId, ctx.endpoint.id))
      ).filter((row) => row.payload.interactionId === oversized.id);
      expect(oversizedTokens).toEqual([]);

      const oversizedWire = teamsPublicationCard(
        oversizedPub!.payload as SafeChatPublicationPayload,
      )!.paperclipTeamsAdaptiveCard;
      expect(
        serializedTeamsAdaptiveCardBytes(oversizedWire),
      ).toBeLessThanOrEqual(TEAMS_MAX_SERIALIZED_CARD_BYTES);
      expect(JSON.stringify(oversizedWire)).toContain(
        TEAMS_OVERSIZED_CARD_NOTICE,
      );

      // Mid-dialog viewer demotion race -> returns clean action:update denial modal + Close returns action:clear
      const racedQuestion = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          payload: {
            version: 1,
            questions: [
              {
                id: "secret_note",
                prompt: "Deployment note",
                selectionMode: "single",
                allowOther: true,
                options: [{ id: "text", label: "Note", freeText: true }],
              },
            ],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [racedPub] = await ctx.findInteractionPublications(
        racedQuestion.id,
      );
      const racedOpen = racedPub!.payload.card!.actions![0]!;
      if (racedOpen.type !== "callback") throw new Error("Expected Respond");

      let racedModal: ModalElement | null = null;
      await ctx.dispatchCardAction({
        actionId: racedOpen.actionId,
        messageId: racedPub!.providerMessageId!,
        value: racedQuestion.id,
        openModal: async (modal) => {
          racedModal = modal;
          return { viewId: "raced-dialog" };
        },
      });
      const racedField = racedModal!.children.find(
        (child) => child.type === "text_input",
      )!;

      pauseBeforePersist = true;
      const pendingSubmit = ctx.dispatchModalSubmit({
        callbackId: racedModal!.callbackId,
        values: { [racedField.id]: "Attempted note during demotion" },
      });
      await persistEntered;
      await db
        .update(companyMemberships)
        .set({ membershipRole: "viewer", updatedAt: new Date() })
        .where(
          and(
            eq(companyMemberships.companyId, ctx.fixture.companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, ctx.linkedUserId),
          ),
        );
      releasePersist();

      const deniedResponse = await pendingSubmit;
      expect(deniedResponse).toMatchObject({
        action: "update",
        modal: expect.objectContaining({
          callbackId: "pcfd:close",
          title: "Form unavailable",
          submitLabel: "Close",
        }),
      });
      expect(JSON.stringify(deniedResponse)).not.toContain("pcff:");
      expect(
        (
          await db
            .select()
            .from(issueThreadInteractions)
            .where(eq(issueThreadInteractions.id, racedQuestion.id))
        )[0]?.status,
      ).toBe("pending");

      const deliveriesBeforeClose = await db
        .select()
        .from(chatDeliveries)
        .where(eq(chatDeliveries.endpointId, ctx.endpoint.id));
      const closeAck = await ctx.dispatchModalSubmit({
        callbackId: "pcfd:close",
        values: {},
      });
      expect(closeAck).toEqual({ action: "clear" });
      const deliveriesAfterClose = await db
        .select()
        .from(chatDeliveries)
        .where(eq(chatDeliveries.endpointId, ctx.endpoint.id));
      expect(deliveriesAfterClose).toHaveLength(deliveriesBeforeClose.length);
    });
  },
);

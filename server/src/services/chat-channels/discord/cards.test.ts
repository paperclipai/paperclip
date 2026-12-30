import { describe, expect, it } from "vitest";
import { encodeDiscordCustomId } from "@chat-adapter/discord";
import type { ActionEvent } from "chat";
import type {
  AskUserQuestionsInteraction,
  SafeChatPublicationPayload,
} from "@paperclipai/shared";
import {
  DISCORD_MAX_ACTION_ROWS,
  DISCORD_MAX_BUTTON_LABEL_CHARS,
  DISCORD_MAX_EMBED_DESCRIPTION_CHARS,
  DISCORD_MAX_EMBED_TITLE_CHARS,
  DISCORD_MAX_EMBED_TOTAL_CHARS,
  DISCORD_MAX_SELECT_DESCRIPTION_CHARS,
  DISCORD_MAX_SELECT_LABEL_CHARS,
  DISCORD_MAX_SELECT_OPTIONS,
  DISCORD_OVERSIZED_CARD_NOTICE,
  discordCardEmbedCharCount,
  discordCardPayloadFromMessage,
  discordMultiSelectControlActionId,
  discordPublicationCard,
  discordSelectionValues,
  normalizeDiscordSelectionAction,
  planDiscordInteractionCardFallback,
  type DiscordActionRowComponent,
  type DiscordButtonComponent,
  type DiscordStringSelectComponent,
} from "./cards.js";
import { createDiscordCardState } from "./card-state.js";
import type { ChatSdkStatePersistence } from "../../chat-sdk-state.js";

function makeMemoryPersistence(): ChatSdkStatePersistence {
  const store = new Map<
    string,
    { value: unknown; version: number; expiresAt: Date | null }
  >();
  return {
    async read(scope, key) {
      const entry = store.get(`${scope.companyId}:${scope.endpointId}:${key}`);
      if (!entry) return null;
      return {
        value: entry.value,
        version: entry.version,
        expiresAt: entry.expiresAt,
      };
    },
    async compareAndSet(input) {
      const fullKey = `${input.companyId}:${input.endpointId}:${input.key}`;
      const existing = store.get(fullKey);
      const currentVersion = existing?.version ?? null;
      if (currentVersion !== input.expectedVersion) return false;
      store.set(fullKey, {
        value: input.value,
        version: (currentVersion ?? 0) + 1,
        expiresAt: input.expiresAt ?? null,
      });
      return true;
    },
    async deleteIfVersion(input) {
      const fullKey = `${input.companyId}:${input.endpointId}:${input.key}`;
      const existing = store.get(fullKey);
      if (!existing || existing.version !== input.expectedVersion) return false;
      store.delete(fullKey);
      return true;
    },
  };
}

function makeInteraction(
  overrides: Partial<AskUserQuestionsInteraction> = {},
): AskUserQuestionsInteraction {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "22222222-2222-4222-8222-222222222222",
    issueId: "33333333-3333-4333-8333-333333333333",
    kind: "ask_user_questions",
    status: "pending",
    title: "Choose deployment target",
    summary: "Pick where to deploy this release.",
    continuationPolicy: "wake_assignee",
    createdByAgentId: "44444444-4444-4444-8444-444444444444",
    createdByUserId: null,
    addresseeUserId: null,
    sourceCommentId: null,
    sourceRunId: null,
    resolvedByAgentId: null,
    resolvedByUserId: null,
    resolvedAt: null,
    createdAt: new Date("2026-12-30T00:00:00.000Z"),
    updatedAt: new Date("2026-12-30T00:00:00.000Z"),
    result: null,
    payload: {
      version: 1,
      title: "Choose deployment target",
      questions: [
        {
          id: "target",
          prompt: "Choose deployment target",
          selectionMode: "single",
          required: true,
          options: [
            { id: "staging", label: "Staging", description: "Safe preview" },
            { id: "prod", label: "Production", description: "Live traffic" },
          ],
        },
      ],
    },
    ...overrides,
  } as AskUserQuestionsInteraction;
}

describe("discord/cards", () => {
  it("renders Q02 short single-choice buttons on 1 ActionRow and strips duplicate title", () => {
    const payload: SafeChatPublicationPayload = {
      classification: "external",
      source: "issue_interaction",
      text: "Choose deployment target",
      interactionId: "11111111-1111-4111-8111-111111111111",
      card: {
        schema: "paperclip.chat_card.v1",
        kind: "question",
        title: "Choose deployment target",
        body: "Choose deployment target\n\nStaging (recommended): Safe preview\nProduction: Live traffic",
        actions: [
          { type: "callback", actionId: "pcq:aaaaaaaaaaaaaaaaaaaaaa", label: "Staging" },
          { type: "callback", actionId: "pcq:bbbbbbbbbbbbbbbbbbbbbb", label: "Production" },
        ],
      },
    };

    const card = discordPublicationCard(payload);
    expect(card).not.toBeNull();
    const wire = discordCardPayloadFromMessage({ card: card! });
    expect(wire).not.toBeNull();
    expect(wire!.embeds).toHaveLength(1);
    expect(wire!.embeds[0]!.title).toBe("Choose deployment target");
    expect(wire!.embeds[0]!.description).toBe(
      "Staging (recommended): Safe preview\nProduction: Live traffic",
    );
    expect(wire!.components).toHaveLength(1);
    expect(wire!.components[0]!.components).toHaveLength(2);
    const firstBtn = wire!.components[0]!.components[0] as DiscordButtonComponent;
    expect(firstBtn.type).toBe(2);
    expect(firstBtn.style).toBe(2);
    if (firstBtn.style !== 5) {
      expect(firstBtn.custom_id).toBe(
        encodeDiscordCustomId(
          "pcq:aaaaaaaaaaaaaaaaaaaaaa",
          "11111111-1111-4111-8111-111111111111",
        ),
      );
    }
  });

  it("renders Q03 inline StringSelect for 6-25 options and paginated StringSelect for 26-100 options", () => {
    const interactionId = "11111111-1111-4111-8111-111111111111";
    const options30 = Array.from({ length: 30 }, (_, index) => ({
      actionId: `pcq:${String(index).padStart(22, "a")}`,
      label: `Region ${index + 1}`,
      description: `Cluster ${index + 1}`,
    }));
    const payload: SafeChatPublicationPayload = {
      classification: "external",
      source: "issue_interaction",
      text: "Choose region",
      interactionId,
      card: {
        schema: "paperclip.chat_card.v1",
        kind: "question",
        title: "Choose region",
        body: "Select the target region.",
        actions: [],
        selection: {
          actionId: `pcs:${interactionId}`,
          label: "Choose an answer",
          prevActionId: "pcq:prev000000000000000000",
          nextActionId: "pcq:next000000000000000000",
          options: options30,
        },
      },
    };

    const page1 = discordCardPayloadFromMessage({
      card: discordPublicationCard(payload, { page: 0 })!,
    })!;
    expect(page1.components).toHaveLength(2);
    const select1 = page1.components[0]!.components[0] as DiscordStringSelectComponent;
    expect(select1.type).toBe(3);
    expect(select1.min_values).toBe(1);
    expect(select1.max_values).toBe(1);
    expect(select1.options).toHaveLength(DISCORD_MAX_SELECT_OPTIONS);
    expect(select1.options[0]!.label).toBe("Region 1");
    expect(select1.options[24]!.label).toBe("Region 25");
    const nav1 = page1.components[1]!.components as DiscordButtonComponent[];
    expect(nav1[0]!.label).toBe("← Previous");
    expect(nav1[0]!.disabled).toBe(true);
    expect(nav1[1]!.label).toBe("Next →");
    expect(nav1[1]!.disabled).toBe(false);
    expect(page1.embeds[0]!.footer?.text).toContain("Page 1 of 2 (1–25 of 30)");

    const page2 = discordCardPayloadFromMessage({
      card: discordPublicationCard(payload, { page: 1 })!,
    })!;
    const select2 = page2.components[0]!.components[0] as DiscordStringSelectComponent;
    expect(select2.options).toHaveLength(5);
    expect(select2.options[0]!.label).toBe("Region 26");
    const nav2 = page2.components[1]!.components as DiscordButtonComponent[];
    expect(nav2[0]!.disabled).toBe(false);
    expect(nav2[1]!.disabled).toBe(true);
    expect(page2.embeds[0]!.footer?.text).toContain("Page 2 of 2 (26–30 of 30)");
  });

  it("renders Q08 checklist with default: true pre-selected options and Save checks / Reject buttons", () => {
    const interactionId = "11111111-1111-4111-8111-111111111111";
    const submitId = "pcq:submit0000000000000000";
    const payload: SafeChatPublicationPayload = {
      classification: "external",
      source: "issue_interaction",
      text: "Release checklist",
      interactionId,
      card: {
        schema: "paperclip.chat_card.v1",
        kind: "confirmation",
        title: "Release checklist",
        body: "Select 1-2 checks.",
        actions: [
          {
            type: "callback",
            actionId: "pcq:reject0000000000000000",
            label: "Reject",
            style: "danger",
          },
        ],
        selection: {
          actionId: submitId,
          label: "Select checks",
          multiple: true,
          submitLabel: "Save checks",
          options: [
            {
              actionId: "pcq:opt1000000000000000000",
              label: "Staging",
              selected: true,
            },
            {
              actionId: "pcq:opt2000000000000000000",
              label: "Canary",
              selected: false,
            },
          ],
        },
      },
    };

    const wire = discordCardPayloadFromMessage({
      card: discordPublicationCard(payload)!,
    })!;
    expect(wire.components).toHaveLength(2);
    const select = wire.components[0]!.components[0] as DiscordStringSelectComponent;
    expect(select.type).toBe(3);
    expect(select.min_values).toBe(0);
    expect(select.max_values).toBe(2);
    expect(select.custom_id).toBe(
      encodeDiscordCustomId(
        discordMultiSelectControlActionId(submitId),
        `${interactionId}:p0`,
      ),
    );
    expect(select.options[0]!.default).toBe(true);
    expect(select.options[1]!.default).toBeUndefined();

    const buttons = wire.components[1]!.components as DiscordButtonComponent[];
    expect(buttons[0]!.label).toBe("Save checks");
    expect(buttons[0]!.style).toBe(1);
    expect(buttons[1]!.label).toBe("Reject");
    expect(buttons[1]!.style).toBe(4);
  });

  it("renders Q11 connection request with passive style-5 link button and Not now callback button", () => {
    const payload: SafeChatPublicationPayload = {
      classification: "external",
      source: "issue_interaction",
      text: "Connect Notion",
      interactionId: "11111111-1111-4111-8111-111111111111",
      card: {
        schema: "paperclip.chat_card.v1",
        kind: "status",
        title: "Connection request: Notion",
        body: "Agent requested read access to Notion.",
        actions: [
          {
            type: "link",
            label: "Review connection",
            url: "https://paperclip.example.com/issues/1",
          },
          {
            type: "callback",
            actionId: "pcq:decline000000000000000",
            label: "Not now",
            style: "default",
          },
        ],
      },
    };
    const wire = discordCardPayloadFromMessage({
      card: discordPublicationCard(payload)!,
    })!;
    expect(wire.components).toHaveLength(1);
    const [linkBtn, declineBtn] = wire.components[0]!
      .components as DiscordButtonComponent[];
    expect(linkBtn!.style).toBe(5);
    if (linkBtn!.style === 5) {
      expect(linkBtn!.url).toBe("https://paperclip.example.com/issues/1");
    }
    expect(declineBtn!.style).toBe(2);
    expect(declineBtn!.label).toBe("Not now");
  });

  it("enforces code-point-safe label and option limits without splitting surrogate pairs", () => {
    const emojiLabel = "🚀".repeat(120);
    const payload: SafeChatPublicationPayload = {
      classification: "external",
      source: "issue_interaction",
      text: "Emoji test",
      interactionId: "11111111-1111-4111-8111-111111111111",
      card: {
        schema: "paperclip.chat_card.v1",
        kind: "question",
        title: "✨".repeat(300),
        body: "Pick one",
        actions: [
          {
            type: "callback",
            actionId: "pcq:emoji00000000000000000",
            label: emojiLabel,
          },
        ],
        selection: {
          actionId: "pcs:11111111-1111-4111-8111-111111111111",
          label: "Choose",
          options: [
            {
              actionId: "pcq:emojiopt00000000000000",
              label: emojiLabel,
              description: emojiLabel,
            },
          ],
        },
      },
    };

    const wire = discordCardPayloadFromMessage({
      card: discordPublicationCard(payload)!,
    })!;
    expect(Array.from(wire.embeds[0]!.title!).length).toBe(
      DISCORD_MAX_EMBED_TITLE_CHARS,
    );
    const select = wire.components[0]!.components[0] as DiscordStringSelectComponent;
    expect(Array.from(select.options[0]!.label).length).toBe(
      DISCORD_MAX_SELECT_LABEL_CHARS,
    );
    expect(Array.from(select.options[0]!.description!).length).toBe(
      DISCORD_MAX_SELECT_DESCRIPTION_CHARS,
    );
    const btn = (wire.components[1] as DiscordActionRowComponent)
      .components[0] as DiscordButtonComponent;
    expect(Array.from(btn.label).length).toBe(DISCORD_MAX_BUTTON_LABEL_CHARS);
    // Verify no broken UTF-16 surrogates
    expect(btn.label).toBe("🚀".repeat(DISCORD_MAX_BUTTON_LABEL_CHARS));
  });

  it("degrades oversized body or >5 ActionRows deterministically to excerpt + notice + Open in Paperclip link", () => {
    const hugeBody = "A".repeat(DISCORD_MAX_EMBED_DESCRIPTION_CHARS + 500);
    const interaction = makeInteraction({ summary: hugeBody });
    const plan = planDiscordInteractionCardFallback({
      interaction,
      requiresBoard: false,
      taskUrl: "https://paperclip.example.com/issues/33333333-3333-4333-8333-333333333333",
      title: "Choose deployment target",
      body: hugeBody,
      actions: [
        { type: "callback", actionId: "pcq:aaaaaaaaaaaaaaaaaaaaaa", label: "Staging" },
      ],
      selection: undefined,
    });

    expect(plan.exceedsBudget).toBe(true);
    expect(plan.selection).toBeUndefined();
    expect(plan.body).toContain(DISCORD_OVERSIZED_CARD_NOTICE);
    expect(Array.from(plan.body).length).toBeLessThanOrEqual(
      DISCORD_MAX_EMBED_DESCRIPTION_CHARS,
    );
    expect(plan.actions).toEqual([
      {
        type: "link",
        label: "Open in Paperclip",
        url: "https://paperclip.example.com/issues/33333333-3333-4333-8333-333333333333",
      },
    ]);

    const rendered = discordPublicationCard({
      classification: "external",
      source: "issue_interaction",
      text: plan.body,
      interactionId: interaction.id,
      card: {
        schema: "paperclip.chat_card.v1",
        kind: "question",
        title: "Choose deployment target",
        body: plan.body,
        actions: plan.actions,
      },
    });
    const wire = discordCardPayloadFromMessage({ card: rendered! })!;
    expect(discordCardEmbedCharCount(wire.embeds)).toBeLessThanOrEqual(
      DISCORD_MAX_EMBED_TOTAL_CHARS,
    );
    expect(wire.components.length).toBeLessThanOrEqual(DISCORD_MAX_ACTION_ROWS);
  });

  it("normalizes Discord StringSelect single-select and multi-select callbacks safely", () => {
    const interactionId = "11111111-1111-4111-8111-111111111111";
    const singleEvent = {
      actionId: `pcs:${interactionId}`,
      value: "pcq:opt1000000000000000000",
      raw: {
        data: {
          component_type: 3,
          custom_id: encodeDiscordCustomId(`pcs:${interactionId}`, interactionId),
          values: ["pcq:opt1000000000000000000"],
        },
      },
    } as unknown as ActionEvent;

    const normalizedSingle = normalizeDiscordSelectionAction(singleEvent);
    expect(normalizedSingle.actionId).toBe("pcq:opt1000000000000000000");
    expect(normalizedSingle.value).toBe(interactionId);

    const submitId = "pcq:submit0000000000000000";
    const multiEvent = {
      actionId: discordMultiSelectControlActionId(submitId),
      value: "pcq:opt1000000000000000000",
      raw: {
        data: {
          component_type: 3,
          custom_id: encodeDiscordCustomId(
            discordMultiSelectControlActionId(submitId),
            interactionId,
          ),
          values: ["pcq:opt1000000000000000000", "pcq:opt2000000000000000000"],
        },
      },
    } as unknown as ActionEvent;

    const normalizedMulti = normalizeDiscordSelectionAction(multiEvent);
    expect(normalizedMulti.actionId).toBe(
      discordMultiSelectControlActionId(submitId),
    );
    expect(normalizedMulti.value).toBe(interactionId);
    expect(discordSelectionValues(multiEvent)).toEqual([
      "pcq:opt1000000000000000000",
      "pcq:opt2000000000000000000",
    ]);

    const forgedEvent = {
      actionId: `pcs:${interactionId}`,
      value: "not-an-opaque-token",
      raw: {
        data: {
          component_type: 3,
          custom_id: encodeDiscordCustomId(`pcs:${interactionId}`, interactionId),
          values: ["not-an-opaque-token"],
        },
      },
    } as unknown as ActionEvent;
    expect(discordSelectionValues(forgedEvent)).toBeUndefined();
    expect(normalizeDiscordSelectionAction(forgedEvent).actionId).toBe(
      `pcs:${interactionId}`,
    );
  });

  it("persists cross-page multi-select selections and page turns via createDiscordCardState", async () => {
    const persistence = makeMemoryPersistence();
    const state = createDiscordCardState(persistence);
    const options30 = Array.from({ length: 30 }, (_, index) => ({
      actionId: `pcq:${String(index).padStart(22, "b")}`,
      label: `Option ${index + 1}`,
      selected: index === 0,
    }));
    const payload: SafeChatPublicationPayload = {
      classification: "external",
      source: "issue_interaction",
      text: "Multi",
      interactionId: "11111111-1111-4111-8111-111111111111",
      card: {
        schema: "paperclip.chat_card.v1",
        kind: "question",
        title: "Multi",
        body: "Pick options",
        actions: [],
        selection: {
          actionId: "pcq:submit0000000000000000",
          label: "Choose one or more",
          multiple: true,
          submitLabel: "Submit answer",
          prevActionId: "pcq:prev000000000000000000",
          nextActionId: "pcq:next000000000000000000",
          options: options30,
        },
      },
    };

    // Initial defaults before any click
    expect(
      await state.resolveSelectionValues({
        companyId: "c1",
        endpointId: "e1",
        publicationId: "p1",
        payload,
      }),
    ).toEqual([options30[0]!.actionId]);

    // Select option 2 on page 0
    await state.applyPageSelectionUpdate({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "p1",
      payload,
      pageSelectedTokens: [options30[0]!.actionId, options30[1]!.actionId],
      sourcePage: 0,
    });

    // Turn to page 1 and select option 26
    const page1Mutation = await state.applyPageTurn({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "p1",
      payload,
      direction: "next",
      sourcePage: 0,
    });
    expect(page1Mutation.state.page).toBe(1);

    await state.applyPageSelectionUpdate({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "p1",
      payload,
      pageSelectedTokens: [options30[25]!.actionId],
      sourcePage: 1,
    });

    expect(
      await state.resolveSelectionValues({
        companyId: "c1",
        endpointId: "e1",
        publicationId: "p1",
        payload,
      }),
    ).toEqual([
      options30[0]!.actionId,
      options30[1]!.actionId,
      options30[25]!.actionId,
    ]);

    // A delayed empty selection from page 0 arriving while viewing page 1
    // clears only page 0 choices and preserves both page 1 and page 1 choices.
    const delayedEmptyPage0 = await state.applyPageSelectionUpdate({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "p1",
      payload,
      pageSelectedTokens: [],
      sourcePage: 0,
    });
    expect(delayedEmptyPage0.state.page).toBe(1);
    expect(
      await state.resolveSelectionValues({
        companyId: "c1",
        endpointId: "e1",
        publicationId: "p1",
        payload,
      }),
    ).toEqual([options30[25]!.actionId]);

    // Rolling back a failed page turn restores the prior page so a retry
    // does not skip ahead.
    const failedPrev = await state.applyPageTurn({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "p1",
      payload,
      direction: "prev",
      sourcePage: 1,
    });
    expect(failedPrev.state.page).toBe(0);
    const rolledBack = await state.rollbackState({
      companyId: "c1",
      endpointId: "e1",
      publicationId: "p1",
      writtenVersion: failedPrev.version,
      previousState: failedPrev.previousState,
    });
    expect(rolledBack).toBe(true);
    expect((await state.loadState("c1", "e1", "p1"))?.page).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import { createChatSdkEndpointRuntime } from "../../chat-sdk-runtime.js";
import type {
  ChatSdkStatePersistence,
  ChatSdkStateRecord,
} from "../../chat-sdk-state.js";
import { projectSafeChatPublication } from "../../chat-publication-projection.js";
import {
  isPassiveTeamsAction,
  normalizeTeamsSelectionAction,
  serializedTeamsAdaptiveCardBytes,
  TEAMS_MAX_SERIALIZED_CARD_BYTES,
  TEAMS_OVERSIZED_CARD_NOTICE,
  teamsAdaptiveCardFromMessage,
  teamsCardRequiresBoardFallback,
  teamsInteractionRequiresBoard,
  teamsPublicationCard,
  teamsSelectionValues,
  type TeamsAdaptiveCardChoiceSet,
  type TeamsAdaptiveCardPayload,
} from "./cards.js";

function memoryPersistence(): ChatSdkStatePersistence {
  const rows = new Map<string, ChatSdkStateRecord>();
  const keyFor = (input: {
    companyId: string;
    endpointId: string;
    key: string;
  }) => `${input.companyId}:${input.endpointId}:${input.key}`;
  return {
    async compareAndSet(input) {
      const key = keyFor(input);
      const current = rows.get(key) ?? null;
      if ((current?.version ?? null) !== input.expectedVersion) return false;
      rows.set(key, {
        value: input.value,
        expiresAt: input.expiresAt,
        version: (current?.version ?? 0) + 1,
      });
      return true;
    },
    async deleteIfVersion(input) {
      const key = keyFor(input);
      if (rows.get(key)?.version !== input.expectedVersion) return false;
      rows.delete(key);
      return true;
    },
    async read(scope, key) {
      return rows.get(keyFor({ ...scope, key })) ?? null;
    },
  };
}

describe("Microsoft Teams Adaptive Card wire payloads", () => {
  it("strips duplicate title paragraphs and renders <= 5 choices as direct Action.Submit buttons (Q02)", () => {
    const payload = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text: "Which runtime should we ship?",
      interaction: {
        id: "interaction-q02",
        card: {
          kind: "question",
          title: "Which runtime should we ship?",
          body: "Which runtime should we ship?\n\n- Native Runner (recommended): Isolated container\n- Legacy Adapter: Process mode",
          actions: [
            { type: "callback", actionId: "pcq:opt_native", label: "Native Runner" },
            { type: "callback", actionId: "pcq:opt_legacy", label: "Legacy Adapter" },
          ],
        },
      },
    });

    const rendered = teamsPublicationCard(payload)!;
    const wire = rendered.paperclipTeamsAdaptiveCard;
    expect(wire).toMatchObject({
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
      type: "AdaptiveCard",
      version: "1.4",
    });
    expect(
      JSON.stringify(wire.body).match(/Which runtime should we ship\?/g),
    ).toHaveLength(1);
    expect(wire.body).toContainEqual(
      expect.objectContaining({
        type: "TextBlock",
        text: expect.stringContaining("Native Runner (recommended): Isolated container"),
      }),
    );
    expect(wire.actions).toEqual([
      {
        type: "Action.Submit",
        title: "Native Runner",
        data: { actionId: "pcq:opt_native", value: "interaction-q02" },
      },
      {
        type: "Action.Submit",
        title: "Legacy Adapter",
        data: { actionId: "pcq:opt_legacy", value: "interaction-q02" },
      },
    ]);
  });

  it("renders > 5 single-select options as an inline compact Input.ChoiceSet without opening a modal (Q03)", () => {
    const payload = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text: "Choose a deployment region",
      interaction: {
        id: "interaction-q03",
        card: {
          kind: "question",
          title: "Which deployment region?",
          body: "Which deployment region?\n\nPick the primary region.",
          selection: {
            actionId: "pcs:interaction-q03",
            label: "Choose an answer",
            options: Array.from({ length: 13 }, (_, index) => ({
              actionId: `pcq:region_${index}`,
              label:
                index === 0
                  ? "us-east-1 (recommended)"
                  : `region-${index + 1}`,
              ...(index === 0 ? { description: "Lowest latency" } : {}),
            })),
          },
        },
      },
    });

    const wire = teamsPublicationCard(payload)!.paperclipTeamsAdaptiveCard;
    const choiceSet = wire.body.find(
      (element): element is TeamsAdaptiveCardChoiceSet =>
        element.type === "Input.ChoiceSet",
    );
    expect(choiceSet).toMatchObject({
      type: "Input.ChoiceSet",
      id: "pcsv:pcs:interaction-q03",
      style: "compact",
      isMultiSelect: false,
      isRequired: true,
    });
    expect(choiceSet?.choices).toHaveLength(13);
    expect(choiceSet?.choices[0]).toEqual({
      title: "us-east-1 (recommended) — Lowest latency",
      value: "pcq:region_0",
    });
    expect(wire.actions).toEqual([
      {
        type: "Action.Submit",
        title: "Submit answer",
        style: "positive",
        data: {
          actionId: "pcs:interaction-q03",
          value: "interaction-q03",
        },
      },
    ]);
  });

  it("renders multi-select questions as expanded checkboxes for <= 10 options and compact multiselect for > 10 (Q04)", () => {
    const makeMultiPayload = (count: number) =>
      projectSafeChatPublication({
        classification: "external",
        source: "issue_interaction",
        text: "Select target platforms",
        interaction: {
          id: `interaction-q04-${count}`,
          card: {
            kind: "question",
            title: "Target platforms?",
            selection: {
              actionId: "pcq:multi_submit_token_1234",
              label: "Choose one or more",
              multiple: true,
              submitLabel: "Submit answer",
              options: Array.from({ length: count }, (_, index) => ({
                actionId: `pcq:plat_${index}`,
                label: `Platform ${index + 1}`,
              })),
            },
          },
        },
      });

    const smallWire = teamsPublicationCard(makeMultiPayload(4))!
      .paperclipTeamsAdaptiveCard;
    const smallChoiceSet = smallWire.body.find(
      (el): el is TeamsAdaptiveCardChoiceSet => el.type === "Input.ChoiceSet",
    );
    expect(smallChoiceSet).toMatchObject({
      type: "Input.ChoiceSet",
      id: "pcsv:pcq:multi_submit_token_1234",
      isMultiSelect: true,
      style: "expanded",
    });

    const largeWire = teamsPublicationCard(makeMultiPayload(14))!
      .paperclipTeamsAdaptiveCard;
    const largeChoiceSet = largeWire.body.find(
      (el): el is TeamsAdaptiveCardChoiceSet => el.type === "Input.ChoiceSet",
    );
    expect(largeChoiceSet).toMatchObject({
      type: "Input.ChoiceSet",
      isMultiSelect: true,
      style: "compact",
    });
  });

  it("pairs inline choices with a task/fetch Other… dialog opener that bypasses Input.ChoiceSet validation (Q05)", () => {
    const openToken = `pcf:${"A".repeat(22)}`;
    const payload = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text: "Choose a database",
      interaction: {
        id: "interaction-q05",
        card: {
          kind: "question",
          title: "Which database?",
          actions: [
            { type: "callback", actionId: openToken, label: "Other…" },
          ],
          selection: {
            actionId: "pcs:interaction-q05",
            label: "Choose an answer",
            options: Array.from({ length: 6 }, (_, index) => ({
              actionId: `pcq:db_${index}`,
              label: `DB ${index + 1}`,
            })),
          },
        },
      },
    });

    const wire = teamsPublicationCard(payload)!.paperclipTeamsAdaptiveCard;
    expect(wire.actions).toEqual([
      {
        type: "Action.Submit",
        title: "Submit answer",
        style: "positive",
        data: { actionId: "pcs:interaction-q05", value: "interaction-q05" },
      },
      {
        type: "Action.Submit",
        title: "Other…",
        associatedInputs: "none",
        data: {
          actionId: openToken,
          value: "interaction-q05",
          msteams: { type: "task/fetch" },
        },
      },
    ]);
  });

  it("renders confirmation, pre-populated checklist, task suggestions, and passive connection review safely (Q07, Q08, Q10, Q11)", () => {
    const checklistPayload = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text: "Pre-deploy checks",
      interaction: {
        id: "interaction-q08",
        card: {
          kind: "status",
          title: "Verify release gates",
          actions: [
            {
              type: "callback",
              actionId: "pcq:reject_checks",
              label: "Reject",
              style: "danger",
            },
          ],
          selection: {
            actionId: "pcq:save_checks",
            label: "Select checks",
            multiple: true,
            submitLabel: "Save checks",
            options: [
              { actionId: "pcq:chk_1", label: "Migrations", selected: true },
              { actionId: "pcq:chk_2", label: "Rollback plan", selected: false },
              { actionId: "pcq:chk_3", label: "Canary smoke", selected: true },
            ],
          },
        },
      },
    });

    const checklistWire = teamsPublicationCard(checklistPayload)!
      .paperclipTeamsAdaptiveCard;
    const choiceSet = checklistWire.body.find(
      (el): el is TeamsAdaptiveCardChoiceSet => el.type === "Input.ChoiceSet",
    );
    expect(choiceSet).toMatchObject({
      isMultiSelect: true,
      style: "expanded",
      value: "pcq:chk_1,pcq:chk_3",
    });
    expect(checklistWire.actions).toEqual([
      {
        type: "Action.Submit",
        title: "Save checks",
        style: "positive",
        data: { actionId: "pcq:save_checks", value: "interaction-q08" },
      },
      {
        type: "Action.Submit",
        title: "Reject",
        style: "destructive",
        associatedInputs: "none",
        data: { actionId: "pcq:reject_checks", value: "interaction-q08" },
      },
    ]);

    const connectionPayload = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text: "Connect Notion",
      interaction: {
        id: "interaction-q11",
        card: {
          kind: "status",
          title: "Connection requested",
          body: "Maya needs Notion access.",
          actions: [
            {
              type: "link",
              label: "Review connection",
              url: "https://paperclip.example/issues/task-11",
            },
            {
              type: "link",
              label: "Unsafe localhost link",
              url: "http://127.0.0.1:3100/api/internal",
            },
            {
              type: "callback",
              actionId: "pcq:decline_conn",
              label: "Not now",
            },
          ],
        },
      },
    });

    const connectionWire = teamsPublicationCard(connectionPayload)!
      .paperclipTeamsAdaptiveCard;
    expect(connectionWire.actions).toEqual([
      {
        type: "Action.OpenUrl",
        title: "Review connection",
        url: "https://paperclip.example/issues/task-11",
      },
      {
        type: "Action.Submit",
        title: "Not now",
        data: { actionId: "pcq:decline_conn", value: "interaction-q11" },
      },
    ]);
    expect(isPassiveTeamsAction({ actionId: "link-0" })).toBe(true);
    expect(isPassiveTeamsAction({ actionId: "pcsv:pcq:save_checks" })).toBe(true);
    expect(isPassiveTeamsAction({ actionId: "pcq:decline_conn" })).toBe(false);
    expect(isPassiveTeamsAction({})).toBe(false);
  });

  it("retains the complete body paragraph when a 151-160 character confirmation title is shortened to 150 characters", () => {
    const longPrompt = `${"Approve production database failover for ".padEnd(140, "x")} region-us-west?`;
    expect(longPrompt.length).toBeGreaterThan(150);
    expect(longPrompt.length).toBeLessThanOrEqual(160);
    const payload = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text: longPrompt,
      interaction: {
        id: "interaction-long-confirm",
        card: {
          kind: "confirmation",
          title: longPrompt,
          body: longPrompt,
          actions: [
            { type: "callback", actionId: "pcq:accept", label: "Accept", style: "primary" },
            { type: "callback", actionId: "pcq:reject", label: "Reject", style: "danger" },
          ],
        },
      },
    });

    const wire = teamsPublicationCard(payload)!.paperclipTeamsAdaptiveCard;
    const bodyTexts = wire.body
      .filter((el) => el.type === "TextBlock")
      .map((el) => el.text);
    expect(bodyTexts).toContain(longPrompt);
  });

  it.each([120, 26_000, 45_000])(
    "enforces the < 24.5 KB Teams Adaptive Card byte ceiling for %i-character prompts without silent truncation",
    (length) => {
      const unit = length === 45_000 ? "😀" : "Q";
      const body = unit.repeat(length);
      const payload = projectSafeChatPublication({
        classification: "external",
        source: "issue_interaction",
        text: "Open the task in Paperclip: https://paperclip.example/issues/task-oversized",
        interaction: {
          id: "interaction-oversized",
          card: {
            kind: "question",
            title: "😀".repeat(160),
            body,
            actions: [
              {
                type: "callback",
                actionId: "pcq:opt_1",
                label: "Approve",
              },
              {
                type: "link",
                label: "Open in Paperclip",
                url: "https://paperclip.example/issues/task-oversized",
              },
            ],
          },
        },
      });

      const wire = teamsPublicationCard(payload)!.paperclipTeamsAdaptiveCard;
      const bytes = serializedTeamsAdaptiveCardBytes(wire);
      expect(bytes).toBeLessThanOrEqual(TEAMS_MAX_SERIALIZED_CARD_BYTES);
      expect(bytes).toBeLessThan(28_000);

      const serialized = JSON.stringify(wire);
      expect(serialized).toContain("https://paperclip.example/issues/task-oversized");
      if (teamsInteractionRequiresBoard(body)) {
        expect(serialized).toContain(TEAMS_OVERSIZED_CARD_NOTICE);
        expect(wire.actions).toEqual([
          {
            type: "Action.OpenUrl",
            title: "Open in Paperclip",
            url: "https://paperclip.example/issues/task-oversized",
          },
        ]);
      } else {
        expect(serialized).not.toContain(TEAMS_OVERSIZED_CARD_NOTICE);
      }
    },
  );

  it("flags option-heavy cards that exceed 24.5 KB so publication creation falls back to the board link cleanly", () => {
    const heavyOptions = Array.from({ length: 95 }, (_, index) => ({
      actionId: `pcq:${String(index).padStart(22, "0")}`,
      label: `Option ${index + 1} ${"X".repeat(70)}`,
      description: `Detailed explanation ${"Y".repeat(90)}`,
    }));

    expect(
      teamsCardRequiresBoardFallback({
        interactionId: "interaction-heavy-options",
        card: {
          title: "Choose a configuration profile",
          body: `Review all profiles carefully before selecting.\n\n${"Context paragraph. ".repeat(300)}`,
          actions: [],
          selection: {
            actionId: "pcs:interaction-heavy-options",
            label: "Choose an answer",
            options: heavyOptions,
          },
        },
      }),
    ).toBe(true);
  });
});

describe("Microsoft Teams Input.ChoiceSet callback normalization", () => {
  it("normalizes single-select ChoiceSet submissions across adaptiveCard/action and message envelopes", () => {
    const invokeEvent = {
      actionId: "pcs:interaction-1",
      value: "interaction-1",
      raw: {
        value: {
          action: {
            data: {
              actionId: "pcs:interaction-1",
              value: "interaction-1",
              "pcsv:pcs:interaction-1": "pcq:selected_option_token",
            },
          },
        },
      },
    } as unknown as Parameters<typeof normalizeTeamsSelectionAction>[0];

    expect(normalizeTeamsSelectionAction(invokeEvent)).toMatchObject({
      actionId: "pcq:selected_option_token",
      value: "interaction-1",
    });

    const messageSubmitEvent = {
      actionId: "pcs:interaction-1",
      value: "interaction-1",
      raw: {
        value: {
          actionId: "pcs:interaction-1",
          value: "interaction-1",
          "pcsv:pcs:interaction-1": "pcq:selected_option_token",
        },
      },
    } as unknown as Parameters<typeof normalizeTeamsSelectionAction>[0];

    expect(normalizeTeamsSelectionAction(messageSubmitEvent)).toMatchObject({
      actionId: "pcq:selected_option_token",
      value: "interaction-1",
    });

    const emptyEvent = {
      ...messageSubmitEvent,
      raw: {
        value: {
          actionId: "pcs:interaction-1",
          value: "interaction-1",
          "pcsv:pcs:interaction-1": "",
        },
      },
    };
    expect(normalizeTeamsSelectionAction(emptyEvent)).toBe(emptyEvent);

    const injectedMultiToken = {
      ...messageSubmitEvent,
      raw: {
        value: {
          actionId: "pcs:interaction-1",
          value: "interaction-1",
          "pcsv:pcs:interaction-1": "pcq:one,pcq:two",
        },
      },
    };
    expect(normalizeTeamsSelectionAction(injectedMultiToken)).toMatchObject({
      actionId: "pcq:__invalid__",
    });
  });

  it("extracts comma-separated multi-select tokens and fails closed on malformed or duplicate values", () => {
    const mkEvent = (raw: unknown) =>
      ({
        actionId: "pcq:multi_submit",
        raw,
      }) as unknown as Parameters<typeof teamsSelectionValues>[0];

    expect(
      teamsSelectionValues(
        mkEvent({
          value: {
            action: {
              data: {
                actionId: "pcq:multi_submit",
                "pcsv:pcq:multi_submit": "pcq:opt_a, pcq:opt_b",
              },
            },
          },
        }),
      ),
    ).toEqual(["pcq:opt_a", "pcq:opt_b"]);

    expect(
      teamsSelectionValues(
        mkEvent({
          value: {
            actionId: "pcq:multi_submit",
            "pcsv:pcq:multi_submit": "",
          },
        }),
      ),
    ).toEqual([]);

    expect(
      teamsSelectionValues(
        mkEvent({
          value: {
            actionId: "pcq:multi_submit",
          },
        }),
      ),
    ).toEqual([]);

    expect(
      teamsSelectionValues(
        mkEvent({
          value: {
            actionId: "pcq:multi_submit",
            "pcsv:pcq:multi_submit": "pcq:dup,pcq:dup",
          },
        }),
      ),
    ).toBeUndefined();

    expect(
      teamsSelectionValues(
        mkEvent({
          value: {
            actionId: "pcq:multi_submit",
            "pcsv:pcq:multi_submit": ["pcq:opt_a"],
          },
        }),
      ),
    ).toBeUndefined();

    expect(
      teamsSelectionValues(
        mkEvent({
          value: {
            actionId: "pcq:multi_submit",
            "pcsv:pcq:multi_submit": "raw-option-id-without-prefix",
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("delivers raw Adaptive Card Input.ChoiceSet attachments through ChatSdkEndpointRuntime postMessage and editMessage", async () => {
    const runtime = createChatSdkEndpointRuntime({
      callbacks: { onMessage() {} },
      companyId: "company-teams-cards",
      endpointId: "endpoint-teams-cards",
      logger: "silent",
      persistence: memoryPersistence(),
      providerConfig: {
        provider: "microsoft-teams",
        userName: "Paperclip Agent",
        credentials: {
          appId: "00000000-0000-4000-8000-000000000000",
          appPassword: "secret",
        },
      },
    });

    const sentActivities: unknown[] = [];
    const updatedActivities: Array<{ url: string; activity: unknown }> = [];
    const adapter = runtime.getProviderAdapter() as unknown as {
      app: {
        activitySender: {
          send: (activity: unknown) => Promise<{ id: string }>;
        };
        api: {
          http: unknown;
        };
      };
      postMessage: (threadId: string, message: unknown) => Promise<{ id: string }>;
      editMessage: (
        threadId: string,
        messageId: string,
        message: unknown,
      ) => Promise<{ id: string }>;
    };

    adapter.app.activitySender.send = async (activity: unknown) => {
      sentActivities.push(activity);
      return { id: "teams-msg-1" };
    };
    adapter.app.api.http = {
      request: async () => ({ data: {} }),
      put: async (url: string, activity: unknown) => {
        updatedActivities.push({ url, activity });
        return { data: { id: "teams-msg-1" } };
      },
    };

    const payload = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text: "Choose checks",
      interaction: {
        id: "interaction-wire-1",
        card: {
          kind: "status",
          title: "Release checks",
          selection: {
            actionId: "pcq:wire_checks",
            label: "Select checks",
            multiple: true,
            submitLabel: "Save checks",
            options: [
              { actionId: "pcq:c1", label: "Check 1", selected: true },
              { actionId: "pcq:c2", label: "Check 2", selected: false },
            ],
          },
        },
      },
    });

    const card = teamsPublicationCard(payload)!;
    expect(teamsAdaptiveCardFromMessage({ card })).toEqual(
      card.paperclipTeamsAdaptiveCard,
    );
    const threadId = `teams:${Buffer.from("19:card-thread@thread.tacv2").toString("base64url")}:${Buffer.from("https://smba.trafficmanager.net/amer/").toString("base64url")}:channel`;

    try {
      await adapter.postMessage(threadId, { card, fallbackText: "Choose checks" });
      await adapter.editMessage(threadId, "teams-msg-1", {
        card,
        fallbackText: "Choose checks",
      });

      const postedAttachment = (
        sentActivities[0] as {
          attachments: Array<{
            contentType: string;
            content: TeamsAdaptiveCardPayload;
          }>;
        }
      ).attachments[0];
      expect(postedAttachment.contentType).toBe(
        "application/vnd.microsoft.card.adaptive",
      );
      expect(postedAttachment.content.body).toContainEqual(
        expect.objectContaining({
          type: "Input.ChoiceSet",
          id: "pcsv:pcq:wire_checks",
          value: "pcq:c1",
        }),
      );

      const editedAttachment = (
        updatedActivities[0]!.activity as {
          attachments: Array<{
            contentType: string;
            content: TeamsAdaptiveCardPayload;
          }>;
        }
      ).attachments[0];
      expect(updatedActivities[0]!.url).toContain(
        "/v3/conversations/19:card-thread@thread.tacv2/activities/teams-msg-1",
      );
      expect(editedAttachment.content).toEqual(card.paperclipTeamsAdaptiveCard);
    } finally {
      await runtime.shutdown();
    }
  });
});

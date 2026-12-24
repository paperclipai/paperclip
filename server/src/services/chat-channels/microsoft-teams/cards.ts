import { convertEmojiPlaceholders } from "chat";
import type { ActionEvent, AdapterPostableMessage } from "chat";
import {
  Actions,
  Button,
  Card,
  CardText,
  LinkButton,
  type CardElement,
} from "chat";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { chatActions, chatConversations } from "@paperclipai/db";
import type {
  IssueThreadInteraction,
  SafeChatPublicationPayload,
  SafeExternalChatCard,
  SafeExternalChatCardAction,
} from "@paperclipai/shared";
import { chatInteractionPresentation } from "../../chat-interaction-presentation.js";
import { sanitizeExternalChatUrl } from "../../chat-publication-projection.js";
import { isChatQuestionFormOpenActionId } from "../../chat-question-forms.js";

const ADAPTIVE_CARD_SCHEMA = "http://adaptivecards.io/schemas/adaptive-card.json";
const ADAPTIVE_CARD_VERSION = "1.4";

/**
 * Teams Bot Connector enforces a ~28 KB outgoing activity limit (HTTP 400/413
 * MessageSizeTooBig). Keep serialized Adaptive Cards under 24.5 KB UTF-8 so the
 * outer Bot Framework activity envelope, conversation IDs, and headers always
 * fit with safe headroom.
 */
export const TEAMS_MAX_SERIALIZED_CARD_BYTES = 24_576;
export const TEAMS_MAX_CARD_BODY_CODE_POINTS = 16_000;
export const TEAMS_OVERSIZED_CARD_NOTICE =
  "This request is too long for Microsoft Teams. Open it in Paperclip to read the complete request and respond.";

const SELECTION_FIELD_PREFIX = "pcsv:";
const SINGLE_SELECTION_ACTION_PREFIX = "pcs:";
const OPAQUE_TOKEN_RE = /^pc[a-z]+:[A-Za-z0-9_-]{1,128}$/;

export interface TeamsAdaptiveCardTextBlock {
  type: "TextBlock";
  text: string;
  wrap: true;
  size?: "Large";
  weight?: "Bolder";
  isSubtle?: boolean;
}

export interface TeamsAdaptiveCardChoice {
  title: string;
  value: string;
}

export interface TeamsAdaptiveCardChoiceSet {
  type: "Input.ChoiceSet";
  id: string;
  label: string;
  style: "compact" | "expanded";
  isMultiSelect: boolean;
  isRequired?: boolean;
  errorMessage?: string;
  placeholder?: string;
  value?: string;
  choices: TeamsAdaptiveCardChoice[];
}

export type TeamsAdaptiveCardBodyElement =
  | TeamsAdaptiveCardTextBlock
  | TeamsAdaptiveCardChoiceSet;

export type TeamsAdaptiveCardAction =
  | {
      type: "Action.Submit";
      title: string;
      style?: "positive" | "destructive";
      associatedInputs?: "auto" | "none";
      data: {
        actionId: string;
        value?: string;
        msteams?: { type: "task/fetch" };
      };
    }
  | {
      type: "Action.OpenUrl";
      title: string;
      url: string;
    };

export interface TeamsAdaptiveCardPayload {
  $schema: typeof ADAPTIVE_CARD_SCHEMA;
  type: "AdaptiveCard";
  version: typeof ADAPTIVE_CARD_VERSION;
  body: TeamsAdaptiveCardBodyElement[];
  actions?: TeamsAdaptiveCardAction[];
}

export type TeamsRenderedCardElement = CardElement & {
  paperclipTeamsAdaptiveCard: TeamsAdaptiveCardPayload;
  paperclipSelection?: SafeExternalChatCard["selection"];
  paperclipInteractionId?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function teamsText(value: string): string {
  return convertEmojiPlaceholders(value, "teams");
}

function sliceCodePoints(value: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  const points = Array.from(value);
  return points.length <= maxCodePoints
    ? value
    : points.slice(0, maxCodePoints).join("");
}

function stripDuplicateTitleParagraphs(
  body: string | undefined,
  title: string,
): string {
  const trimmedTitle = title.trim();
  return (body ?? "")
    .split("\n\n")
    .filter((paragraph) => paragraph.trim() !== trimmedTitle)
    .join("\n\n")
    .trim();
}

function splitBodyChunks(text: string): string[] {
  if (!text) return [];
  const points = Array.from(text);
  const chunks: string[] = [];
  for (let offset = 0; offset < points.length; offset += 2_000) {
    chunks.push(points.slice(offset, offset + 2_000).join(""));
  }
  return chunks;
}

function choiceDisplayTitle(option: {
  label: string;
  description?: string;
}): string {
  if (!option.description?.trim()) return teamsText(option.label);
  return teamsText(`${option.label} — ${option.description.trim()}`);
}

function buildChoiceSetElement(
  selection: NonNullable<SafeExternalChatCard["selection"]>,
): TeamsAdaptiveCardChoiceSet {
  const multiple = selection.multiple === true;
  const defaultValues = selection.options
    .filter((option) => option.selected === true)
    .map((option) => option.actionId);
  const style: "compact" | "expanded" = multiple
    ? selection.options.length <= 10
      ? "expanded"
      : "compact"
    : "compact";
  return {
    type: "Input.ChoiceSet",
    id: `${SELECTION_FIELD_PREFIX}${selection.actionId}`,
    label: teamsText(sliceCodePoints(selection.label, 150)),
    style,
    isMultiSelect: multiple,
    ...(!multiple
      ? {
          isRequired: true,
          errorMessage: "Choose an option, then select Submit answer.",
          placeholder: teamsText(sliceCodePoints(selection.label, 150)),
        }
      : style === "compact"
        ? { placeholder: teamsText(sliceCodePoints(selection.label, 150)) }
        : {}),
    ...(defaultValues.length > 0
      ? {
          value: multiple ? defaultValues.join(",") : defaultValues[0],
        }
      : {}),
    choices: selection.options.map((option) => ({
      title: sliceCodePoints(choiceDisplayTitle(option), 160),
      value: option.actionId,
    })),
  };
}

function buildAdaptiveCardActions(
  actions: readonly SafeExternalChatCardAction[],
  selection: SafeExternalChatCard["selection"] | undefined,
  interactionId: string | undefined,
): TeamsAdaptiveCardAction[] {
  const rendered: TeamsAdaptiveCardAction[] = [];
  if (selection) {
    rendered.push({
      type: "Action.Submit",
      title: teamsText(
        sliceCodePoints(selection.submitLabel ?? "Submit answer", 75),
      ),
      style: "positive",
      data: {
        actionId: selection.actionId,
        ...(interactionId ? { value: interactionId } : {}),
      },
    });
  }
  for (const action of actions) {
    const title = teamsText(sliceCodePoints(action.label, 75));
    if (action.type === "callback") {
      const isModalOpen = isChatQuestionFormOpenActionId(action.actionId);
      rendered.push({
        type: "Action.Submit",
        title,
        ...(action.style === "primary"
          ? { style: "positive" }
          : action.style === "danger"
            ? { style: "destructive" }
            : {}),
        // Secondary buttons alongside an Input.ChoiceSet ("Other…", "Reject",
        // "Dismiss") must not trigger client-side required-input validation or
        // submit half-edited checkbox state.
        ...(selection ? { associatedInputs: "none" } : {}),
        data: {
          actionId: action.actionId,
          ...(interactionId ? { value: interactionId } : {}),
          ...(isModalOpen ? { msteams: { type: "task/fetch" } } : {}),
        },
      });
      continue;
    }
    const safeUrl = sanitizeExternalChatUrl(action.url);
    if (!safeUrl) continue;
    rendered.push({
      type: "Action.OpenUrl",
      title,
      url: safeUrl,
    });
  }
  return rendered;
}

function buildAdaptiveCardObject(args: {
  title: string;
  bodyText: string;
  includeOversizedNotice: boolean;
  selection?: SafeExternalChatCard["selection"];
  actions: TeamsAdaptiveCardAction[];
}): TeamsAdaptiveCardPayload {
  const body: TeamsAdaptiveCardBodyElement[] = [];
  if (args.title) {
    body.push({
      type: "TextBlock",
      text: teamsText(args.title),
      size: "Large",
      weight: "Bolder",
      wrap: true,
    });
  }
  for (const chunk of splitBodyChunks(args.bodyText)) {
    body.push({
      type: "TextBlock",
      text: teamsText(chunk),
      wrap: true,
    });
  }
  if (args.includeOversizedNotice) {
    body.push({
      type: "TextBlock",
      text: TEAMS_OVERSIZED_CARD_NOTICE,
      isSubtle: true,
      wrap: true,
    });
  }
  if (args.selection) {
    body.push(buildChoiceSetElement(args.selection));
  }
  return {
    $schema: ADAPTIVE_CARD_SCHEMA,
    type: "AdaptiveCard",
    version: ADAPTIVE_CARD_VERSION,
    body,
    ...(args.actions.length > 0 ? { actions: args.actions } : {}),
  };
}

export function serializedTeamsAdaptiveCardBytes(
  card: TeamsAdaptiveCardPayload,
): number {
  return Buffer.byteLength(JSON.stringify(card), "utf8");
}

function fallbackPaperclipLinkFromPayload(
  payload: SafeChatPublicationPayload,
): TeamsAdaptiveCardAction[] {
  const existingLinks = (payload.card?.actions ?? []).flatMap((action) => {
    if (action.type !== "link") return [];
    const safeUrl = sanitizeExternalChatUrl(action.url);
    return safeUrl
      ? [
          {
            type: "Action.OpenUrl" as const,
            title: teamsText(sliceCodePoints(action.label, 75)),
            url: safeUrl,
          },
        ]
      : [];
  });
  if (existingLinks.length > 0) return existingLinks;
  const match = payload.text.match(/https:\/\/[^\s<>"'`)\]]+/i);
  const safeUrl = match ? sanitizeExternalChatUrl(match[0]) : null;
  return safeUrl
    ? [{ type: "Action.OpenUrl", title: "Open in Paperclip", url: safeUrl }]
    : [];
}

function fitBodyExcerptToByteBudget(args: {
  title: string;
  fullBody: string;
  actions: TeamsAdaptiveCardAction[];
  maxBytes: number;
}): { excerpt: string; card: TeamsAdaptiveCardPayload } {
  const points = Array.from(args.fullBody);
  let low = 0;
  let high = Math.min(points.length, TEAMS_MAX_CARD_BODY_CODE_POINTS);
  let bestExcerpt = "";
  let bestCard = buildAdaptiveCardObject({
    title: args.title,
    bodyText: "",
    includeOversizedNotice: true,
    actions: args.actions,
  });
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidateExcerpt =
      mid === 0
        ? ""
        : mid < points.length
          ? `${points.slice(0, mid).join("").trimEnd()}…`
          : points.join("");
    const candidateCard = buildAdaptiveCardObject({
      title: args.title,
      bodyText: candidateExcerpt,
      includeOversizedNotice: true,
      actions: args.actions,
    });
    if (serializedTeamsAdaptiveCardBytes(candidateCard) <= args.maxBytes) {
      bestExcerpt = candidateExcerpt;
      bestCard = candidateCard;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { excerpt: bestExcerpt, card: bestCard };
}

export function teamsInteractionRequiresBoard(body: string): boolean {
  return (
    Array.from(body).length > TEAMS_MAX_CARD_BODY_CODE_POINTS ||
    Buffer.byteLength(body, "utf8") > TEAMS_MAX_SERIALIZED_CARD_BYTES - 4_096
  );
}

/**
 * Checks whether a candidate interactive Teams card (including any inline
 * Input.ChoiceSet options and Action.Submit buttons) fits within the Teams Bot
 * Connector Adaptive Card byte budget without dropping controls.
 */
export function teamsCardRequiresBoardFallback(input: {
  interactionId?: string;
  card: Pick<
    SafeExternalChatCard,
    "title" | "body" | "actions" | "selection"
  >;
}): boolean {
  const title = sliceCodePoints(input.card.title, 150);
  const bodyText = stripDuplicateTitleParagraphs(input.card.body, title);
  if (teamsInteractionRequiresBoard(bodyText)) return true;
  const actions = buildAdaptiveCardActions(
    input.card.actions ?? [],
    input.card.selection,
    input.interactionId,
  );
  const candidate = buildAdaptiveCardObject({
    title,
    bodyText,
    includeOversizedNotice: false,
    selection: input.card.selection,
    actions,
  });
  return serializedTeamsAdaptiveCardBytes(candidate) > TEAMS_MAX_SERIALIZED_CARD_BYTES;
}

function teamsFallbackBoardLinkLabel(
  kind: IssueThreadInteraction["kind"],
): string {
  if (kind === "request_decision_view") return "Open interactive review in Paperclip";
  if (kind === "request_item_verdicts") return "Review decisions in Paperclip";
  if (kind === "request_confirmation") return "Review in Paperclip";
  return "Open in Paperclip";
}

export function planTeamsInteractionCardFallback(input: {
  interaction: IssueThreadInteraction;
  requiresBoard: boolean;
  taskUrl: string | null;
  title: string;
  body: string;
  actions: SafeExternalChatCardAction[];
  selection?: SafeExternalChatCard["selection"];
}): {
  exceedsBudget: boolean;
  body: string;
  actions: SafeExternalChatCardAction[];
  selection?: SafeExternalChatCard["selection"];
} {
  if (
    input.requiresBoard ||
    !teamsCardRequiresBoardFallback({
      interactionId: input.interaction.id,
      card: {
        title: input.title,
        body: input.body,
        actions: input.actions,
        ...(input.selection ? { selection: input.selection } : {}),
      },
    })
  ) {
    return {
      exceedsBudget: false,
      body: input.body,
      actions: input.actions,
      selection: input.selection,
    };
  }
  return {
    exceedsBudget: true,
    body: chatInteractionPresentation(input.interaction).body,
    actions: input.taskUrl
      ? [
          {
            type: "link",
            label: teamsFallbackBoardLinkLabel(input.interaction.kind),
            url: input.taskUrl,
          },
        ]
      : [],
    selection: undefined,
  };
}

export function teamsPublicationCard(
  payload: SafeChatPublicationPayload,
): TeamsRenderedCardElement | null {
  const card = payload.card;
  if (!card) return null;
  const title = sliceCodePoints(card.title, 150);
  const deduplicatedBody = stripDuplicateTitleParagraphs(card.body, title);
  const bodyPoints = Array.from(deduplicatedBody);
  const fullActions = buildAdaptiveCardActions(
    card.actions ?? [],
    card.selection,
    payload.interactionId,
  );

  let visibleBody = deduplicatedBody;
  let includeOversizedNotice = false;
  let effectiveSelection = card.selection;
  let effectiveAdaptiveActions = fullActions;
  let adaptiveCard = buildAdaptiveCardObject({
    title,
    bodyText: visibleBody,
    includeOversizedNotice: false,
    selection: effectiveSelection,
    actions: effectiveAdaptiveActions,
  });

  if (
    bodyPoints.length > TEAMS_MAX_CARD_BODY_CODE_POINTS ||
    serializedTeamsAdaptiveCardBytes(adaptiveCard) > TEAMS_MAX_SERIALIZED_CARD_BYTES
  ) {
    includeOversizedNotice = true;
    // Degrade oversized interactive forms cleanly to an excerpt + Paperclip link
    // rather than truncating choices or risking a 400 Bot Connector rejection.
    effectiveSelection = undefined;
    effectiveAdaptiveActions = fallbackPaperclipLinkFromPayload(payload);
    const fitted = fitBodyExcerptToByteBudget({
      title,
      fullBody: deduplicatedBody,
      actions: effectiveAdaptiveActions,
      maxBytes: TEAMS_MAX_SERIALIZED_CARD_BYTES,
    });
    visibleBody = fitted.excerpt;
    adaptiveCard = fitted.card;
  }

  const children: CardElement["children"] = [];
  for (const chunk of splitBodyChunks(visibleBody)) {
    children.push(CardText(chunk));
  }
  if (includeOversizedNotice) {
    children.push(CardText(TEAMS_OVERSIZED_CARD_NOTICE));
  }

  const sdkActions = includeOversizedNotice
    ? effectiveAdaptiveActions.flatMap((action) =>
        action.type === "Action.OpenUrl"
          ? [LinkButton({ label: action.title, url: action.url })]
          : [],
      )
    : [
        ...(effectiveSelection
          ? [
              Button({
                id: effectiveSelection.actionId,
                label: sliceCodePoints(
                  effectiveSelection.submitLabel ?? "Submit answer",
                  75,
                ),
                style: "primary",
                value: payload.interactionId,
              }),
            ]
          : []),
        ...(card.actions ?? []).map((action) => {
          const label = sliceCodePoints(action.label, 75);
          return action.type === "callback"
            ? Button({
                id: action.actionId,
                label,
                style: action.style ?? "default",
                value: payload.interactionId,
                actionType: isChatQuestionFormOpenActionId(action.actionId)
                  ? "modal"
                  : undefined,
              })
            : LinkButton({ label, url: action.url });
        }),
      ];
  if (sdkActions.length > 0) {
    children.push(Actions(sdkActions));
  }

  const rendered = Card({ title, children });
  return Object.assign(rendered, {
    paperclipTeamsAdaptiveCard: adaptiveCard,
    ...(effectiveSelection
      ? {
          paperclipSelection: effectiveSelection,
          paperclipInteractionId: payload.interactionId,
        }
      : {}),
  });
}

export function teamsAdaptiveCardFromMessage(
  message: AdapterPostableMessage,
): TeamsAdaptiveCardPayload | null {
  if (!message || typeof message !== "object" || !("card" in message)) {
    return null;
  }
  const card = (
    message as {
      card?: { paperclipTeamsAdaptiveCard?: TeamsAdaptiveCardPayload };
    }
  ).card;
  return card?.paperclipTeamsAdaptiveCard ?? null;
}

/** Passive link callbacks must never trigger spurious action-denial notices. */
export function isPassiveTeamsAction(
  event: Partial<Pick<ActionEvent, "actionId">>,
): boolean {
  if (typeof event.actionId !== "string") return false;
  return (
    event.actionId.startsWith("link-") ||
    event.actionId.startsWith(SELECTION_FIELD_PREFIX)
  );
}

export function isTeamsUnselectedSingleChoiceAction(
  card: SafeExternalChatCard | undefined,
  actionId: string,
): boolean {
  return Boolean(
    typeof actionId === "string" &&
      actionId.startsWith(SINGLE_SELECTION_ACTION_PREFIX) &&
      !card?.selection?.multiple &&
      card?.selection?.actionId === actionId,
  );
}

export async function findTeamsUnselectedSingleChoiceBinding(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    endpointId: string;
    actionId: string;
    value: unknown;
    matchesConversationThread: (externalThreadId: string) => boolean;
  },
): Promise<typeof chatActions.$inferSelect | null> {
  if (
    typeof input.actionId !== "string" ||
    !input.actionId.startsWith(SINGLE_SELECTION_ACTION_PREFIX) ||
    typeof input.value !== "string" ||
    input.value.length === 0 ||
    input.actionId !== `${SINGLE_SELECTION_ACTION_PREFIX}${input.value}`
  ) {
    return null;
  }
  const rows = await db
    .select({
      action: chatActions,
      externalThreadId: chatConversations.externalThreadId,
    })
    .from(chatActions)
    .innerJoin(
      chatConversations,
      and(
        eq(chatConversations.companyId, chatActions.companyId),
        eq(chatConversations.endpointId, chatActions.endpointId),
        eq(chatConversations.id, chatActions.conversationId),
        inArray(chatConversations.state, ["active", "waiting"]),
      ),
    )
    .where(
      and(
        eq(chatActions.companyId, input.companyId),
        eq(chatActions.endpointId, input.endpointId),
        eq(chatActions.kind, "question_answer"),
        eq(chatActions.status, "issued"),
        eq(
          sql<string>`${chatActions.payload}->>'interactionId'`,
          input.value,
        ),
      ),
    );
  return (
    rows.find((row) => input.matchesConversationThread(row.externalThreadId))
      ?.action ?? null
  );
}

export async function sendTeamsSelectionRequiredNotice(
  event: Pick<ActionEvent, "thread" | "user">,
  notice: string,
): Promise<void> {
  await event.thread?.postEphemeral(
    event.user,
    { markdown: notice },
    { fallbackToDM: false },
  );
}

function extractTeamsActionData(
  event: Pick<ActionEvent, "actionId" | "raw">,
): Record<string, unknown> | null {
  const raw = isRecord(event.raw) ? event.raw : null;
  const rawValue = isRecord(raw?.value) ? raw.value : null;
  if (!rawValue) return null;
  const invokeAction = isRecord(rawValue.action) ? rawValue.action : null;
  const invokeData = isRecord(invokeAction?.data) ? invokeAction.data : null;
  if (invokeData && invokeData.actionId === event.actionId) {
    return invokeData;
  }
  if (rawValue.actionId === event.actionId) {
    return rawValue;
  }
  return null;
}

/**
 * Normalizes an inline compact single-select Input.ChoiceSet submission
 * (`actionId: "pcs:<interactionId>"`) into the selected opaque `pcq:` option
 * token so it flows through the standard authorized single-choice handler.
 * Empty submissions preserve `pcs:<interactionId>` so the callback layer can
 * authorize the actor and send a non-consuming selection notice.
 */
export function normalizeTeamsSelectionAction(event: ActionEvent): ActionEvent {
  if (
    typeof event.actionId !== "string" ||
    !event.actionId.startsWith(SINGLE_SELECTION_ACTION_PREFIX)
  ) {
    return event;
  }
  const interactionId = event.value;
  if (
    typeof interactionId !== "string" ||
    !interactionId ||
    event.actionId !== `${SINGLE_SELECTION_ACTION_PREFIX}${interactionId}`
  ) {
    return event;
  }
  const actionData = extractTeamsActionData(event);
  if (!actionData) return event;
  const fieldId = `${SELECTION_FIELD_PREFIX}${event.actionId}`;
  const rawChoice = actionData[fieldId];
  if (rawChoice === undefined || rawChoice === "") {
    return event;
  }
  if (
    typeof rawChoice !== "string" ||
    rawChoice.includes(",") ||
    !rawChoice.startsWith("pcq:") ||
    !OPAQUE_TOKEN_RE.test(rawChoice)
  ) {
    return { ...event, actionId: "pcq:__invalid__" };
  }
  return { ...event, actionId: rawChoice, value: interactionId };
}

/**
 * Extracts selected opaque tokens from a Teams multi-select Input.ChoiceSet
 * (`id: "pcsv:<submitActionId>"`), supporting both `adaptiveCard/action`
 * invoke payloads (`activity.value.action.data`) and Bot Framework
 * `Action.Submit` message payloads (`activity.value`).
 *
 * Returns `undefined` on malformed, non-string, oversized, or duplicate values
 * so callers fail closed.
 */
export function teamsSelectionValues(event: ActionEvent): string[] | undefined {
  if (typeof event.actionId !== "string") return undefined;
  const actionData = extractTeamsActionData(event);
  if (!actionData) return undefined;
  const fieldId = `${SELECTION_FIELD_PREFIX}${event.actionId}`;
  if (!(fieldId in actionData) || actionData[fieldId] === undefined) {
    return [];
  }
  const rawValue = actionData[fieldId];
  if (typeof rawValue !== "string") return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return [];
  const tokens = trimmed.split(",").map((part) => part.trim());
  if (
    tokens.length > 100 ||
    tokens.some((token) => !OPAQUE_TOKEN_RE.test(token)) ||
    new Set(tokens).size !== tokens.length
  ) {
    return undefined;
  }
  return tokens;
}

import {
  decodeDiscordCustomId,
  encodeDiscordCustomId,
} from "@chat-adapter/discord";
import {
  Actions,
  Button,
  Card,
  CardText,
  LinkButton,
  convertEmojiPlaceholders,
  type ActionEvent,
  type AdapterPostableMessage,
  type ButtonElement,
  type CardElement,
  type LinkButtonElement,
} from "chat";
import type {
  IssueThreadInteraction,
  SafeChatPublicationPayload,
  SafeExternalChatCard,
  SafeExternalChatCardAction,
} from "@paperclipai/shared";
import { chatInteractionPresentation } from "../../chat-interaction-presentation.js";
import { sanitizeExternalChatUrl } from "../../chat-publication-projection.js";
import { isChatQuestionFormOpenActionId } from "../../chat-question-forms.js";

/**
 * Discord wire limits enforced with safety headroom:
 * - Embed total across title + description + fields + footer + author <= 6,000
 *   (we cap at 5,500 chars for deterministic headroom).
 * - Embed description <= 4,096 chars; title <= 256 chars.
 * - Max 5 ActionRows per message, max 5 buttons per row.
 * - Button label <= 80 chars; StringSelect option label/description <= 100 chars.
 * - StringSelect max 25 options per menu; custom_id <= 100 chars.
 */
export const DISCORD_MAX_EMBED_TOTAL_CHARS = 5_500;
export const DISCORD_MAX_EMBED_DESCRIPTION_CHARS = 4_096;
export const DISCORD_MAX_EMBED_TITLE_CHARS = 256;
export const DISCORD_MAX_EMBED_FOOTER_CHARS = 256;
export const DISCORD_MAX_ACTION_ROWS = 5;
export const DISCORD_MAX_BUTTONS_PER_ROW = 5;
export const DISCORD_MAX_BUTTON_LABEL_CHARS = 80;
export const DISCORD_MAX_SELECT_OPTIONS = 25;
export const DISCORD_MAX_SELECT_LABEL_CHARS = 100;
export const DISCORD_MAX_SELECT_DESCRIPTION_CHARS = 100;
export const DISCORD_MAX_SELECT_PLACEHOLDER_CHARS = 150;
export const DISCORD_MAX_CUSTOM_ID_CHARS = 100;
export const DISCORD_MAX_PAGINATED_OPTIONS = 100;
export const DISCORD_EMBED_BLURPLE = 0x5865f2;

export const DISCORD_OVERSIZED_CARD_NOTICE =
  "This request is too long for Discord. Open it in Paperclip to read the complete request and respond.";

const SELECTION_UPDATE_PREFIX = "pcsv:";
const SINGLE_SELECTION_PREFIX = "pcs:";
const OPAQUE_TOKEN_RE = /^pc[a-z]+:[A-Za-z0-9_-]{1,128}$/;
const PAGE_SCOPED_VALUE_RE = /^(.*):p(\d+)$/;

export function encodeDiscordPageScopedValue(
  interactionId: string | undefined,
  page: number,
): string {
  return `${interactionId ?? ""}:p${Math.max(0, Math.floor(page))}`;
}

export function parseDiscordPageScopedValue(
  rawValue: string | undefined,
): { interactionId: string | undefined; sourcePage: number | undefined } {
  if (typeof rawValue !== "string") {
    return { interactionId: undefined, sourcePage: undefined };
  }
  const match = PAGE_SCOPED_VALUE_RE.exec(rawValue);
  if (!match) {
    return { interactionId: rawValue || undefined, sourcePage: undefined };
  }
  const parsedPage = Number.parseInt(match[2]!, 10);
  return {
    interactionId: match[1] || undefined,
    sourcePage:
      Number.isSafeInteger(parsedPage) && parsedPage >= 0
        ? parsedPage
        : undefined,
  };
}

export function buildDiscordCardControlActionRows(input: {
  companyId: string;
  endpointId: string;
  conversationId: string;
  publicationId: string;
  interactionId: string;
  expiresAt: string;
  paginationTokens: { prevActionId: string; nextActionId: string } | null;
  selection: SafeExternalChatCard["selection"] | undefined;
}): Array<{
  companyId: string;
  endpointId: string;
  conversationId: string;
  kind: "discord_card_control";
  providerActionId: string;
  status: "issued";
  payload: Record<string, unknown>;
}> {
  const rows: Array<{
    companyId: string;
    endpointId: string;
    conversationId: string;
    kind: "discord_card_control";
    providerActionId: string;
    status: "issued";
    payload: Record<string, unknown>;
  }> = [];
  if (input.paginationTokens) {
    rows.push(
      {
        companyId: input.companyId,
        endpointId: input.endpointId,
        conversationId: input.conversationId,
        kind: "discord_card_control",
        providerActionId: input.paginationTokens.prevActionId,
        status: "issued",
        payload: {
          version: 1,
          control: "page_prev",
          publicationId: input.publicationId,
          interactionId: input.interactionId,
          expiresAt: input.expiresAt,
        },
      },
      {
        companyId: input.companyId,
        endpointId: input.endpointId,
        conversationId: input.conversationId,
        kind: "discord_card_control",
        providerActionId: input.paginationTokens.nextActionId,
        status: "issued",
        payload: {
          version: 1,
          control: "page_next",
          publicationId: input.publicationId,
          interactionId: input.interactionId,
          expiresAt: input.expiresAt,
        },
      },
    );
  }
  if (input.selection?.multiple) {
    rows.push({
      companyId: input.companyId,
      endpointId: input.endpointId,
      conversationId: input.conversationId,
      kind: "discord_card_control",
      providerActionId: discordMultiSelectControlActionId(
        input.selection.actionId,
      ),
      status: "issued",
      payload: {
        version: 1,
        control: "selection_update",
        publicationId: input.publicationId,
        interactionId: input.interactionId,
        expiresAt: input.expiresAt,
      },
    });
  }
  return rows;
}

export interface DiscordCardState {
  page: number;
  selectedActionIds?: string[];
}

export interface DiscordEmbedPayload {
  title?: string;
  description?: string;
  color?: number;
  footer?: { text: string };
}

export type DiscordButtonComponent =
  | {
      type: 2;
      style: 1 | 2 | 4;
      label: string;
      custom_id: string;
      disabled?: boolean;
    }
  | {
      type: 2;
      style: 5;
      label: string;
      url: string;
      disabled?: boolean;
    };

export interface DiscordStringSelectOption {
  label: string;
  value: string;
  description?: string;
  default?: boolean;
}

export interface DiscordStringSelectComponent {
  type: 3;
  custom_id: string;
  placeholder?: string;
  min_values: number;
  max_values: number;
  options: DiscordStringSelectOption[];
}

export interface DiscordActionRowComponent {
  type: 1;
  components: Array<DiscordButtonComponent | DiscordStringSelectComponent>;
}

export interface DiscordCardWirePayload {
  embeds: DiscordEmbedPayload[];
  components: DiscordActionRowComponent[];
}

export type DiscordRenderedCardElement = CardElement & {
  paperclipDiscordCard: DiscordCardWirePayload;
  paperclipSelection?: SafeExternalChatCard["selection"];
  paperclipInteractionId?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function discordText(value: string): string {
  return convertEmojiPlaceholders(value, "discord");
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

export function discordCardEmbedCharCount(
  embeds: readonly DiscordEmbedPayload[],
): number {
  let total = 0;
  for (const embed of embeds) {
    total += Array.from(embed.title ?? "").length;
    total += Array.from(embed.description ?? "").length;
    total += Array.from(embed.footer?.text ?? "").length;
  }
  return total;
}

export function discordMultiSelectControlActionId(
  submitActionId: string,
): string {
  return `${SELECTION_UPDATE_PREFIX}${submitActionId}`;
}

export function isDiscordMultiSelectControlActionId(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(SELECTION_UPDATE_PREFIX) &&
    OPAQUE_TOKEN_RE.test(value.slice(SELECTION_UPDATE_PREFIX.length))
  );
}

export function defaultDiscordSelectionTokens(
  selection: NonNullable<SafeExternalChatCard["selection"]>,
): string[] {
  return selection.options
    .filter((option) => option.selected === true)
    .map((option) => option.actionId);
}

function safeEncodeCustomId(
  actionId: string,
  value?: string,
): string | null {
  try {
    const encoded = encodeDiscordCustomId(actionId, value);
    return encoded.length <= DISCORD_MAX_CUSTOM_ID_CHARS ? encoded : null;
  } catch {
    return null;
  }
}

function buttonStyle(
  style: "primary" | "danger" | "default" | undefined,
): 1 | 2 | 4 {
  if (style === "primary") return 1;
  if (style === "danger") return 4;
  return 2;
}

function chunkButtons(
  buttons: readonly DiscordButtonComponent[],
): DiscordActionRowComponent[] {
  const rows: DiscordActionRowComponent[] = [];
  for (
    let offset = 0;
    offset < buttons.length;
    offset += DISCORD_MAX_BUTTONS_PER_ROW
  ) {
    rows.push({
      type: 1,
      components: buttons.slice(offset, offset + DISCORD_MAX_BUTTONS_PER_ROW),
    });
  }
  return rows;
}

function buildActionButtons(
  actions: readonly SafeExternalChatCardAction[],
  selection: SafeExternalChatCard["selection"] | undefined,
  interactionId: string | undefined,
): { buttons: DiscordButtonComponent[]; invalidCustomId: boolean } {
  const buttons: DiscordButtonComponent[] = [];
  let invalidCustomId = false;

  if (selection?.multiple) {
    const customId = safeEncodeCustomId(selection.actionId, interactionId);
    if (!customId) {
      invalidCustomId = true;
    } else {
      buttons.push({
        type: 2,
        style: 1,
        label: sliceCodePoints(
          discordText(selection.submitLabel ?? "Submit answer"),
          DISCORD_MAX_BUTTON_LABEL_CHARS,
        ),
        custom_id: customId,
      });
    }
  }

  for (const action of actions) {
    const label = sliceCodePoints(
      discordText(action.label),
      DISCORD_MAX_BUTTON_LABEL_CHARS,
    );
    if (!label) continue;
    if (action.type === "callback") {
      const customId = safeEncodeCustomId(action.actionId, interactionId);
      if (!customId) {
        invalidCustomId = true;
        continue;
      }
      buttons.push({
        type: 2,
        style: buttonStyle(action.style),
        label,
        custom_id: customId,
      });
      continue;
    }
    const safeUrl = sanitizeExternalChatUrl(action.url);
    if (!safeUrl) continue;
    buttons.push({
      type: 2,
      style: 5,
      label,
      url: safeUrl,
    });
  }

  return { buttons, invalidCustomId };
}

function buildSelectionComponents(
  selection: NonNullable<SafeExternalChatCard["selection"]>,
  interactionId: string | undefined,
  state?: DiscordCardState | null,
): {
  rows: DiscordActionRowComponent[];
  footerText?: string;
  invalid: boolean;
} {
  if (
    selection.options.length === 0 ||
    selection.options.length > DISCORD_MAX_PAGINATED_OPTIONS
  ) {
    return { rows: [], invalid: true };
  }

  const totalPages = Math.max(
    1,
    Math.ceil(selection.options.length / DISCORD_MAX_SELECT_OPTIONS),
  );
  const page = Math.min(Math.max(state?.page ?? 0, 0), totalPages - 1);
  const start = page * DISCORD_MAX_SELECT_OPTIONS;
  const pageOptions = selection.options.slice(
    start,
    start + DISCORD_MAX_SELECT_OPTIONS,
  );
  const selectedSet = new Set(
    state?.selectedActionIds ?? defaultDiscordSelectionTokens(selection),
  );

  const selectActionId = selection.multiple
    ? discordMultiSelectControlActionId(selection.actionId)
    : selection.actionId;
  const selectCustomId = safeEncodeCustomId(
    selectActionId,
    selection.multiple
      ? encodeDiscordPageScopedValue(interactionId, page)
      : interactionId,
  );
  if (!selectCustomId) {
    return { rows: [], invalid: true };
  }

  const options: DiscordStringSelectOption[] = [];
  for (const option of pageOptions) {
    if (option.actionId.length > DISCORD_MAX_CUSTOM_ID_CHARS) {
      return { rows: [], invalid: true };
    }
    const label = sliceCodePoints(
      discordText(option.label),
      DISCORD_MAX_SELECT_LABEL_CHARS,
    );
    const description = option.description?.trim()
      ? sliceCodePoints(
          discordText(option.description.trim()),
          DISCORD_MAX_SELECT_DESCRIPTION_CHARS,
        )
      : undefined;
    options.push({
      label: label || "Option",
      value: option.actionId,
      ...(description ? { description } : {}),
      ...(selectedSet.has(option.actionId) ? { default: true } : {}),
    });
  }

  const placeholderBase =
    totalPages > 1
      ? `${selection.label} (Page ${page + 1}/${totalPages})`
      : selection.label;
  const selectComponent: DiscordStringSelectComponent = {
    type: 3,
    custom_id: selectCustomId,
    placeholder: sliceCodePoints(
      discordText(placeholderBase),
      DISCORD_MAX_SELECT_PLACEHOLDER_CHARS,
    ),
    min_values: selection.multiple ? 0 : 1,
    max_values: selection.multiple ? options.length : 1,
    options,
  };

  const rows: DiscordActionRowComponent[] = [
    { type: 1, components: [selectComponent] },
  ];

  let footerText: string | undefined;
  if (totalPages > 1) {
    if (!selection.prevActionId || !selection.nextActionId) {
      return { rows: [], invalid: true };
    }
    const pageScopedValue = encodeDiscordPageScopedValue(interactionId, page);
    const prevCustomId = safeEncodeCustomId(
      selection.prevActionId,
      pageScopedValue,
    );
    const nextCustomId = safeEncodeCustomId(
      selection.nextActionId,
      pageScopedValue,
    );
    if (!prevCustomId || !nextCustomId) {
      return { rows: [], invalid: true };
    }
    rows.push({
      type: 1,
      components: [
        {
          type: 2,
          style: 2,
          label: "← Previous",
          custom_id: prevCustomId,
          disabled: page <= 0,
        },
        {
          type: 2,
          style: 2,
          label: "Next →",
          custom_id: nextCustomId,
          disabled: page >= totalPages - 1,
        },
      ],
    });
    const rangeEnd = start + pageOptions.length;
    const selectedSummary =
      selection.multiple && selectedSet.size > 0
        ? ` • ${selectedSet.size} selected`
        : "";
    footerText = `Page ${page + 1} of ${totalPages} (${start + 1}–${rangeEnd} of ${selection.options.length})${selectedSummary}`;
  } else if (selection.multiple && selectedSet.size > 0) {
    footerText = `${selectedSet.size} selected`;
  }

  return { rows, footerText, invalid: false };
}

function buildWirePayload(args: {
  title: string;
  bodyText: string;
  includeOversizedNotice: boolean;
  selection?: SafeExternalChatCard["selection"];
  actions: readonly SafeExternalChatCardAction[];
  interactionId?: string;
  state?: DiscordCardState | null;
}): { payload: DiscordCardWirePayload; exceedsBudget: boolean } {
  const title = sliceCodePoints(
    discordText(args.title.trim()),
    DISCORD_MAX_EMBED_TITLE_CHARS,
  );
  const bodyParts = [
    args.bodyText ? discordText(args.bodyText) : "",
    args.includeOversizedNotice ? DISCORD_OVERSIZED_CARD_NOTICE : "",
  ].filter(Boolean);
  const description = bodyParts.join("\n\n");

  const selectionBuilt = args.selection
    ? buildSelectionComponents(args.selection, args.interactionId, args.state)
    : null;
  const { buttons, invalidCustomId } = buildActionButtons(
    args.actions,
    args.selection,
    args.interactionId,
  );
  const components: DiscordActionRowComponent[] = [
    ...(selectionBuilt?.rows ?? []),
    ...chunkButtons(buttons),
  ];

  const footerText = selectionBuilt?.footerText
    ? sliceCodePoints(selectionBuilt.footerText, DISCORD_MAX_EMBED_FOOTER_CHARS)
    : undefined;
  const embed: DiscordEmbedPayload = {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    color: DISCORD_EMBED_BLURPLE,
    ...(footerText ? { footer: { text: footerText } } : {}),
  };
  const embeds = title || description || footerText ? [embed] : [];
  const totalChars = discordCardEmbedCharCount(embeds);
  const descriptionChars = Array.from(description).length;

  const exceedsBudget =
    invalidCustomId ||
    Boolean(selectionBuilt?.invalid) ||
    components.length > DISCORD_MAX_ACTION_ROWS ||
    descriptionChars > DISCORD_MAX_EMBED_DESCRIPTION_CHARS ||
    totalChars > DISCORD_MAX_EMBED_TOTAL_CHARS;

  return {
    payload: { embeds, components },
    exceedsBudget,
  };
}

function fallbackPaperclipLinkActions(
  payload: SafeChatPublicationPayload,
): SafeExternalChatCardAction[] {
  const existingLinks = (payload.card?.actions ?? []).flatMap((action) => {
    if (action.type !== "link") return [];
    const safeUrl = sanitizeExternalChatUrl(action.url);
    return safeUrl
      ? [{ type: "link" as const, label: action.label, url: safeUrl }]
      : [];
  });
  if (existingLinks.length > 0) return existingLinks;
  const match = payload.text.match(/https:\/\/[^\s<>"'`)\]]+/i);
  const safeUrl = match ? sanitizeExternalChatUrl(match[0]) : null;
  return safeUrl
    ? [{ type: "link", label: "Open in Paperclip", url: safeUrl }]
    : [];
}

function fitBodyExcerptToEmbedBudget(args: {
  title: string;
  fullBody: string;
}): string {
  const titleChars = Array.from(
    sliceCodePoints(
      discordText(args.title.trim()),
      DISCORD_MAX_EMBED_TITLE_CHARS,
    ),
  ).length;
  const noticeWithGapChars = Array.from(
    `\n\n${DISCORD_OVERSIZED_CARD_NOTICE}`,
  ).length;
  const maxDescription = Math.min(
    DISCORD_MAX_EMBED_DESCRIPTION_CHARS,
    DISCORD_MAX_EMBED_TOTAL_CHARS - titleChars,
  );
  const maxExcerptChars = Math.max(0, maxDescription - noticeWithGapChars - 1);
  if (maxExcerptChars <= 0 || !args.fullBody.trim()) return "";
  const points = Array.from(discordText(args.fullBody));
  if (points.length <= maxExcerptChars) return points.join("");
  return `${points.slice(0, maxExcerptChars).join("").trimEnd()}…`;
}

export function discordInteractionRequiresBoard(body: string): boolean {
  return (
    Array.from(discordText(body)).length > DISCORD_MAX_EMBED_DESCRIPTION_CHARS
  );
}

export function discordCardRequiresBoardFallback(input: {
  interactionId?: string;
  card: Pick<
    SafeExternalChatCard,
    "title" | "body" | "actions" | "selection"
  >;
}): boolean {
  const title = sliceCodePoints(
    input.card.title,
    DISCORD_MAX_EMBED_TITLE_CHARS,
  );
  const bodyText = stripDuplicateTitleParagraphs(input.card.body, title);
  if (discordInteractionRequiresBoard(bodyText)) return true;
  const built = buildWirePayload({
    title,
    bodyText,
    includeOversizedNotice: false,
    selection: input.card.selection,
    actions: input.card.actions ?? [],
    interactionId: input.interactionId,
  });
  return built.exceedsBudget;
}

function discordFallbackBoardLinkLabel(
  kind: IssueThreadInteraction["kind"],
): string {
  if (kind === "request_decision_view") {
    return "Open interactive review in Paperclip";
  }
  if (kind === "request_item_verdicts") {
    return "Review decisions in Paperclip";
  }
  if (kind === "request_confirmation") {
    return "Review in Paperclip";
  }
  return "Open in Paperclip";
}

/**
 * Checks whether an interactive Discord card exceeds Discord's Embed or
 * ActionRow/Component wire limits BEFORE issuing `chat_actions` tokens. When
 * oversized, degrades cleanly to a bounded excerpt + explicit notice +
 * sanitized Paperclip link with zero orphaned action rows.
 */
export function planDiscordInteractionCardFallback(input: {
  interaction: IssueThreadInteraction;
  requiresBoard: boolean;
  taskUrl: string | null;
  title: string;
  body: string;
  actions: SafeExternalChatCardAction[];
  selection: SafeExternalChatCard["selection"] | undefined;
}): {
  exceedsBudget: boolean;
  body: string;
  actions: SafeExternalChatCardAction[];
  selection: SafeExternalChatCard["selection"] | undefined;
} {
  const exceedsBudget =
    input.requiresBoard ||
    discordCardRequiresBoardFallback({
      interactionId: input.interaction.id,
      card: {
        title: input.title,
        body: input.body,
        actions: input.actions,
        selection: input.selection,
      },
    });
  if (!exceedsBudget) {
    return {
      exceedsBudget: false,
      body: input.body,
      actions: input.actions,
      selection: input.selection,
    };
  }
  const boardBody = chatInteractionPresentation(input.interaction, {
    compactChoices: false,
    nativeCustomAnswer: false,
  }).body;
  const excerpt = fitBodyExcerptToEmbedBudget({
    title: input.title,
    fullBody: stripDuplicateTitleParagraphs(boardBody, input.title),
  });
  const body = excerpt
    ? `${excerpt}\n\n${DISCORD_OVERSIZED_CARD_NOTICE}`
    : DISCORD_OVERSIZED_CARD_NOTICE;
  const safeTaskUrl = input.taskUrl
    ? sanitizeExternalChatUrl(input.taskUrl)
    : null;
  return {
    exceedsBudget: true,
    body,
    actions: safeTaskUrl
      ? [
          {
            type: "link",
            label: discordFallbackBoardLinkLabel(input.interaction.kind),
            url: safeTaskUrl,
          },
        ]
      : [],
    selection: undefined,
  };
}

/**
 * Renders a Paperclip publication card into a Discord Embed + ActionRow
 * payload. The returned CardElement carries `paperclipDiscordCard` so
 * `chat-sdk-runtime.ts` emits the exact Discord wire payload on both
 * `postMessage` and `editMessage`.
 */
export function discordPublicationCard(
  payload: SafeChatPublicationPayload,
  state?: DiscordCardState | null,
): DiscordRenderedCardElement | null {
  const card = payload.card;
  if (!card) return null;

  const title = sliceCodePoints(
    card.title,
    DISCORD_MAX_EMBED_TITLE_CHARS,
  );
  const bodyText = stripDuplicateTitleParagraphs(card.body, title);
  const primary = buildWirePayload({
    title,
    bodyText,
    includeOversizedNotice: false,
    selection: card.selection,
    actions: card.actions ?? [],
    interactionId: payload.interactionId,
    state,
  });

  let wirePayload = primary.payload;
  let visibleBody = bodyText;
  let effectiveActions = card.actions ?? [];
  let effectiveSelection = card.selection;

  if (primary.exceedsBudget) {
    const excerpt = fitBodyExcerptToEmbedBudget({
      title,
      fullBody: bodyText,
    });
    const fallbackLinks = fallbackPaperclipLinkActions(payload);
    const fallback = buildWirePayload({
      title,
      bodyText: excerpt,
      includeOversizedNotice: true,
      selection: undefined,
      actions: fallbackLinks,
      interactionId: payload.interactionId,
    });
    wirePayload = fallback.payload;
    visibleBody = excerpt
      ? `${excerpt}\n\n${DISCORD_OVERSIZED_CARD_NOTICE}`
      : DISCORD_OVERSIZED_CARD_NOTICE;
    effectiveActions = fallbackLinks;
    effectiveSelection = undefined;
  }

  const children: CardElement["children"] = [];
  if (visibleBody) children.push(CardText(visibleBody));
  const fallbackButtons: Array<ButtonElement | LinkButtonElement> = [];
  for (const action of effectiveActions) {
    const label = sliceCodePoints(
      action.label,
      DISCORD_MAX_BUTTON_LABEL_CHARS,
    );
    if (action.type === "callback") {
      fallbackButtons.push(
        Button({
          id: action.actionId,
          label,
          style: action.style ?? "default",
          value: payload.interactionId,
          actionType: isChatQuestionFormOpenActionId(action.actionId)
            ? "modal"
            : undefined,
        }),
      );
      continue;
    }
    const safeUrl = sanitizeExternalChatUrl(action.url);
    if (safeUrl) {
      fallbackButtons.push(LinkButton({ label, url: safeUrl }));
    }
  }
  if (fallbackButtons.length > 0) {
    children.push(Actions(fallbackButtons.slice(0, DISCORD_MAX_BUTTONS_PER_ROW)));
  }

  const rendered = Card({ title, children });
  return Object.assign(rendered, {
    paperclipDiscordCard: wirePayload,
    ...(effectiveSelection ? { paperclipSelection: effectiveSelection } : {}),
    ...(payload.interactionId
      ? { paperclipInteractionId: payload.interactionId }
      : {}),
  });
}

/** Extracts the pre-built Discord wire payload from an AdapterPostableMessage. */
export function discordCardPayloadFromMessage(
  message: AdapterPostableMessage | undefined,
): DiscordCardWirePayload | null {
  if (!message || typeof message !== "object" || !("card" in message)) {
    return null;
  }
  const card = (message as { card?: unknown }).card;
  if (!isRecord(card) || !isRecord(card.paperclipDiscordCard)) return null;
  const wire = card.paperclipDiscordCard;
  if (!Array.isArray(wire.embeds) || !Array.isArray(wire.components)) {
    return null;
  }
  return wire as unknown as DiscordCardWirePayload;
}

/**
 * Extracts validated opaque option tokens from a Discord `StringSelect`
 * (`component_type === 3`) interaction payload.
 */
export function discordSelectionValues(
  event: Pick<ActionEvent, "raw">,
): string[] | undefined {
  const raw = isRecord(event.raw) ? event.raw : null;
  const data = raw && isRecord(raw.data) ? raw.data : null;
  if (!data || data.component_type !== 3 || !Array.isArray(data.values)) {
    return undefined;
  }
  if (data.values.length > DISCORD_MAX_SELECT_OPTIONS) return undefined;
  const values: string[] = [];
  for (const item of data.values) {
    if (typeof item !== "string" || !OPAQUE_TOKEN_RE.test(item)) {
      return undefined;
    }
    values.push(item);
  }
  if (new Set(values).size !== values.length) return undefined;
  return values;
}

export function discordComponentSourcePage(
  event: Pick<ActionEvent, "raw">,
): number | undefined {
  const raw = isRecord(event.raw) ? event.raw : null;
  const data = raw && isRecord(raw.data) ? raw.data : null;
  if (!data || typeof data.custom_id !== "string") return undefined;
  const decoded = decodeDiscordCustomId(data.custom_id);
  return parseDiscordPageScopedValue(decoded.value).sourcePage;
}

/**
 * Normalizes Discord component (`component_type === 2` or `3`) interactions:
 * - Single-select (`pcs:<interactionId>`): converts the selected opaque option
 *   token into the standard `question_answer` callback (`actionId = pcq:...`,
 *   `value = <interactionId>`).
 * - Multi-select (`pcsv:<submitActionId>`) and page-scoped pagination buttons:
 *   restores `value = <interactionId>` from the page-scoped `custom_id` so the
 *   handler can verify the interaction binding while still reading the source
 *   page via `discordComponentSourcePage(event)`.
 */
export function normalizeDiscordSelectionAction(
  event: ActionEvent,
): ActionEvent {
  const raw = isRecord(event.raw) ? event.raw : null;
  const data = raw && isRecord(raw.data) ? raw.data : null;
  if (!data || typeof data.custom_id !== "string") {
    return event;
  }
  const decoded = decodeDiscordCustomId(data.custom_id);
  if (data.component_type === 2) {
    const parsed = parseDiscordPageScopedValue(decoded.value);
    if (parsed.sourcePage !== undefined) {
      return {
        ...event,
        actionId: decoded.actionId,
        value: parsed.interactionId,
      };
    }
    return event;
  }
  if (data.component_type !== 3) {
    return event;
  }
  const values = discordSelectionValues(event);
  if (decoded.actionId.startsWith(SINGLE_SELECTION_PREFIX)) {
    const interactionId = decoded.actionId.slice(SINGLE_SELECTION_PREFIX.length);
    if (
      !interactionId ||
      (decoded.value !== undefined && decoded.value !== interactionId) ||
      !values ||
      values.length !== 1 ||
      !values[0]!.startsWith("pcq:")
    ) {
      return event;
    }
    return {
      ...event,
      actionId: values[0]!,
      value: interactionId,
    };
  }
  if (isDiscordMultiSelectControlActionId(decoded.actionId)) {
    const parsed = parseDiscordPageScopedValue(decoded.value);
    return {
      ...event,
      actionId: decoded.actionId,
      value: parsed.interactionId,
    };
  }
  return event;
}

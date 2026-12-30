const MAX_FORWARDED_MESSAGES = 20;
const MAX_FORWARDED_FILES = 20;
const MAX_FORWARDED_DEPTH = 2;
const MAX_BLOCK_NODES = 512;
const MAX_BLOCK_DEPTH = 16;
const MAX_FORWARDED_TEXT = 20_000;
const MAX_TOTAL_FORWARDED_TEXT = 40_000;

const SLACK_CHANNEL_ID_RE = /^[CGD][A-Z0-9]+$/;
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/;
const SLACK_TS_RE = /^\d+\.\d+$/;
const SLACK_ARCHIVE_PATH_RE = /^\/archives\/([CGD][A-Z0-9]+)\/p(\d{7,19})\/?$/;
const SLACK_CLIENT_THREAD_PATH_RE =
  /^\/client\/[TE][A-Z0-9]+\/([CGD][A-Z0-9]+)\/thread\/([CGD][A-Z0-9]+)-(\d+(?:\.\d+)?)\/?$/;
const SLACK_FILE_HOSTS = new Set([
  "files.slack.com",
  "files.slack-gov.com",
  "slack-files.com",
  "slack-files-gov.com",
]);

type RecordValue = Record<string, unknown>;

export interface SlackMessageFile {
  id?: string;
  name?: string;
  title?: string;
  mimetype?: string;
  size?: number;
  original_w?: number;
  original_h?: number;
  url_private?: string;
  url_private_download?: string;
  permalink?: string;
}

export interface SlackForwardedMessage {
  authorId?: string;
  authorName?: string;
  channelId?: string;
  channelName?: string;
  ts?: string;
  threadTs?: string;
  fromUrl?: string;
  footer?: string;
  isReply?: boolean;
  truncated?: boolean;
  text: string;
  files: SlackMessageFile[];
}

export interface SlackForwardedExtraction {
  forwardedMessages: SlackForwardedMessage[];
  nonForwardedRawAttachments: unknown[];
  omittedForwardedMessages: number;
}

function isRecord(value: unknown): value is RecordValue {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function slackTimestamp(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return SLACK_TS_RE.test(trimmed) ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return String(value);
  }
  return undefined;
}

function httpsUrl(value: unknown): string | undefined {
  const raw = nonEmptyString(value);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function slackFileUrl(value: unknown): string | undefined {
  const raw = nonEmptyString(value);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      !SLACK_FILE_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function extractSlackFileShareChannels(file: unknown): string[] {
  if (!isRecord(file)) return [];
  const shares = isRecord(file.shares) ? file.shares : {};
  const publicShares = isRecord(shares.public) ? Object.keys(shares.public) : [];
  const privateShares = isRecord(shares.private) ? Object.keys(shares.private) : [];
  const imShares = isRecord(shares.ims) ? Object.keys(shares.ims) : [];
  const channels = Array.isArray(file.channels)
    ? file.channels.filter((c): c is string => typeof c === "string")
    : [];
  const groups = Array.isArray(file.groups)
    ? file.groups.filter((c): c is string => typeof c === "string")
    : [];
  const ims = Array.isArray(file.ims)
    ? file.ims.filter((c): c is string => typeof c === "string")
    : [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of [
    ...publicShares,
    ...channels,
    ...privateShares,
    ...groups,
    ...imShares,
    ...ims,
  ]) {
    if (SLACK_CHANNEL_ID_RE.test(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered;
}

function archiveDigitsToSlackTs(digits: string): string | undefined {
  if (!/^\d{7,19}$/.test(digits)) return undefined;
  const split = digits.length - 6;
  return `${digits.slice(0, split)}.${digits.slice(split)}`;
}

export function parseSlackMessageUrl(value: unknown): {
  url: string;
  channelId?: string;
  ts?: string;
  threadTs?: string;
} | null {
  const url = httpsUrl(value);
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "slack.com" && !host.endsWith(".slack.com")) return null;

  const archiveMatch = SLACK_ARCHIVE_PATH_RE.exec(parsed.pathname);
  if (archiveMatch) {
    const cidParam = nonEmptyString(parsed.searchParams.get("cid"));
    const channelId =
      (cidParam && SLACK_CHANNEL_ID_RE.test(cidParam) ? cidParam : undefined) ??
      archiveMatch[1];
    const ts = archiveDigitsToSlackTs(archiveMatch[2]);
    const threadTsParam = slackTimestamp(parsed.searchParams.get("thread_ts"));
    return {
      url,
      channelId,
      ts,
      ...(threadTsParam ? { threadTs: threadTsParam } : {}),
    };
  }

  const clientMatch = SLACK_CLIENT_THREAD_PATH_RE.exec(parsed.pathname);
  if (clientMatch) {
    const rawTs = clientMatch[3];
    const ts = rawTs.includes(".")
      ? slackTimestamp(rawTs)
      : archiveDigitsToSlackTs(rawTs);
    return {
      url,
      channelId: clientMatch[1],
      ...(ts ? { ts } : {}),
    };
  }

  return null;
}

export function isSlackForwardedAttachment(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.is_app_unfurl === true) return false;
  if (
    value.is_share === true ||
    value.is_msg_unfurl === true ||
    value.is_reply_unfurl === true ||
    value.is_thread_root_unfurl === true
  ) {
    return true;
  }
  return Boolean(parseSlackMessageUrl(value.from_url ?? value.original_url));
}

export function normalizeSlackFile(value: unknown): SlackMessageFile | null {
  if (!isRecord(value)) return null;
  const id = nonEmptyString(value.id);
  const name = nonEmptyString(value.name);
  const title = nonEmptyString(value.title);
  const urlPrivate = slackFileUrl(value.url_private);
  const urlPrivateDownload = slackFileUrl(value.url_private_download);
  if (!id && !name && !title && !urlPrivate && !urlPrivateDownload) {
    return null;
  }
  const mimetype = nonEmptyString(value.mimetype);
  const size = finiteNonNegativeInt(value.size);
  const originalW = finiteNonNegativeInt(value.original_w);
  const originalH = finiteNonNegativeInt(value.original_h);
  const permalink = httpsUrl(value.permalink);
  return {
    ...(id ? { id } : {}),
    ...(name ?? title ? { name: name ?? title } : {}),
    ...(title ? { title } : {}),
    ...(mimetype ? { mimetype } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(originalW !== undefined ? { original_w: originalW } : {}),
    ...(originalH !== undefined ? { original_h: originalH } : {}),
    ...(urlPrivate ? { url_private: urlPrivate } : {}),
    ...(urlPrivateDownload ? { url_private_download: urlPrivateDownload } : {}),
    ...(permalink ? { permalink } : {}),
  };
}

function fileDedupKeys(file: SlackMessageFile): string[] {
  const keys: string[] = [];
  if (file.id) keys.push(`id:${file.id}`);
  const downloadUrl = file.url_private ?? file.url_private_download;
  if (downloadUrl) keys.push(`url:${downloadUrl}`);
  return keys;
}

function appendUniqueFiles(
  target: SlackMessageFile[],
  seen: Set<string>,
  rawFiles: unknown,
  limit: number,
): void {
  if (!Array.isArray(rawFiles)) return;
  for (const item of rawFiles) {
    if (target.length >= limit) break;
    const normalized = normalizeSlackFile(item);
    if (!normalized) continue;
    const keys = fileDedupKeys(normalized);
    if (keys.length > 0 && keys.some((key) => seen.has(key))) continue;
    for (const key of keys) seen.add(key);
    target.push(normalized);
  }
}

function extractBlockKitText(
  blocks: unknown,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { text: "", truncated: false };
  }
  let nodes = 0;
  let chars = 0;
  let truncated = false;
  const visiting = new WeakSet<object>();

  const take = (value: string): string => {
    if (!value) return "";
    if (chars >= maxChars) {
      truncated = true;
      return "";
    }
    const remaining = maxChars - chars;
    if (value.length > remaining) {
      truncated = true;
      chars += remaining;
      return value.slice(0, remaining);
    }
    chars += value.length;
    return value;
  };

  const renderNode = (node: unknown, depth: number): string => {
    if (depth > MAX_BLOCK_DEPTH || nodes >= MAX_BLOCK_NODES) {
      truncated = true;
      return "";
    }
    if (typeof node === "string") return take(node);
    if (!isRecord(node)) return "";
    if (visiting.has(node)) return "";
    visiting.add(node);
    nodes += 1;
    try {
      const type = typeof node.type === "string" ? node.type : "";
      switch (type) {
        case "text":
        case "plain_text":
        case "mrkdwn":
          return take(typeof node.text === "string" ? node.text : "");
        case "link": {
          const url = nonEmptyString(node.url);
          const label = nonEmptyString(node.text);
          if (url && label && label !== url) return take(`${label} (${url})`);
          return take(label ?? url ?? "");
        }
        case "user": {
          const userId = nonEmptyString(node.user_id);
          return userId ? take(`<@${userId}>`) : "";
        }
        case "channel": {
          const channelId = nonEmptyString(node.channel_id);
          return channelId ? take(`<#${channelId}>`) : "";
        }
        case "usergroup": {
          const groupId = nonEmptyString(node.usergroup_id);
          return groupId ? take(`<!subteam^${groupId}>`) : "";
        }
        case "broadcast": {
          const range = nonEmptyString(node.range);
          return range ? take(`@${range}`) : "";
        }
        case "emoji": {
          const name = nonEmptyString(node.name);
          return name ? take(`:${name}:`) : "";
        }
        case "date": {
          const fallback = nonEmptyString(node.fallback);
          if (fallback) return take(fallback);
          if (typeof node.timestamp === "number" && Number.isFinite(node.timestamp)) {
            const date = new Date(node.timestamp * 1_000);
            if (Number.isFinite(date.getTime())) {
              return take(date.toISOString());
            }
          }
          return "";
        }
        case "section": {
          const parts: string[] = [];
          if (node.text !== undefined) {
            const body = renderNode(node.text, depth + 1).trim();
            if (body) parts.push(body);
          }
          if (Array.isArray(node.fields)) {
            for (const field of node.fields) {
              const value = renderNode(field, depth + 1).trim();
              if (value) parts.push(value);
            }
          }
          return parts.join("\n");
        }
        case "header":
          return renderNode(node.text, depth + 1).trim();
        case "markdown":
          return take(nonEmptyString(node.text) ?? "");
        case "context":
        case "rich_text":
        case "rich_text_list":
        case "rich_text_quote":
        case "rich_text_preformatted":
        case "rich_text_section": {
          if (!Array.isArray(node.elements)) return "";
          const sep =
            type === "rich_text" || type === "rich_text_list"
              ? "\n"
              : type === "context"
                ? " "
                : "";
          return node.elements
            .map((child) => renderNode(child, depth + 1))
            .filter((part) => part.length > 0)
            .join(sep);
        }
        default: {
          if (typeof node.text === "string") return take(node.text);
          if (isRecord(node.text)) return renderNode(node.text, depth + 1);
          if (Array.isArray(node.elements)) {
            return node.elements
              .map((child) => renderNode(child, depth + 1))
              .filter((part) => part.length > 0)
              .join("");
          }
          return "";
        }
      }
    } finally {
      visiting.delete(node);
    }
  };

  const parts: string[] = [];
  for (const block of blocks) {
    if (nodes >= MAX_BLOCK_NODES) {
      truncated = true;
      break;
    }
    const rendered = renderNode(block, 0).trim();
    if (rendered) parts.push(rendered);
  }
  return { text: parts.join("\n"), truncated };
}

function parseFooterChannel(footer: string | undefined): {
  channelId?: string;
  channelName?: string;
  isReply?: boolean;
} {
  if (!footer) return {};
  const isReply = /^Thread in\b/i.test(footer);
  const linkMatch = /<#([CGD][A-Z0-9]+)\|([^>]+)>/.exec(footer);
  if (linkMatch) {
    return {
      channelId: linkMatch[1],
      channelName: linkMatch[2].replace(/^#/, "").trim() || undefined,
      ...(isReply ? { isReply: true } : {}),
    };
  }
  const plainMatch = /^(?:Thread|Posted) in #?([^\s|<>]+)$/i.exec(footer);
  if (plainMatch) {
    return {
      channelName: plainMatch[1].replace(/^#/, "").trim() || undefined,
      ...(isReply ? { isReply: true } : {}),
    };
  }
  return isReply ? { isReply: true } : {};
}

interface ForwardedExtractionBudget {
  remainingChars: number;
  omittedMessages: number;
}

function extractForwardedAttachment(
  attachment: RecordValue,
  depth: number,
  out: SlackForwardedMessage[],
  budget: ForwardedExtractionBudget,
): void {
  if (out.length >= MAX_FORWARDED_MESSAGES) {
    budget.omittedMessages += 1;
    return;
  }

  const parsedUrl = parseSlackMessageUrl(
    attachment.from_url ?? attachment.original_url,
  );
  const footer = nonEmptyString(attachment.footer);
  const footerInfo = parseFooterChannel(footer);

  const messageBlocks = Array.isArray(attachment.message_blocks)
    ? attachment.message_blocks
    : [];
  const wrappedMessages: Array<{
    channel?: string;
    ts?: string;
    message: RecordValue;
  }> = [];
  const directBlocks: unknown[] = [];
  for (const entry of messageBlocks) {
    if (isRecord(entry) && isRecord(entry.message)) {
      wrappedMessages.push({
        channel: nonEmptyString(entry.channel),
        ts: slackTimestamp(entry.ts),
        message: entry.message,
      });
    } else if (isRecord(entry) && typeof entry.type === "string") {
      directBlocks.push(entry);
    }
  }
  const firstWrapped = wrappedMessages[0];

  const rawChannelId =
    nonEmptyString(attachment.channel_id) ??
    firstWrapped?.channel ??
    parsedUrl?.channelId ??
    footerInfo.channelId;
  const channelId =
    rawChannelId && SLACK_CHANNEL_ID_RE.test(rawChannelId)
      ? rawChannelId
      : undefined;

  const rawChannelName =
    nonEmptyString(attachment.channel_name)?.replace(/^#/, "") ??
    footerInfo.channelName;
  const channelName = rawChannelName || undefined;

  const ts =
    slackTimestamp(attachment.ts) ??
    firstWrapped?.ts ??
    parsedUrl?.ts;

  const threadTs =
    slackTimestamp(attachment.thread_ts) ??
    slackTimestamp(firstWrapped?.message.thread_ts) ??
    parsedUrl?.threadTs;

  const rawAuthorId =
    nonEmptyString(attachment.author_id) ??
    nonEmptyString(firstWrapped?.message.user);
  const authorId =
    rawAuthorId && SLACK_USER_ID_RE.test(rawAuthorId) ? rawAuthorId : undefined;
  const authorName =
    nonEmptyString(attachment.author_name) ??
    nonEmptyString(attachment.author_subname);

  const fromUrl =
    parsedUrl?.url ?? httpsUrl(attachment.from_url ?? attachment.original_url);

  const isReply =
    attachment.is_reply_unfurl === true ||
    footerInfo.isReply === true ||
    Boolean(threadTs && ts && threadTs !== ts);

  const maxForMessage = Math.min(MAX_FORWARDED_TEXT, budget.remainingChars);
  let blockKitTruncated = false;

  const textParts: string[] = [];
  const pretext = nonEmptyString(attachment.pretext);
  if (pretext) textParts.push(pretext);

  const title = nonEmptyString(attachment.title);
  const titleLink = httpsUrl(attachment.title_link);
  if (title && titleLink) {
    textParts.push(`${title} (${titleLink})`);
  } else if (title) {
    textParts.push(title);
  } else if (titleLink) {
    textParts.push(titleLink);
  }

  const directText = nonEmptyString(attachment.text);
  if (directText) {
    textParts.push(directText);
  } else {
    const wrappedTexts: string[] = [];
    for (const wrapped of wrappedMessages) {
      const msgText = nonEmptyString(wrapped.message.text);
      if (msgText) {
        wrappedTexts.push(msgText);
      } else {
        const blockResult = extractBlockKitText(
          wrapped.message.blocks,
          maxForMessage,
        );
        if (blockResult.truncated) blockKitTruncated = true;
        if (blockResult.text) wrappedTexts.push(blockResult.text);
      }
    }
    if (wrappedTexts.length > 0) {
      textParts.push(wrappedTexts.join("\n"));
    } else {
      const blockResult = extractBlockKitText(
        [
          ...directBlocks,
          ...(Array.isArray(attachment.blocks) ? attachment.blocks : []),
        ],
        maxForMessage,
      );
      if (blockResult.truncated) blockKitTruncated = true;
      if (blockResult.text) textParts.push(blockResult.text);
    }
  }

  if (Array.isArray(attachment.fields)) {
    for (const field of attachment.fields) {
      if (!isRecord(field)) continue;
      const fieldTitle = nonEmptyString(field.title);
      const fieldValue = nonEmptyString(field.value);
      if (fieldTitle && fieldValue) {
        textParts.push(`${fieldTitle}: ${fieldValue}`);
      } else if (fieldTitle || fieldValue) {
        textParts.push((fieldTitle ?? fieldValue)!);
      }
    }
  }

  if (textParts.length === 0) {
    const fallback = nonEmptyString(attachment.fallback);
    if (fallback) textParts.push(fallback);
  }

  const files: SlackMessageFile[] = [];
  const seenFiles = new Set<string>();
  appendUniqueFiles(files, seenFiles, attachment.files, MAX_FORWARDED_FILES);
  for (const wrapped of wrappedMessages) {
    appendUniqueFiles(
      files,
      seenFiles,
      wrapped.message.files,
      MAX_FORWARDED_FILES,
    );
  }

  const joinedText = textParts.join("\n");
  const truncated = blockKitTruncated || joinedText.length > maxForMessage;
  const text =
    joinedText.length > maxForMessage
      ? joinedText.slice(0, maxForMessage)
      : joinedText;
  budget.remainingChars = Math.max(0, budget.remainingChars - text.length);

  out.push({
    ...(authorId ? { authorId } : {}),
    ...(authorName ? { authorName } : {}),
    ...(channelId ? { channelId } : {}),
    ...(channelName ? { channelName } : {}),
    ...(ts ? { ts } : {}),
    ...(threadTs ? { threadTs } : {}),
    ...(fromUrl ? { fromUrl } : {}),
    ...(footer ? { footer } : {}),
    ...(isReply ? { isReply: true } : {}),
    ...(truncated ? { truncated: true } : {}),
    text,
    files,
  });

  if (depth < MAX_FORWARDED_DEPTH) {
    for (const wrapped of wrappedMessages) {
      if (!Array.isArray(wrapped.message.attachments)) continue;
      for (const nested of wrapped.message.attachments) {
        if (isSlackForwardedAttachment(nested) && isRecord(nested)) {
          extractForwardedAttachment(nested, depth + 1, out, budget);
        }
      }
    }
  }
}

export function extractSlackForwardedMessages(
  raw: unknown,
): SlackForwardedExtraction {
  if (!isRecord(raw) || !Array.isArray(raw.attachments)) {
    return {
      forwardedMessages: [],
      nonForwardedRawAttachments: [],
      omittedForwardedMessages: 0,
    };
  }
  const forwardedMessages: SlackForwardedMessage[] = [];
  const nonForwardedRawAttachments: unknown[] = [];
  const budget: ForwardedExtractionBudget = {
    remainingChars: MAX_TOTAL_FORWARDED_TEXT,
    omittedMessages: 0,
  };

  for (const attachment of raw.attachments) {
    if (isSlackForwardedAttachment(attachment) && isRecord(attachment)) {
      extractForwardedAttachment(attachment, 0, forwardedMessages, budget);
    } else {
      nonForwardedRawAttachments.push(attachment);
    }
  }

  return {
    forwardedMessages,
    nonForwardedRawAttachments,
    omittedForwardedMessages: budget.omittedMessages,
  };
}

export function collectSlackMessageFiles(
  raw: unknown,
  forwardedMessages?: SlackForwardedMessage[],
): SlackMessageFile[] {
  if (!isRecord(raw)) return [];
  const files: SlackMessageFile[] = [];
  const seen = new Set<string>();
  appendUniqueFiles(files, seen, raw.files, MAX_FORWARDED_FILES * 2);
  if (forwardedMessages) {
    for (const forwarded of forwardedMessages) {
      appendUniqueFiles(files, seen, forwarded.files, MAX_FORWARDED_FILES * 2);
    }
  }
  return files;
}

export function collectSlackForwardedOnlyFiles(
  raw: unknown,
  forwardedMessages: SlackForwardedMessage[],
): SlackMessageFile[] {
  if (!isRecord(raw) || forwardedMessages.length === 0) return [];
  const seen = new Set<string>();
  const topLevel: SlackMessageFile[] = [];
  appendUniqueFiles(topLevel, seen, raw.files, MAX_FORWARDED_FILES * 2);
  const forwardedOnly: SlackMessageFile[] = [];
  for (const forwarded of forwardedMessages) {
    appendUniqueFiles(
      forwardedOnly,
      seen,
      forwarded.files,
      MAX_FORWARDED_FILES * 2,
    );
  }
  return forwardedOnly;
}

export function extractSlackMessageFiles(
  raw: unknown,
  options: { includeForwarded?: boolean } = {},
): SlackMessageFile[] {
  const includeForwarded = options.includeForwarded ?? true;
  const forwardedMessages = includeForwarded
    ? extractSlackForwardedMessages(raw).forwardedMessages
    : undefined;
  return collectSlackMessageFiles(raw, forwardedMessages);
}

export function extractSlackForwardedOnlyFiles(raw: unknown): SlackMessageFile[] {
  if (!isRecord(raw)) return [];
  const { forwardedMessages } = extractSlackForwardedMessages(raw);
  return collectSlackForwardedOnlyFiles(raw, forwardedMessages);
}

export function toSlackFileView(file: SlackMessageFile) {
  return {
    id: file.id,
    name: file.name,
    mimetype: file.mimetype,
    size: file.size,
  };
}

export function toSlackForwardedMessageView(forwarded: SlackForwardedMessage) {
  return {
    ...(forwarded.authorId ? { authorId: forwarded.authorId } : {}),
    ...(forwarded.authorName ? { authorName: forwarded.authorName } : {}),
    ...(forwarded.channelId ? { channelId: forwarded.channelId } : {}),
    ...(forwarded.channelName ? { channelName: forwarded.channelName } : {}),
    ...(forwarded.ts ? { ts: forwarded.ts } : {}),
    ...(forwarded.threadTs ? { threadTs: forwarded.threadTs } : {}),
    ...(forwarded.fromUrl ? { fromUrl: forwarded.fromUrl } : {}),
    ...(forwarded.isReply ? { isReply: true } : {}),
    ...(forwarded.truncated ? { truncated: true } : {}),
    text: forwarded.text,
    files: forwarded.files.map(toSlackFileView),
  };
}

export function formatSlackForwardedMessage(
  forwarded: SlackForwardedMessage,
  renderedBodyText?: string,
): string {
  const authorPart =
    forwarded.authorName &&
    forwarded.authorId &&
    forwarded.authorName !== forwarded.authorId
      ? ` from ${forwarded.authorName} (${forwarded.authorId})`
      : forwarded.authorName
        ? ` from ${forwarded.authorName}`
        : forwarded.authorId
          ? ` from ${forwarded.authorId}`
          : "";

  const metaParts: string[] = [];
  if (forwarded.channelId) {
    metaParts.push(`channel ${forwarded.channelId}`);
  }
  if (
    forwarded.threadTs &&
    (forwarded.threadTs !== forwarded.ts || forwarded.isReply)
  ) {
    metaParts.push(`thread ${forwarded.threadTs}`);
  }
  if (forwarded.ts) {
    metaParts.push(`ts ${forwarded.ts}`);
  }

  let locationPart = "";
  if (forwarded.channelName) {
    locationPart =
      metaParts.length > 0
        ? ` in #${forwarded.channelName} (${metaParts.join(", ")})`
        : ` in #${forwarded.channelName}`;
  } else if (metaParts.length > 0) {
    locationPart = ` (${metaParts.join(", ")})`;
  }

  const lines: string[] = [
    `Forwarded Slack message${authorPart}${locationPart}:`,
  ];

  if (forwarded.fromUrl) {
    lines.push(`Source: ${forwarded.fromUrl}`);
  }

  const body = (renderedBodyText ?? forwarded.text).trim();
  if (body) {
    for (const line of body.split(/\r?\n/)) {
      lines.push(line ? `> ${line}` : ">");
    }
  }

  if (forwarded.truncated) {
    lines.push(
      "[Forwarded text truncated; inspect the source message for the full content.]",
    );
  }

  if (forwarded.files.length > 0) {
    const fileDescriptions = forwarded.files.map((file) => {
      const label = file.name ?? file.title ?? file.id ?? "unnamed file";
      const details: string[] = [];
      if (file.mimetype) details.push(file.mimetype);
      if (file.id) details.push(`file ${file.id}`);
      return details.length > 0 ? `${label} (${details.join(", ")})` : label;
    });
    lines.push(`Files: ${fileDescriptions.join(", ")}`);
  }

  return lines.join("\n");
}

export function formatSlackForwardedOmissionNotice(
  omittedCount: number,
): string | null {
  if (!Number.isInteger(omittedCount) || omittedCount <= 0) return null;
  return `[${omittedCount} more forwarded ${omittedCount === 1 ? "message" : "messages"} omitted]`;
}

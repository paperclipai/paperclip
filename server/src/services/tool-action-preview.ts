import { redactEventPayload, redactSensitiveText } from "../redaction.js";

const REDACTED_ARGUMENT_SENTINEL = "***REDACTED***";

const ENVELOPE_KEYS = new Set([
  "input",
  "payload",
  "data",
  "params",
  "body",
  "arguments",
]);

const CONTENT_FIELD_KEYS = new Set([
  "body",
  "text",
  "textcontent",
  "markdown",
  "markdowncontent",
  "message",
  "content",
  "description",
  "comment",
  "html",
  "htmlbody",
  "htmlcontent",
  "summary",
  "note",
  "notebody",
  "reply",
  "replybody",
  "emailbody",
  "post",
  "snippet",
  "prompt",
]);

const MAX_ENVELOPE_DEPTH = 3;
const MAX_NESTING_DEPTH = 3;
const MAX_METADATA_FIELDS = 6;
const MAX_CONTENT_BLOCKS = 2;
const MAX_SHORT_VALUE_LENGTH = 140;
const MAX_CONTENT_BLOCK_LENGTH = 2000;
const MAX_ARRAY_PREVIEW_ITEMS = 5;

export type ToolActionPreviewTool = {
  name: string;
  displayName?: string | null;
  risk: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeFieldKey(key: string): string {
  return key.replace(/[_-]+/g, "").toLowerCase();
}

function cutWholeCharacters(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${cutWholeCharacters(text, max - 1).trimEnd()}…`;
}

function sanitizeRedactedText(text: string): string {
  const redacted = redactSensitiveText(text);
  if (!redacted.includes(REDACTED_ARGUMENT_SENTINEL)) return redacted;
  return redacted.split(REDACTED_ARGUMENT_SENTINEL).join("hidden for privacy");
}

export function humanizeArgumentKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return key;
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function isIdentifierArgumentKey(key: string): boolean {
  return (
    /(^|[_-])(id|ids|uuid|guid|key|token|hash|sha\d*)$/i.test(key) ||
    /[a-z0-9](Id|ID|Ids|IDs|IDS|Uuid|UUID|Guid|GUID|Key|Token|Hash|Sha\d*|SHA\d*)$/.test(
      key,
    )
  );
}

function unwrapEnvelopeObject(
  root: Record<string, unknown>,
): Record<string, unknown> {
  let current = root;
  for (let depth = 0; depth < MAX_ENVELOPE_DEPTH; depth += 1) {
    const keys = Object.keys(current);
    if (keys.length !== 1) break;
    const onlyKey = keys[0]!;
    if (!ENVELOPE_KEYS.has(onlyKey.toLowerCase())) break;
    const inner = current[onlyKey];
    if (!isPlainObject(inner)) break;
    current = inner;
  }
  return current;
}

function formatPrimitiveArray(values: unknown[]): string | null {
  if (values.length === 0) return null;
  const formatted: string[] = [];
  for (const item of values) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (!trimmed) continue;
      formatted.push(sanitizeRedactedText(trimmed.replace(/\s+/g, " ")));
    } else if (typeof item === "number" || typeof item === "boolean") {
      formatted.push(String(item));
    } else {
      return null;
    }
  }
  if (formatted.length === 0) return null;
  const shown = formatted.slice(0, MAX_ARRAY_PREVIEW_ITEMS);
  const extra = formatted.length - shown.length;
  const joined =
    extra > 0 ? `${shown.join(", ")}, +${extra} more` : shown.join(", ");
  return truncateText(joined, MAX_SHORT_VALUE_LENGTH);
}

function nonEmptyNormalizedStringKeys(
  obj: Record<string, unknown>,
): Set<string> {
  const present = new Set<string>();
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "string" && value.trim().length > 0) {
      present.add(normalizeFieldKey(key));
    }
  }
  return present;
}

function shouldSkipDuplicateContentKey(
  normalizedKey: string,
  siblingStringKeys: Set<string>,
): boolean {
  if (
    (normalizedKey === "textcontent" || normalizedKey === "text") &&
    (siblingStringKeys.has("markdowncontent") ||
      siblingStringKeys.has("markdown"))
  ) {
    return true;
  }
  if (
    (normalizedKey === "html" ||
      normalizedKey === "htmlbody" ||
      normalizedKey === "htmlcontent") &&
    (siblingStringKeys.has("markdowncontent") ||
      siblingStringKeys.has("markdown") ||
      siblingStringKeys.has("body") ||
      siblingStringKeys.has("text") ||
      siblingStringKeys.has("textcontent"))
  ) {
    return true;
  }
  return false;
}

type CollectedField = {
  label: string;
  value: string;
  isContentBlock: boolean;
};

function collectFlattenedFields(
  obj: Record<string, unknown>,
  prefixKeys: string[],
  depth: number,
  out: CollectedField[],
): void {
  const siblingStringKeys = nonEmptyNormalizedStringKeys(obj);

  for (const [key, value] of Object.entries(obj)) {
    if (isIdentifierArgumentKey(key)) continue;

    const normalizedKey = normalizeFieldKey(key);
    if (shouldSkipDuplicateContentKey(normalizedKey, siblingStringKeys)) {
      continue;
    }

    const keyPath = [...prefixKeys, key];
    const label = keyPath.map(humanizeArgumentKey).join(" ");

    if (isPlainObject(value)) {
      if (depth < MAX_NESTING_DEPTH) {
        collectFlattenedFields(value, keyPath, depth + 1, out);
      }
      continue;
    }

    if (Array.isArray(value)) {
      const rendered = formatPrimitiveArray(value);
      if (rendered !== null) {
        out.push({ label, value: rendered, isContentBlock: false });
      }
      continue;
    }

    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) continue;
      const sanitized = sanitizeRedactedText(trimmed);
      const isContentKey = CONTENT_FIELD_KEYS.has(normalizedKey);
      const isLongOrMultiline =
        sanitized.includes("\n") || sanitized.length > MAX_SHORT_VALUE_LENGTH;

      if (isContentKey && isLongOrMultiline) {
        out.push({
          label,
          value: truncateText(sanitized, MAX_CONTENT_BLOCK_LENGTH),
          isContentBlock: true,
        });
      } else {
        const singleLine = sanitized.replace(/\s+/g, " ");
        out.push({
          label,
          value: truncateText(singleLine, MAX_SHORT_VALUE_LENGTH),
          isContentBlock: false,
        });
      }
      continue;
    }

    if (typeof value === "number" || typeof value === "boolean") {
      out.push({ label, value: String(value), isContentBlock: false });
    }
  }
}

function resolveRedactedArgumentsObject(input: {
  parameters?: unknown;
  argumentsSummary: { summary: string };
}): Record<string, unknown> | null {
  if (input.parameters !== undefined) {
    const redacted = isPlainObject(input.parameters)
      ? redactEventPayload(input.parameters)
      : input.parameters;
    return isPlainObject(redacted) ? redacted : null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(input.argumentsSummary.summary);
  } catch {
    return null;
  }
  return isPlainObject(parsed) ? parsed : null;
}

export function buildHumanizedActionPreview(input: {
  tool: ToolActionPreviewTool;
  parameters?: unknown;
  argumentsSummary: { summary: string };
}): string {
  const actionName = input.tool.displayName?.trim() || input.tool.name;
  const trustLine =
    input.tool.risk === "destructive"
      ? `${actionName}. This can permanently change or remove data.`
      : actionName;

  const parsed = resolveRedactedArgumentsObject(input);
  if (!parsed) return trustLine;

  const unwrapped = unwrapEnvelopeObject(parsed);
  const collected: CollectedField[] = [];
  collectFlattenedFields(unwrapped, [], 0, collected);

  const metadataLines: string[] = [];
  const contentBlocks: string[] = [];

  for (const field of collected) {
    if (field.isContentBlock) {
      if (contentBlocks.length < MAX_CONTENT_BLOCKS) {
        contentBlocks.push(`**${field.label}:**\n\n${field.value}`);
      }
    } else if (metadataLines.length < MAX_METADATA_FIELDS) {
      metadataLines.push(`**${field.label}:** ${field.value}`);
    }
  }

  const headerLine =
    metadataLines.length > 0
      ? [trustLine, ...metadataLines].join(" · ")
      : trustLine;

  if (contentBlocks.length === 0) return headerLine;
  return [headerLine, ...contentBlocks].join("\n\n");
}

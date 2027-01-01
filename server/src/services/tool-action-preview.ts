import {
  classifyToolActionRiskTier,
  defaultImpactSummary,
  humanizeToolActionName,
  looksLikeRawToolSlug,
  parseToolSlug,
  type ToolActionApprovalContentPreview,
  type ToolActionApprovalDiffField,
  type ToolActionApprovalParameter,
  type ToolActionApprovalRiskTier,
} from "@paperclipai/shared";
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
  rawKey: string;
  normalizedKey: string;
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
    const rawKey = keyPath.join(".");

    if (isPlainObject(value)) {
      if (depth < MAX_NESTING_DEPTH) {
        collectFlattenedFields(value, keyPath, depth + 1, out);
      }
      continue;
    }

    if (Array.isArray(value)) {
      const rendered = formatPrimitiveArray(value);
      if (rendered !== null) {
        out.push({ label, rawKey, normalizedKey, value: rendered, isContentBlock: false });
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
          rawKey,
          normalizedKey,
          value: truncateText(sanitized, MAX_CONTENT_BLOCK_LENGTH),
          isContentBlock: true,
        });
      } else {
        const singleLine = sanitized.replace(/\s+/g, " ");
        out.push({
          label,
          rawKey,
          normalizedKey,
          value: truncateText(singleLine, MAX_SHORT_VALUE_LENGTH),
          isContentBlock: false,
        });
      }
      continue;
    }

    if (typeof value === "number" || typeof value === "boolean") {
      out.push({ label, rawKey, normalizedKey, value: String(value), isContentBlock: false });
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

const TARGET_LABEL_PRIORITY_KEYS = [
  "subject",
  "threadtitle",
  "title",
  "name",
  "customername",
  "channelname",
  "channel",
  "recipient",
  "to",
  "customeremail",
  "email",
  "domain",
  "hostname",
  "recordname",
  "repository",
  "repo",
  "branch",
  "path",
  "filename",
  "target",
  "resource",
] as const;

const TARGET_SECONDARY_KEYS = [
  "customeremail",
  "email",
  "customername",
  "channel",
  "channelname",
  "repository",
  "repo",
  "zone",
  "zonename",
  "domain",
  "environment",
] as const;

const TARGET_URL_KEYS = new Set([
  "url",
  "href",
  "link",
  "threadurl",
  "issueurl",
  "prurl",
  "permalink",
  "targeturl",
]);

const RATIONALE_KEYS = new Set([
  "reason",
  "rationale",
  "approvalrationale",
  "closurereason",
  "explanation",
  "why",
]);

const MAX_STRUCTURED_PARAMETERS = 12;

function shortenOpaqueId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 14) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

function collectIdentifierHint(obj: Record<string, unknown>): { label: string; value: string } | null {
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value !== "string" && typeof value !== "number") continue;
    const str = String(value).trim();
    if (!str) continue;
    const normalized = normalizeFieldKey(key);
    if (
      normalized === "threadid" ||
      normalized === "issueid" ||
      normalized === "recordid" ||
      normalized === "postid" ||
      normalized === "messageid" ||
      normalized === "channelid" ||
      normalized === "prnumber" ||
      normalized === "pullnumber" ||
      normalized === "number" ||
      normalized === "id"
    ) {
      return {
        label: humanizeArgumentKey(key),
        value: typeof value === "number" ? `#${str}` : shortenOpaqueId(sanitizeRedactedText(str)),
      };
    }
  }
  return null;
}

function formatDiffScalar(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    return truncateText(sanitizeRedactedText(trimmed.replace(/\s+/g, " ")), MAX_SHORT_VALUE_LENGTH);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return formatPrimitiveArray(value);
  }
  return null;
}

function extractDiffFields(obj: Record<string, unknown>): ToolActionApprovalDiffField[] {
  const pairs: Array<[string, string]> = [
    ["before", "after"],
    ["previous", "next"],
    ["old", "new"],
    ["oldValue", "newValue"],
    ["current", "proposed"],
  ];
  for (const [beforeKey, afterKey] of pairs) {
    const beforeObj = obj[beforeKey];
    const afterObj = obj[afterKey];
    if (!isPlainObject(beforeObj) || !isPlainObject(afterObj)) continue;
    const keys = Array.from(new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]));
    const diffs: ToolActionApprovalDiffField[] = [];
    for (const key of keys) {
      if (isIdentifierArgumentKey(key)) continue;
      const beforeVal = formatDiffScalar(beforeObj[key]);
      const afterVal = formatDiffScalar(afterObj[key]);
      if (beforeVal === afterVal) continue;
      if (beforeVal === null && afterVal === null) continue;
      diffs.push({
        label: humanizeArgumentKey(key),
        rawKey: key,
        before: beforeVal,
        after: afterVal,
      });
    }
    if (diffs.length > 0) return diffs.slice(0, MAX_STRUCTURED_PARAMETERS);
  }
  return [];
}

function extractFullTargetUrl(
  obj: Record<string, unknown>,
  depth = 0,
): string | null {
  if (depth > 2) return null;
  for (const [key, value] of Object.entries(obj)) {
    const normalized = normalizeFieldKey(key);
    if (typeof value === "string" && TARGET_URL_KEYS.has(normalized)) {
      const sanitized = sanitizeRedactedText(value.trim());
      if (/^https?:\/\//i.test(sanitized)) {
        try {
          const parsed = new URL(sanitized);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            return parsed.toString();
          }
        } catch {
          // Ignore malformed URLs
        }
      }
    } else if (isPlainObject(value) && depth < 2) {
      const nested = extractFullTargetUrl(value, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

export interface StructuredToolActionDetails {
  targetLabel: string | null;
  targetSecondary: string | null;
  targetUrl: string | null;
  rationale: string | null;
  contentPreview: ToolActionApprovalContentPreview | null;
  parameters: ToolActionApprovalParameter[];
  diffFields: ToolActionApprovalDiffField[];
}

export function extractStructuredToolActionDetails(input: {
  parameters?: unknown;
  argumentsSummary: { summary: string };
}): StructuredToolActionDetails {
  const parsed = resolveRedactedArgumentsObject(input);
  if (!parsed) {
    return {
      targetLabel: null,
      targetSecondary: null,
      targetUrl: null,
      rationale: null,
      contentPreview: null,
      parameters: [],
      diffFields: [],
    };
  }

  const unwrapped = unwrapEnvelopeObject(parsed);
  const collected: CollectedField[] = [];
  collectFlattenedFields(unwrapped, [], 0, collected);
  const diffFields = extractDiffFields(unwrapped);

  let targetLabel: string | null = null;
  let targetLabelKey: string | null = null;
  for (const key of TARGET_LABEL_PRIORITY_KEYS) {
    const match = collected.find((field) => !field.isContentBlock && field.normalizedKey === key);
    if (match) {
      targetLabel = match.value;
      targetLabelKey = match.normalizedKey;
      break;
    }
  }

  let targetSecondary: string | null = null;
  for (const key of TARGET_SECONDARY_KEYS) {
    if (key === targetLabelKey) continue;
    const match = collected.find((field) => !field.isContentBlock && field.normalizedKey === key);
    if (match && match.value !== targetLabel) {
      targetSecondary = match.value;
      break;
    }
  }

  const identifierHint = collectIdentifierHint(unwrapped);
  if (!targetLabel && identifierHint) {
    targetLabel = `${identifierHint.label} ${identifierHint.value}`;
  } else if (identifierHint && targetLabel && !targetLabel.includes(identifierHint.value)) {
    targetSecondary = targetSecondary
      ? `${targetSecondary} · ${identifierHint.value}`
      : identifierHint.value;
  }

  const targetUrl = extractFullTargetUrl(unwrapped);

  let rationale: string | null = null;
  let rationaleRawKey: string | null = null;
  for (const field of collected) {
    const stripped = field.normalizedKey.replace(/^_/, "");
    if (RATIONALE_KEYS.has(stripped)) {
      rationale = field.value;
      rationaleRawKey = field.rawKey;
      break;
    }
  }

  let contentPreview: ToolActionApprovalContentPreview | null = null;
  const contentBlock = collected.find((field) => field.isContentBlock);
  if (contentBlock) {
    contentPreview = { label: contentBlock.label, value: contentBlock.value };
  } else {
    const shortContentField = collected.find(
      (field) =>
        CONTENT_FIELD_KEYS.has(field.normalizedKey) &&
        field.rawKey !== rationaleRawKey &&
        field.value.length >= 24,
    );
    if (shortContentField) {
      contentPreview = { label: shortContentField.label, value: shortContentField.value };
    }
  }

  const parameters: ToolActionApprovalParameter[] = collected
    .filter((field) => {
      if (field.rawKey === rationaleRawKey && field.rawKey.startsWith("_")) return false;
      return true;
    })
    .slice(0, MAX_STRUCTURED_PARAMETERS)
    .map((field) => ({
      label: field.label,
      value: field.value,
      rawKey: field.rawKey,
      ...(field.isContentBlock ? { isContentBlock: true } : {}),
    }));

  if (parameters.length === 0 && identifierHint) {
    parameters.push({
      label: identifierHint.label,
      value: identifierHint.value,
      rawKey: identifierHint.label.toLowerCase().replace(/\s+/g, "_"),
    });
  }

  return {
    targetLabel,
    targetSecondary,
    targetUrl,
    rationale,
    contentPreview,
    parameters,
    diffFields,
  };
}

/**
 * Build the non-sensitive structural payload persisted in `approvals.payload`
 * for `tool_gateway` formal approvals.
 *
 * Sensitive tool arguments, targets, rationale, and outbound content previews
 * remain exclusively in `tool_action_requests` / `tool_invocations` (which are
 * scrubbed by the connection content-deletion workflow) and are hydrated on
 * read via `hydrateToolActionApprovals`.
 */
export function buildPersistedToolActionApprovalPayload(input: {
  tool: {
    name: string;
    displayName?: string | null;
    risk: string;
    applicationDisplayName?: string | null;
    applicationKey?: string | null;
  };
  invocationId: string;
  actionRequestId: string;
  argumentsHash: string;
  issueId?: string | null;
  issueIdentifier?: string | null;
}): Record<string, unknown> {
  const parsedSlug = parseToolSlug(input.tool.name);
  const rawAppName = input.tool.applicationDisplayName?.trim();
  const appDisplayName =
    rawAppName && !looksLikeRawToolSlug(rawAppName) ? rawAppName : parsedSlug.appDisplayName;
  const appKey = input.tool.applicationKey?.trim().toLowerCase() || parsedSlug.appKey;
  const actionDisplayName = humanizeToolActionName(input.tool.name, input.tool.displayName);

  const riskTier: ToolActionApprovalRiskTier = classifyToolActionRiskTier({
    risk: input.tool.risk,
    toolName: input.tool.name,
    actionDisplayName,
  });
  const impactSummary = defaultImpactSummary(riskTier, actionDisplayName);
  const batchScope = input.issueId ?? input.issueIdentifier ?? "unlinked";
  const batchKey = `${batchScope}:${appKey}:${parsedSlug.actionKey}`;

  return {
    title: `${appDisplayName}: ${actionDisplayName}`,
    summary: impactSummary,
    source: "tool_gateway",
    appDisplayName,
    appKey,
    actionDisplayName,
    riskTier,
    impactSummary,
    batchKey,
    issueId: input.issueId ?? null,
    ...(input.issueIdentifier ? { issueIdentifier: input.issueIdentifier } : {}),
    invocationId: input.invocationId,
    actionRequestId: input.actionRequestId,
    tool: input.tool.name,
    risk: input.tool.risk,
    argumentsHash: input.argumentsHash,
  };
}

/**
 * Build the read-hydrated payload for a `tool_gateway` approval by combining
 * structural metadata with sanitized arguments/previews from `tool_action_requests`.
 */
export function buildToolActionApprovalPayload(input: {
  tool: ToolActionPreviewTool & {
    applicationDisplayName?: string | null;
    applicationKey?: string | null;
  };
  invocationId: string;
  actionRequestId: string;
  argumentsHash: string;
  argumentsSummary: { summary: string };
  parameters?: unknown;
  structuredDetails?: StructuredToolActionDetails | null;
  previewMarkdown: string;
  issueId?: string | null;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
}): Record<string, unknown> {
  const parsedSlug = parseToolSlug(input.tool.name);
  const rawAppName = input.tool.applicationDisplayName?.trim();
  const appDisplayName =
    rawAppName && !looksLikeRawToolSlug(rawAppName) ? rawAppName : parsedSlug.appDisplayName;
  const appKey = input.tool.applicationKey?.trim().toLowerCase() || parsedSlug.appKey;
  const actionDisplayName = humanizeToolActionName(input.tool.name, input.tool.displayName);

  const structured =
    input.structuredDetails ??
    extractStructuredToolActionDetails({
      parameters: input.parameters,
      argumentsSummary: input.argumentsSummary,
    });

  const riskTier: ToolActionApprovalRiskTier = classifyToolActionRiskTier({
    risk: input.tool.risk,
    toolName: input.tool.name,
    actionDisplayName,
  });
  const impactSummary = defaultImpactSummary(riskTier, actionDisplayName);
  const batchScope = input.issueId ?? input.issueIdentifier ?? "unlinked";
  const batchKey = `${batchScope}:${appKey}:${parsedSlug.actionKey}`;

  const title = structured.targetLabel
    ? `${actionDisplayName}: ${structured.targetLabel}`
    : `${appDisplayName}: ${actionDisplayName}`;

  return {
    title,
    summary: structured.rationale ?? impactSummary,
    source: "tool_gateway",
    appDisplayName,
    appKey,
    actionDisplayName,
    targetLabel: structured.targetLabel,
    targetSecondary: structured.targetSecondary,
    targetUrl: structured.targetUrl,
    riskTier,
    impactSummary,
    rationale: structured.rationale,
    previewMarkdown: input.previewMarkdown,
    contentPreview: structured.contentPreview,
    parameters: structured.parameters,
    diffFields: structured.diffFields,
    batchKey,
    issueId: input.issueId ?? null,
    ...(input.issueIdentifier ? { issueIdentifier: input.issueIdentifier } : {}),
    ...(input.issueTitle ? { issueTitle: input.issueTitle } : {}),
    invocationId: input.invocationId,
    actionRequestId: input.actionRequestId,
    tool: input.tool.name,
    risk: input.tool.risk,
    argumentsHash: input.argumentsHash,
    argumentsSummaryJson: input.argumentsSummary.summary,
  };
}

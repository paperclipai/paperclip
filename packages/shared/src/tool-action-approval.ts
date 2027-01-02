import { humanizeConnectionDisplayName } from "./humanize-connection.js";

export type ToolActionApprovalRiskTier = "reversible" | "external_public" | "destructive";

export interface ToolActionApprovalParameter {
  label: string;
  value: string;
  rawKey: string;
  isContentBlock?: boolean;
}

export interface ToolActionApprovalDiffField {
  label: string;
  rawKey: string;
  before: string | null;
  after: string | null;
}

export interface ToolActionApprovalContentPreview {
  label: string;
  value: string;
}

export interface ToolActionApprovalMetadata {
  source: "tool_gateway";
  appDisplayName: string;
  appKey: string;
  actionDisplayName: string;
  targetLabel: string | null;
  targetSecondary: string | null;
  targetUrl: string | null;
  riskTier: ToolActionApprovalRiskTier;
  impactSummary: string;
  rationale: string | null;
  previewMarkdown: string | null;
  contentPreview: ToolActionApprovalContentPreview | null;
  parameters: ToolActionApprovalParameter[];
  diffFields: ToolActionApprovalDiffField[];
  batchKey: string;
  issueId: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  toolSlug: string;
  actionRequestId: string | null;
  invocationId: string | null;
  argumentsHash: string | null;
  argumentsSummaryJson: string | null;
  rawRisk: string | null;
}

const KNOWN_APP_DISPLAY_NAMES: Record<string, string> = {
  plain: "Plain",
  buffer: "Buffer",
  cloudflare: "Cloudflare",
  github: "GitHub",
  gitlab: "GitLab",
  slack: "Slack",
  linear: "Linear",
  notion: "Notion",
  gmail: "Gmail",
  google: "Google",
  "google-workspace": "Google Workspace",
  "google-calendar": "Google Calendar",
  "google-drive": "Google Drive",
  stripe: "Stripe",
  hubspot: "HubSpot",
  salesforce: "Salesforce",
  zendesk: "Zendesk",
  intercom: "Intercom",
  jira: "Jira",
  figma: "Figma",
  sentry: "Sentry",
  datadog: "Datadog",
  honeycomb: "Honeycomb",
  vercel: "Vercel",
  netlify: "Netlify",
  supabase: "Supabase",
  neon: "Neon",
  postgres: "PostgreSQL",
  x: "X",
  twitter: "X",
  discord: "Discord",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  youcom: "You.com",
};

const KNOWN_ACTION_PHRASES: Record<string, string> = {
  markthreadasdone: "Mark thread as done",
  markthreadastodo: "Mark thread as todo",
  markasdone: "Mark as done",
  markasread: "Mark as read",
  markasunread: "Mark as unread",
  replytothread: "Reply to thread",
  replytoemail: "Reply to email",
  sendnewemail: "Send new email",
  sendemail: "Send email",
  sendmessage: "Send message",
  sendslackmessage: "Send Slack message",
  postmessage: "Post message",
  createpost: "Create post",
  publishpost: "Publish post",
  schedulepost: "Schedule post",
  deletepost: "Delete post",
  createthread: "Create thread",
  closethread: "Close thread",
  deletethread: "Delete thread",
  lockthread: "Lock thread",
  mergethread: "Merge thread",
  mergethreads: "Merge threads",
  addlabel: "Add label",
  addlabels: "Add labels",
  removelabel: "Remove label",
  removelabels: "Remove labels",
  assignthread: "Assign thread",
  unassignthread: "Unassign thread",
  snoozethread: "Snooze thread",
  createissue: "Create issue",
  updateissue: "Update issue",
  closeissue: "Close issue",
  deleteissue: "Delete issue",
  createpullrequest: "Create pull request",
  mergepullrequest: "Merge pull request",
  updatednsrecord: "Update DNS record",
  creatednsrecord: "Create DNS record",
  deletednsrecord: "Delete DNS record",
  purgecache: "Purge cache",
  deletemessage: "Delete message",
  deletechannel: "Delete channel",
  deleterecord: "Delete record",
  updaterecord: "Update record",
  createrecord: "Create record",
};

const SAFE_REVERSIBLE_ACTION_KEYS = new Set<string>([
  "markthreadasdone",
  "markthreadastodo",
  "markasdone",
  "markasread",
  "markasunread",
  "snoozethread",
  "unsnoozethread",
  "addlabel",
  "addlabels",
  "removelabel",
  "removelabels",
  "assignthread",
  "unassignthread",
  "closethread",
  "reopenthread",
  "closeissue",
  "reopenissue",
  "closeticket",
  "reopenticket",
  "addnote",
  "addinternalnote",
  "createnote",
  "updatethreadpriority",
  "setthreadpriority",
]);

const REVERSIBLE_ACTION_RE =
  /(?:^|[\s._:-])(mark(?:thread)?asdone|markasdone|mark(?:thread)?astodo|markasread|markasunread|snooze|unsnooze|addlabel|addlabels|removelabel|removelabels|assignthread|unassignthread|bookmark|star|pin|unpin|mute|unmute|categorize|triage|addnote|createnote|addinternalnote|closethread|closeissue|closeticket)(?:$|[\s._:-])/i;

const EXTERNAL_PUBLIC_ACTION_RE =
  /(?:^|[\s._:-])(publish|post|tweet|share|broadcast|send|send(?:new)?email|replyto(?:email|thread)|send(?:slack)?message|postmessage|createpost|schedulepost|announce|invite|notify|dispatch|comment|reply|createcomment|addcomment)(?:$|[\s._:-])/i;

const DESTRUCTIVE_ACTION_RE =
  /(?:^|[\s._:-])(delete|remove|destroy|purge|drop|revoke|terminate|wipe|cancel_subscription|cancelsubscription|refund|charge|transfer|move_funds|movefunds|close_account|closeaccount|archive_workspace|archiveworkspace|forcepush|force_push|merge(?:thread|threads|pullrequest|pr)|lockthread|reset|truncate|ban|kick|suspend)(?:$|[\s._:-])/i;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeRiskTier(value: unknown): ToolActionApprovalRiskTier | null {
  if (value === "reversible" || value === "external_public" || value === "destructive") {
    return value;
  }
  if (value === "external_visible") return "external_public";
  return null;
}

function sentenceCaseWords(raw: string): string {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return raw;
  const lower = spaced.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function looksLikeBareActionSlug(value: string, leaf: string): boolean {
  if (looksLikeRawToolSlug(value)) return true;
  if (/[_:]/.test(value)) return true;
  if (!/\s/.test(value)) {
    const compact = value.replace(/[._-]+/g, "").toLowerCase();
    if (KNOWN_ACTION_PHRASES[compact]) return true;
    if (leaf && !/\s/.test(leaf) && value.toLowerCase() === leaf.toLowerCase()) return true;
    if (/[a-z][A-Z]/.test(value)) return true;
    if (value === value.toLowerCase()) return true;
  }
  return false;
}

export function humanizeToolActionName(rawAction: string, displayName?: string | null): string {
  const leaf = rawAction.includes(":")
    ? rawAction.slice(rawAction.lastIndexOf(":") + 1).trim()
    : rawAction.trim();
  const explicit = nonEmptyString(displayName);
  if (explicit && !looksLikeBareActionSlug(explicit, leaf)) {
    return explicit;
  }
  const source = explicit && !looksLikeRawToolSlug(explicit) ? explicit : leaf;
  if (!source) return "Run tool action";
  const compact = source.replace(/[\s._-]+/g, "").toLowerCase();
  if (KNOWN_ACTION_PHRASES[compact]) {
    return KNOWN_ACTION_PHRASES[compact];
  }
  if (/[A-Z._\s-]/.test(source)) {
    return sentenceCaseWords(source);
  }
  return sentenceCaseWords(humanizeConnectionDisplayName(source));
}

export function looksLikeRawToolSlug(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^mcp\./i.test(trimmed)) return true;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(trimmed)) return true;
  if (/^[a-z0-9._-]+:[a-z0-9._-]+$/i.test(trimmed)) return true;
  return false;
}

export function parseToolSlug(rawToolName: string): {
  appKey: string;
  appDisplayName: string;
  actionKey: string;
  actionDisplayName: string;
} {
  const trimmed = rawToolName.trim();
  const colonIdx = trimmed.lastIndexOf(":");
  const prefix = colonIdx >= 0 ? trimmed.slice(0, colonIdx).trim() : "";
  const actionPart = colonIdx >= 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed;

  let appKey = "app";
  if (prefix) {
    let cleaned = prefix.replace(/^mcp\./i, "");
    cleaned = cleaned.replace(/^app-gallery-/i, "");
    // Strip trailing UUIDs and short hex hashes (e.g. -abfd81a1-8f7b-...-183a6088)
    cleaned = cleaned.replace(/-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-[0-9a-f]{6,})?$/i, "");
    cleaned = cleaned.replace(/-[0-9a-f]{6,}$/i, "");
    cleaned = cleaned.replace(/^plugin[-_.:]/i, "");
    cleaned = cleaned.trim().toLowerCase();
    if (cleaned) {
      appKey = cleaned;
    }
  }

  const appDisplayName =
    KNOWN_APP_DISPLAY_NAMES[appKey] ??
    (appKey !== "app" ? humanizeConnectionDisplayName(appKey) : "Connected app");

  const actionKey = actionPart.replace(/[\s-]+/g, "_").toLowerCase() || "action";
  const actionDisplayName = humanizeToolActionName(actionPart);

  return {
    appKey,
    appDisplayName,
    actionKey,
    actionDisplayName,
  };
}

export function classifyToolActionRiskTier(input: {
  explicitRiskTier?: unknown;
  risk?: string | null;
  toolName?: string | null;
  actionDisplayName?: string | null;
}): ToolActionApprovalRiskTier {
  const explicit = normalizeRiskTier(input.explicitRiskTier);
  if (explicit) return explicit;

  const toolSlug = input.toolName?.trim() ?? "";
  const actionLeaf = toolSlug.includes(":") ? toolSlug.slice(toolSlug.lastIndexOf(":") + 1) : toolSlug;
  const compactLeaf = actionLeaf.replace(/[\s._-]+/g, "").toLowerCase();
  const combined = `${actionLeaf} ${input.actionDisplayName ?? ""}`.trim();

  if (DESTRUCTIVE_ACTION_RE.test(combined)) {
    return "destructive";
  }
  if (EXTERNAL_PUBLIC_ACTION_RE.test(combined)) {
    return "external_public";
  }
  if (input.risk === "destructive") {
    // Only downgrade an explicit destructive gateway risk to reversible for
    // curated, known-safe triage/status actions; never via broad verb heuristics.
    if (SAFE_REVERSIBLE_ACTION_KEYS.has(compactLeaf)) {
      return "reversible";
    }
    return "destructive";
  }
  if (SAFE_REVERSIBLE_ACTION_KEYS.has(compactLeaf) || REVERSIBLE_ACTION_RE.test(combined)) {
    return "reversible";
  }
  return "reversible";
}

export function defaultImpactSummary(
  riskTier: ToolActionApprovalRiskTier,
  actionDisplayName: string,
): string {
  switch (riskTier) {
    case "reversible":
      return `${actionDisplayName} · Reversible change`;
    case "external_public":
      return `${actionDisplayName} · Sends or publishes externally`;
    case "destructive":
      return `${actionDisplayName} · Permanent or hard-to-reverse change`;
  }
}

export function isToolGatewayApprovalPayload(
  payload?: Record<string, unknown> | null,
): boolean {
  if (!payload || typeof payload !== "object") return false;
  if (payload.source === "tool_gateway") return true;
  if (typeof payload.actionRequestId === "string" && payload.actionRequestId.trim().length > 0) {
    return true;
  }
  if (typeof payload.tool === "string" && looksLikeRawToolSlug(payload.tool)) {
    return true;
  }
  return false;
}

function parseParametersArray(raw: unknown): ToolActionApprovalParameter[] {
  if (!Array.isArray(raw)) return [];
  const result: ToolActionApprovalParameter[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const label = nonEmptyString(record.label);
    const value = nonEmptyString(record.value);
    const rawKey = nonEmptyString(record.rawKey) ?? label ?? "";
    if (!label || !value) continue;
    result.push({
      label,
      value,
      rawKey,
      ...(record.isContentBlock === true ? { isContentBlock: true } : {}),
    });
  }
  return result;
}

function parseDiffFieldsArray(raw: unknown): ToolActionApprovalDiffField[] {
  if (!Array.isArray(raw)) return [];
  const result: ToolActionApprovalDiffField[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const label = nonEmptyString(record.label);
    const rawKey = nonEmptyString(record.rawKey) ?? label ?? "";
    if (!label) continue;
    const before = typeof record.before === "string" ? record.before : null;
    const after = typeof record.after === "string" ? record.after : null;
    if (before === null && after === null) continue;
    result.push({ label, rawKey, before, after });
  }
  return result;
}

function parseContentPreview(raw: unknown): ToolActionApprovalContentPreview | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const label = nonEmptyString(record.label) ?? "Content";
  const value = nonEmptyString(record.value);
  if (!value) return null;
  return { label, value };
}

function extractToolSlugFromLegacyPayload(payload: Record<string, unknown>): string {
  const direct = nonEmptyString(payload.tool) ?? nonEmptyString(payload.toolSlug);
  if (direct) return direct;
  const title = nonEmptyString(payload.title);
  if (title) {
    const match = /Approve high-risk tool action:\s*(.+)$/i.exec(title);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return "tool_action";
}

function sanitizeLegacyText(value: string | null): string | null {
  if (!value) return null;
  if (/^Approve high-risk tool action:/i.test(value)) return null;
  if (/is classified as .+ and requires formal approval before execution\.?$/i.test(value)) {
    return null;
  }
  if (looksLikeRawToolSlug(value)) return null;
  return value;
}

export function extractToolActionApprovalMetadata(
  payload?: Record<string, unknown> | null,
): ToolActionApprovalMetadata | null {
  if (!payload || !isToolGatewayApprovalPayload(payload)) return null;

  const toolSlug = extractToolSlugFromLegacyPayload(payload);
  const parsed = parseToolSlug(toolSlug);

  const rawAppDisplayName = nonEmptyString(payload.appDisplayName);
  const appDisplayName =
    rawAppDisplayName && !looksLikeRawToolSlug(rawAppDisplayName)
      ? rawAppDisplayName
      : parsed.appDisplayName;
  const appKey = nonEmptyString(payload.appKey)?.toLowerCase() ?? parsed.appKey;

  const rawActionDisplayName = nonEmptyString(payload.actionDisplayName);
  const actionDisplayName =
    rawActionDisplayName && !looksLikeRawToolSlug(rawActionDisplayName)
      ? rawActionDisplayName
      : parsed.actionDisplayName;

  const rawRisk = nonEmptyString(payload.risk);
  const riskTier = classifyToolActionRiskTier({
    explicitRiskTier: payload.riskTier,
    risk: rawRisk,
    toolName: toolSlug,
    actionDisplayName,
  });

  const targetLabel = nonEmptyString(payload.targetLabel);
  const targetSecondary = nonEmptyString(payload.targetSecondary);
  const rawTargetUrl = nonEmptyString(payload.targetUrl);
  const targetUrl =
    rawTargetUrl && /^https?:\/\//i.test(rawTargetUrl) ? rawTargetUrl : null;

  const rationale =
    sanitizeLegacyText(nonEmptyString(payload.rationale)) ??
    sanitizeLegacyText(nonEmptyString(payload.reason)) ??
    sanitizeLegacyText(nonEmptyString(payload.summary));

  const impactSummary =
    nonEmptyString(payload.impactSummary) ?? defaultImpactSummary(riskTier, actionDisplayName);

  const previewMarkdown = nonEmptyString(payload.previewMarkdown);
  const contentPreview = parseContentPreview(payload.contentPreview);
  const parameters = parseParametersArray(payload.parameters);
  const diffFields = parseDiffFieldsArray(payload.diffFields);

  const issueId = nonEmptyString(payload.issueId);
  const issueIdentifier = nonEmptyString(payload.issueIdentifier);
  const issueTitle = nonEmptyString(payload.issueTitle);

  const explicitBatchKey = nonEmptyString(payload.batchKey);
  const batchScope = issueId ?? issueIdentifier ?? "unlinked";
  const batchKey = explicitBatchKey ?? `${batchScope}:${appKey}:${parsed.actionKey}`;

  return {
    source: "tool_gateway",
    appDisplayName,
    appKey,
    actionDisplayName,
    targetLabel,
    targetSecondary,
    targetUrl,
    riskTier,
    impactSummary,
    rationale,
    previewMarkdown,
    contentPreview,
    parameters,
    diffFields,
    batchKey,
    issueId,
    issueIdentifier,
    issueTitle,
    toolSlug,
    actionRequestId: nonEmptyString(payload.actionRequestId),
    invocationId: nonEmptyString(payload.invocationId),
    argumentsHash: nonEmptyString(payload.argumentsHash),
    argumentsSummaryJson: nonEmptyString(payload.argumentsSummaryJson),
    rawRisk,
  };
}

export function hasRichToolActionInspectorContent(meta: ToolActionApprovalMetadata): boolean {
  if (meta.contentPreview) return true;
  if (meta.diffFields.length > 0) return true;
  if (meta.parameters.some((param) => param.isContentBlock)) return true;
  if (meta.parameters.length >= 4) return true;
  return false;
}

import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import type { Db } from "@paperclipai/db";
import { agents, approvals, chatSdkState, issues } from "@paperclipai/db";
import {
  approvalReadSqlCondition,
  issueReadSqlCondition,
  type AuthorizationActor,
} from "../authorization.js";

export const LINK_PREVIEW_TTL_MS = 60 * 60 * 1000;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_REGEX = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})$/;
const STATE_KEY_PREFIX = "link-preview:";
const PUBLIC_PREVIEW_PROBE_ACTOR: AuthorizationActor = {
  type: "board",
  userId: "__paperclip_public_preview_probe__",
};

export type PhotonLinkPreviewCardRecord = {
  schema: 1;
  kind: "issue" | "approval";
  eyebrow: string;
  title: string;
  subtitle: string;
  status: string;
  destinationPath: string;
  previewExpiresAt?: string;
};

function uuidToBase64Url(uuid: string): string | null {
  if (!UUID_REGEX.test(uuid)) return null;
  return Buffer.from(uuid.replaceAll("-", ""), "hex").toString("base64url");
}

function base64UrlToUuid(encoded: string): string | null {
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length !== 16) return null;
  if (bytes.toString("base64url") !== encoded) return null;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function encodeLinkPreviewToken(endpointId: string, secret: string): string | null {
  const encodedEndpoint = uuidToBase64Url(endpointId);
  if (!encodedEndpoint || !/^[A-Za-z0-9_-]{22}$/.test(secret)) return null;
  return `${encodedEndpoint}.${secret}`;
}

export function decodeLinkPreviewToken(
  token: string,
): { endpointId: string; secret: string } | null {
  const match = TOKEN_REGEX.exec(token);
  if (!match) return null;
  const endpointId = base64UrlToUuid(match[1]!);
  if (!endpointId) return null;
  return { endpointId, secret: match[2]! };
}

function isSafeRelativeDestinationPath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//") && !value.includes("\\");
}

function normalizeOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function parseSameOriginPaperclipPreviewTarget(
  url: string,
  baseUrl: string | null | undefined,
): { kind: "issue" | "approval"; ref: string; destinationPath: string } | null {
  const baseOrigin = normalizeOrigin(baseUrl);
  if (!baseOrigin) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== baseOrigin) return null;
  if (!isSafeRelativeDestinationPath(parsed.pathname)) return null;
  const destinationPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length === 2 && segments[0]?.toLowerCase() === "issues") {
    return { kind: "issue", ref: decodeURIComponent(segments[1]!), destinationPath };
  }
  if (segments.length === 3 && segments[1]?.toLowerCase() === "issues") {
    return { kind: "issue", ref: decodeURIComponent(segments[2]!), destinationPath };
  }
  if (segments.length === 2 && segments[0]?.toLowerCase() === "approvals") {
    return { kind: "approval", ref: decodeURIComponent(segments[1]!), destinationPath };
  }
  if (segments.length === 3 && segments[1]?.toLowerCase() === "approvals") {
    return { kind: "approval", ref: decodeURIComponent(segments[2]!), destinationPath };
  }
  return null;
}

function formatStatusLabel(status: string): string {
  return status
    .trim()
    .replaceAll("_", " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function formatApprovalTitle(type: string): string {
  switch (type) {
    case "hire_agent":
      return "Agent hire approval";
    case "approve_ceo_strategy":
      return "Strategy approval";
    case "budget_override_required":
      return "Budget override approval";
    case "tool_action":
      return "Tool action approval";
    default:
      return `${formatStatusLabel(type)} approval`;
  }
}

function truncateText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

export async function mintPhotonLinkPreviewUrl(
  db: Db,
  input: {
    companyId: string;
    endpointId: string;
    assignedAgentId: string;
    baseUrl: string | null | undefined;
    url: string;
    now?: Date;
  },
): Promise<string> {
  const target = parseSameOriginPaperclipPreviewTarget(input.url, input.baseUrl);
  if (!target) return input.url;
  const origin = normalizeOrigin(input.baseUrl);
  if (!origin) return input.url;

  const sendingAgentActor: AuthorizationActor = {
    type: "agent",
    agentId: input.assignedAgentId,
    companyId: input.companyId,
  };
  const now = input.now ?? new Date();
  const previewExpiresAt = new Date(now.getTime() + LINK_PREVIEW_TTL_MS).toISOString();

  let card: PhotonLinkPreviewCardRecord | null = null;
  if (target.kind === "issue") {
    const [publicReadable, agentReadable] = await Promise.all([
      issueReadSqlCondition(db, PUBLIC_PREVIEW_PROBE_ACTOR),
      issueReadSqlCondition(db, sendingAgentActor),
    ]);
    const issueWhere = UUID_REGEX.test(target.ref)
      ? and(
          eq(issues.companyId, input.companyId),
          eq(issues.id, target.ref),
          publicReadable,
          agentReadable,
        )
      : and(
          eq(issues.companyId, input.companyId),
          eq(issues.identifier, target.ref.toUpperCase()),
          publicReadable,
          agentReadable,
        );
    const [issue] = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(issueWhere)
      .limit(1);
    if (!issue) return input.url;

    let assigneeName: string | null = null;
    if (issue.assigneeAgentId) {
      const [agent] = await db
        .select({ name: agents.name })
        .from(agents)
        .where(
          and(
            eq(agents.companyId, input.companyId),
            eq(agents.id, issue.assigneeAgentId),
          ),
        )
        .limit(1);
      assigneeName = agent?.name ?? null;
    }

    const statusLabel = formatStatusLabel(issue.status);
    card = {
      schema: 1,
      kind: "issue",
      eyebrow: issue.identifier ?? "Task",
      title: truncateText(issue.title || "Open task in Paperclip", 120),
      subtitle: assigneeName ? `Assigned to ${truncateText(assigneeName, 40)}` : "Paperclip task",
      status: statusLabel,
      destinationPath: target.destinationPath,
      previewExpiresAt,
    };
  } else if (target.kind === "approval") {
    if (!UUID_REGEX.test(target.ref)) return input.url;
    const [publicReadable, agentReadable] = await Promise.all([
      approvalReadSqlCondition(db, PUBLIC_PREVIEW_PROBE_ACTOR),
      approvalReadSqlCondition(db, sendingAgentActor),
    ]);
    const [approval] = await db
      .select({
        id: approvals.id,
        type: approvals.type,
        status: approvals.status,
        requestedByAgentId: approvals.requestedByAgentId,
      })
      .from(approvals)
      .where(
        and(
          eq(approvals.companyId, input.companyId),
          eq(approvals.id, target.ref),
          publicReadable,
          agentReadable,
        ),
      )
      .limit(1);
    if (!approval) return input.url;

    let requesterName: string | null = null;
    if (approval.requestedByAgentId) {
      const [agent] = await db
        .select({ name: agents.name })
        .from(agents)
        .where(
          and(
            eq(agents.companyId, input.companyId),
            eq(agents.id, approval.requestedByAgentId),
          ),
        )
        .limit(1);
      requesterName = agent?.name ?? null;
    }

    card = {
      schema: 1,
      kind: "approval",
      eyebrow: "Approval",
      title: truncateText(formatApprovalTitle(approval.type), 120),
      subtitle: requesterName
        ? `Requested by ${truncateText(requesterName, 40)}`
        : "Paperclip approval",
      status: formatStatusLabel(approval.status),
      destinationPath: target.destinationPath,
      previewExpiresAt,
    };
  }

  if (!card) return input.url;
  const secret = randomBytes(16).toString("base64url");
  const token = encodeLinkPreviewToken(input.endpointId, secret);
  if (!token) return input.url;

  await db.insert(chatSdkState).values({
    companyId: input.companyId,
    endpointId: input.endpointId,
    stateKey: `${STATE_KEY_PREFIX}${secret}`,
    version: 1,
    value: card,
    expiresAt: null,
  });

  return `${origin}/p/${token}`;
}

function isValidCardRecord(value: unknown): value is PhotonLinkPreviewCardRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schema === 1 &&
    (record.kind === "issue" || record.kind === "approval") &&
    typeof record.eyebrow === "string" &&
    typeof record.title === "string" &&
    typeof record.subtitle === "string" &&
    typeof record.status === "string" &&
    typeof record.destinationPath === "string" &&
    isSafeRelativeDestinationPath(record.destinationPath)
  );
}

export async function readPhotonLinkPreviewCard(
  db: Db,
  token: string,
  now = new Date(),
): Promise<{ card: PhotonLinkPreviewCardRecord; previewExpired: boolean } | null> {
  const decoded = decodeLinkPreviewToken(token);
  if (!decoded) return null;
  const [row] = await db
    .select({ value: chatSdkState.value, expiresAt: chatSdkState.expiresAt })
    .from(chatSdkState)
    .where(
      and(
        eq(chatSdkState.endpointId, decoded.endpointId),
        eq(chatSdkState.stateKey, `${STATE_KEY_PREFIX}${decoded.secret}`),
      ),
    )
    .limit(1);
  if (!row || !isValidCardRecord(row.value)) return null;
  const previewExpiryMs = row.value.previewExpiresAt
    ? Date.parse(row.value.previewExpiresAt)
    : row.expiresAt
      ? row.expiresAt.getTime()
      : Number.NaN;
  const previewExpired = !Number.isFinite(previewExpiryMs) || previewExpiryMs <= now.getTime();
  return { card: row.value, previewExpired };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function wrapTitleLines(title: string, maxCharsPerLine = 28, maxLines = 2): string[] {
  const words = title.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return ["Paperclip"];
  const lines: string[] = [];
  let current = "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
      continue;
    }
    if (lines.length + 1 >= maxLines) {
      const remaining = [current, ...words.slice(i)].filter(Boolean).join(" ");
      lines.push(truncateText(remaining, maxCharsPerLine));
      return lines;
    }
    if (current) {
      lines.push(current);
      current = word.length > maxCharsPerLine ? truncateText(word, maxCharsPerLine) : word;
    } else {
      lines.push(truncateText(word, maxCharsPerLine));
      current = "";
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

function statusDotColor(status: string): string {
  const lower = status.toLowerCase();
  if (lower.includes("done") || lower.includes("approved") || lower.includes("complete")) {
    return "#22c55e";
  }
  if (lower.includes("progress") || lower.includes("review") || lower.includes("running")) {
    return "#3b82f6";
  }
  if (lower.includes("block") || lower.includes("reject") || lower.includes("fail")) {
    return "#ef4444";
  }
  return "#eab308";
}

export function renderLinkPreviewCardSvg(card: PhotonLinkPreviewCardRecord): string {
  const titleLines = wrapTitleLines(card.title, 28, 2);
  const dotColor = statusDotColor(card.status);
  const statusText = truncateText(card.status, 24);
  const pillWidth = Math.min(340, Math.max(150, statusText.length * 14 + 74));
  const pillX = 1116 - pillWidth;

  const titleMarkup = titleLines
    .map(
      (line, index) =>
        `<text x="96" y="${308 + index * 72}" fill="#fafafa" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', 'Helvetica Neue', sans-serif" font-size="56" font-weight="600" letter-spacing="-1.2">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#18181b"/>
      <stop offset="100%" stop-color="#09090b"/>
    </linearGradient>
    <radialGradient id="glow" cx="18%" cy="18%" r="70%">
      <stop offset="0%" stop-color="#3f3f46" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#18181b" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <rect width="1200" height="630" fill="url(#glow)"/>
  <rect x="44" y="44" width="1112" height="542" rx="32" fill="none" stroke="#27272a" stroke-width="2"/>
  <g transform="translate(94, 96) scale(1.9)">
    <path d="m16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551" fill="none" stroke="#f4f4f5" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
  <text x="156" y="131" fill="#e4e4e7" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', 'Helvetica Neue', sans-serif" font-size="30" font-weight="600" letter-spacing="-0.4">Paperclip</text>
  <rect x="${pillX}" y="94" width="${pillWidth}" height="52" rx="26" fill="#27272a" stroke="#3f3f46" stroke-width="1.5"/>
  <circle cx="${pillX + 30}" cy="120" r="7" fill="${dotColor}"/>
  <text x="${pillX + 52}" y="129" fill="#f4f4f5" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'Helvetica Neue', sans-serif" font-size="24" font-weight="500">${escapeXml(statusText)}</text>
  <text x="96" y="232" fill="#a1a1aa" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'Helvetica Neue', sans-serif" font-size="28" font-weight="600" letter-spacing="0.4">${escapeXml(truncateText(card.eyebrow, 40))}</text>
  ${titleMarkup}
  <text x="96" y="524" fill="#a1a1aa" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'Helvetica Neue', sans-serif" font-size="28" font-weight="400">${escapeXml(truncateText(card.subtitle, 64))}</text>
</svg>`;
}

export async function renderLinkPreviewCardPng(
  card: PhotonLinkPreviewCardRecord,
): Promise<Buffer> {
  return await sharp(Buffer.from(renderLinkPreviewCardSvg(card))).png().toBuffer();
}

export function renderLinkPreviewHtml(
  card: PhotonLinkPreviewCardRecord,
  token: string,
  publicOrigin: string | null,
): string {
  const safeOrigin = normalizeOrigin(publicOrigin);
  const ogTitle = `${card.eyebrow} · ${card.title}`;
  const ogDescription = `${card.status} · ${card.subtitle}`;
  const imageUrl = safeOrigin ? `${safeOrigin}/p/${token}/card.png` : `/p/${token}/card.png`;
  const canonicalUrl = safeOrigin ? `${safeOrigin}/p/${token}` : null;
  const escapedDest = escapeXml(card.destinationPath);
  const jsDest = JSON.stringify(card.destinationPath).replaceAll("<", "\\u003c");

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${escapeXml(ogTitle)}</title>
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Paperclip" />
    <meta property="og:title" content="${escapeXml(ogTitle)}" />
    <meta property="og:description" content="${escapeXml(ogDescription)}" />
    <meta property="og:image" content="${escapeXml(imageUrl)}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta name="twitter:card" content="summary_large_image" />${
      canonicalUrl ? `\n    <meta property="og:url" content="${escapeXml(canonicalUrl)}" />` : ""
    }
    <script>window.location.replace(${jsDest});</script>
  </head>
  <body style="background:#18181b;color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;">
    <a href="${escapedDest}" style="color:#fafafa;font-size:16px;">Open in Paperclip</a>
  </body>
</html>`;
}

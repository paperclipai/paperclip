import type {
  MinichatContextKind,
  MinichatContextParam,
  MinichatPageContextPayload,
} from "@paperclipai/shared";

export type {
  MinichatContextKind,
  MinichatContextParam,
  MinichatPageContextPayload,
};

/**
 * Page-level context passed to `<MinichatTrigger />` or `openMinichat(...)`.
 * Extends the wire payload with UI-only default agent selection hints.
 */
export interface MinichatPageContext extends MinichatPageContextPayload {
  /** Optional agent ID that makes the most sense as the default for this page. */
  defaultAgentId?: string;
  /** Short hint shown next to the default agent in the picker (e.g. "This agent", "Routine owner"). */
  defaultAgentReason?: string;
}

export interface MinichatMessage {
  id: string;
  sessionStart?: boolean;
  author: "user" | "agent";
  agentId?: string;
  body: string;
  timestamp: string;
  /** Present when the user sent this message with page context attached. */
  pageContext?: MinichatPageContextPayload | null;
  /** Optional compact status line on an agent reply (e.g. "Updated 1 record · 2 tools"). */
  workSummary?: string;
  /** Optimistic send state. */
  optimistic?: boolean;
  /** True when sending failed; allows one-click retry without losing text. */
  failed?: boolean;
  /** Original snapshot preserved for idempotent retry when a send fails. */
  retryPayload?: {
    body: string;
    clientRequestId: string;
    pageContext: MinichatPageContextPayload | null;
  };
}

function clampSingleLine(value: string, maxLength: number): string {
  return value.replace(/[\r\n]+/g, " ").trim().slice(0, maxLength);
}

/**
 * Strips UI-only fields and enforces the wire contract limits so callers can
 * safely pass dynamic page values without risking validation errors.
 */
export function toMinichatPageContextPayload(
  context: MinichatPageContext,
): MinichatPageContextPayload {
  const rawUrl = clampSingleLine(context.pageUrl, 512);
  const safeUrl = rawUrl.startsWith("/") && !rawUrl.startsWith("//") ? rawUrl : "/";
  const params = context.params
    .map((param) => ({
      label: clampSingleLine(param.label, 40),
      value: clampSingleLine(param.value, 160),
      ...(param.mono ? { mono: true } : {}),
    }))
    .filter((param) => param.label.length > 0 && param.value.length > 0)
    .slice(0, 8);
  const entityId = context.entityId ? clampSingleLine(context.entityId, 120) : undefined;
  return {
    kind: context.kind,
    kindLabel: clampSingleLine(context.kindLabel, 40) || "Page",
    entityTitle: clampSingleLine(context.entityTitle, 160) || "Current page",
    ...(entityId ? { entityId } : {}),
    pageUrl: safeUrl,
    ...(context.documentCommentId ? { documentCommentId: context.documentCommentId } : {}),
    params,
  };
}

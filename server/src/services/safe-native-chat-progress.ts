import { projectSafeChatPublicationText } from "./chat-publication-projection.js";

export const SAFE_NATIVE_CHAT_PROGRESS_EVENT_TYPES = [
  "workspace.ready",
  "research.started",
  "research.progressed",
  "research.completed",
  "tool.execution.started",
  "tool.execution.progressed",
  "tool.execution.completed",
  "item.completed",
  "delegation.started",
  "delegation.updated",
  "delegation.completed",
  "workspace.change.updated",
  "workspace.diff.recorded",
  "workspace.file.referenced",
  "artifact.generated",
] as const;

export type SafeNativeChatProgressEventType =
  (typeof SAFE_NATIVE_CHAT_PROGRESS_EVENT_TYPES)[number];

const SAFE_NATIVE_CHAT_PROGRESS_EVENT_TYPE_SET = new Set<string>(
  SAFE_NATIVE_CHAT_PROGRESS_EVENT_TYPES,
);

export function isSafeNativeChatProgressEventType(
  eventType: string,
): eventType is SafeNativeChatProgressEventType {
  return SAFE_NATIVE_CHAT_PROGRESS_EVENT_TYPE_SET.has(eventType);
}

export type SafeNativeChatProgressPhase =
  | "preparing"
  | "researching"
  | "making_progress"
  | "using_tools"
  | "reading_files"
  | "searching_codebase"
  | "editing_files"
  | "running_commands"
  | "updating_paperclip"
  | "checking_github"
  | "checking_slack"
  | "checking_linear"
  | "checking_notion"
  | "checking_email"
  | "checking_calendar"
  | "checking_google_drive"
  | "checking_jira"
  | "checking_sentry"
  | "checking_vercel"
  | "checking_stripe"
  | "checking_buffer"
  | "coordinating"
  | "working_with_files";

const SAFE_NATIVE_CHAT_PROGRESS_PHASES: Readonly<
  Record<SafeNativeChatProgressEventType, SafeNativeChatProgressPhase>
> = {
  "workspace.ready": "preparing",
  "research.started": "researching",
  "research.progressed": "researching",
  "research.completed": "researching",
  "tool.execution.started": "using_tools",
  "tool.execution.progressed": "using_tools",
  "tool.execution.completed": "using_tools",
  "item.completed": "making_progress",
  "delegation.started": "coordinating",
  "delegation.updated": "coordinating",
  "delegation.completed": "coordinating",
  "workspace.change.updated": "working_with_files",
  "workspace.diff.recorded": "working_with_files",
  "workspace.file.referenced": "working_with_files",
  "artifact.generated": "working_with_files",
};

const SAFE_TOOL_OPERATION_PHASES: Readonly<
  Record<string, SafeNativeChatProgressPhase>
> = {
  read: "reading_files",
  list: "reading_files",
  search: "searching_codebase",
  edit: "editing_files",
  execute: "running_commands",
};

const SAFE_MCP_NAMESPACE_PHASES: Readonly<
  Record<string, SafeNativeChatProgressPhase>
> = {
  paperclip: "updating_paperclip",
  github: "checking_github",
  slack: "checking_slack",
  linear: "checking_linear",
  notion: "checking_notion",
  gmail: "checking_email",
  google_mail: "checking_email",
  "google-mail": "checking_email",
  google_calendar: "checking_calendar",
  "google-calendar": "checking_calendar",
  calendar: "checking_calendar",
  google_drive: "checking_google_drive",
  "google-drive": "checking_google_drive",
  gdrive: "checking_google_drive",
  jira: "checking_jira",
  sentry: "checking_sentry",
  vercel: "checking_vercel",
  stripe: "checking_stripe",
  buffer: "checking_buffer",
};

const SAFE_NATIVE_CHAT_PROGRESS_TEXT: Readonly<
  Record<SafeNativeChatProgressPhase, (agentName: string) => string>
> = {
  preparing: (agentName) => `${agentName} is preparing…`,
  researching: (agentName) => `${agentName} is doing research…`,
  making_progress: (agentName) => `${agentName} is making progress…`,
  using_tools: (agentName) => `${agentName} is using tools…`,
  reading_files: (agentName) => `${agentName} is reading files…`,
  searching_codebase: (agentName) => `${agentName} is searching the codebase…`,
  editing_files: (agentName) => `${agentName} is editing files…`,
  running_commands: (agentName) => `${agentName} is running commands…`,
  updating_paperclip: (agentName) => `${agentName} is updating Paperclip…`,
  checking_github: (agentName) => `${agentName} is checking GitHub…`,
  checking_slack: (agentName) => `${agentName} is checking Slack…`,
  checking_linear: (agentName) => `${agentName} is checking Linear…`,
  checking_notion: (agentName) => `${agentName} is checking Notion…`,
  checking_email: (agentName) => `${agentName} is checking email…`,
  checking_calendar: (agentName) => `${agentName} is checking the calendar…`,
  checking_google_drive: (agentName) => `${agentName} is checking Google Drive…`,
  checking_jira: (agentName) => `${agentName} is checking Jira…`,
  checking_sentry: (agentName) => `${agentName} is checking Sentry…`,
  checking_vercel: (agentName) => `${agentName} is checking Vercel…`,
  checking_stripe: (agentName) => `${agentName} is checking Stripe…`,
  checking_buffer: (agentName) => `${agentName} is checking Buffer…`,
  coordinating: (agentName) => `${agentName} is coordinating work…`,
  working_with_files: (agentName) => `${agentName} is working with files…`,
};

function recordObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function unwrapPrpEventPayload(
  payload: Record<string, unknown> | null | undefined,
  expected: { eventType: string; runId?: string },
): Record<string, unknown> | null {
  const root = recordObject(payload);
  if (!root) return null;
  const prpEvent = recordObject(root.prpEvent);
  if (
    !prpEvent ||
    prpEvent.schema !== "paperclip.prp.event.v1" ||
    prpEvent.eventType !== expected.eventType ||
    (expected.runId !== undefined && prpEvent.runId !== expected.runId)
  ) {
    return null;
  }
  return recordObject(prpEvent.payload);
}

function safeToolExecutionPhase(
  eventType: string,
  payload: Record<string, unknown> | null | undefined,
  runId?: string,
): SafeNativeChatProgressPhase | null {
  const root = recordObject(payload);
  if (!root) return null;
  const unwrapped = unwrapPrpEventPayload(root, { eventType, runId });
  const candidate =
    unwrapped?.schema === "paperclip.tool.execution.v1"
      ? unwrapped
      : root.prpEvent === undefined && root.schema === "paperclip.tool.execution.v1"
        ? root
        : null;
  if (!candidate) return null;
  if (candidate.transport === "mcp" && typeof candidate.namespace === "string") {
    const normalized = candidate.namespace.trim().toLowerCase();
    if (Object.hasOwn(SAFE_MCP_NAMESPACE_PHASES, normalized)) {
      return SAFE_MCP_NAMESPACE_PHASES[normalized]!;
    }
  }
  if (typeof candidate.operation === "string" && Object.hasOwn(SAFE_TOOL_OPERATION_PHASES, candidate.operation)) {
    return SAFE_TOOL_OPERATION_PHASES[candidate.operation]!;
  }
  return null;
}

/**
 * Maps only a closed native event type (and optional closed-enum
 * `paperclip.tool.execution.v1` operation / allowlisted MCP namespace) to
 * provider-safe progress. Arbitrary tool names, arguments, paths, targets, or
 * outputs are never read or projected.
 */
export function safeNativeChatProgressForEvent(
  eventType: string,
  agentName: string,
  payload?: Record<string, unknown> | null,
  runId?: string,
): { phase: SafeNativeChatProgressPhase; text: string } | null {
  if (!isSafeNativeChatProgressEventType(eventType)) return null;
  const phase =
    (eventType.startsWith("tool.execution.")
      ? safeToolExecutionPhase(eventType, payload, runId)
      : null) ?? SAFE_NATIVE_CHAT_PROGRESS_PHASES[eventType];
  return { phase, text: SAFE_NATIVE_CHAT_PROGRESS_TEXT[phase](agentName) };
}

export function publicNativeChatProgressText(
  eventType: string,
  payload: Record<string, unknown> | null,
  runId: string,
): string | null {
  if (eventType !== "item.completed") return null;
  const item = unwrapPrpEventPayload(payload, { eventType, runId });
  if (!item || item.kind !== "agentMessage" || item.channel !== "progress" || typeof item.text !== "string" || item.text.length > 16_000) return null;
  const text = projectSafeChatPublicationText(item.text).replace(/\s+/g, " ").trim();
  if (!text || text === "Update available in Paperclip.") return null;
  const sentences = text.match(/.+?(?:[.!?](?=\s|$)|$)/g) ?? [];
  let note = "";
  for (const sentence of sentences.slice(0, 2)) {
    const next = [note, sentence.trim()].filter(Boolean).join(" ");
    if (next.length > 400) break;
    note = next;
  }
  return note || null;
}

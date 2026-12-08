import { asString, parseJson, parseObject } from "@paperclipai/adapter-utils/server-utils";
import { firstNonEmptyLine, truncateText } from "@paperclipai/adapter-utils/text-utils";

export interface CopilotToolCall {
  id: string | null;
  name: string;
  input: unknown;
}

export interface CopilotToolResult {
  toolCallId: string | null;
  success: boolean;
  content: string;
  exitCode: number | null;
}

export interface ParsedCopilotJsonl {
  sessionId: string | null;
  model: string | null;
  summary: string;
  errorMessage: string | null;
  toolCalls: CopilotToolCall[];
  toolResults: CopilotToolResult[];
}

export interface CopilotRuntimeEvent {
  eventType: string;
  message?: string;
  payload: Record<string, unknown>;
}

const MAX_TOOL_RESULT_CHARS = 2000;
const MAX_FAILURE_DETAIL_CHARS = 240;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseCopilotJsonl(stdout: string): ParsedCopilotJsonl {
  const parsed: ParsedCopilotJsonl = {
    sessionId: null,
    model: null,
    summary: "",
    errorMessage: null,
    toolCalls: [],
    toolResults: [],
  };
  let startModel: string | null = null;
  let changedModel: string | null = null;
  let messageModel: string | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const event = parseJson(line);
    if (!event) continue;
    const data = parseObject(event.data);
    switch (asString(event.type, "")) {
      case "session.start":
        parsed.sessionId ??= nonEmptyString(data.sessionId);
        startModel = nonEmptyString(data.selectedModel) ?? startModel;
        break;
      case "session.model_change":
        changedModel = nonEmptyString(data.newModel) ?? changedModel;
        break;
      case "assistant.message": {
        const content = nonEmptyString(data.content);
        if (content) parsed.summary = content;
        messageModel = nonEmptyString(data.model) ?? messageModel;
        break;
      }
      case "tool.execution_start": {
        const name = nonEmptyString(data.toolName);
        if (name) {
          parsed.toolCalls.push({ id: nonEmptyString(data.toolCallId), name, input: data.arguments ?? {} });
        }
        break;
      }
      case "tool.execution_complete": {
        const result = parseObject(data.result);
        const failure = parseObject(data.error);
        const content = nonEmptyString(result.content) ?? nonEmptyString(failure.message) ?? "";
        parsed.toolResults.push({
          toolCallId: nonEmptyString(data.toolCallId),
          success: data.success !== false,
          content: truncateText(content, MAX_TOOL_RESULT_CHARS),
          exitCode: finiteNumber(parseObject(data.shellExecution).exitCode),
        });
        break;
      }
      case "session.error":
        parsed.errorMessage = nonEmptyString(data.message) ?? parsed.errorMessage;
        break;
      case "result": {
        parsed.sessionId = nonEmptyString(event.sessionId) ?? parsed.sessionId;
        break;
      }
      default:
        break;
    }
  }

  parsed.model = messageModel ?? changedModel ?? startModel;
  return parsed;
}

export function extractCopilotRuntimeEvents(line: string): CopilotRuntimeEvent[] {
  const event = parseJson(line);
  if (!event) return [];
  const data = parseObject(event.data);
  switch (asString(event.type, "")) {
    case "assistant.message": {
      const content = nonEmptyString(data.content);
      return content ? [{ eventType: "assistant", message: content, payload: { content } }] : [];
    }
    case "tool.execution_start": {
      const toolName = nonEmptyString(data.toolName);
      return toolName ? [{ eventType: "tool_call", payload: { toolName } }] : [];
    }
    default:
      return [];
  }
}

function diagnosticText(stdout: string, stderr: string): string {
  const lines = [...stderr.split(/\r?\n/)];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const event = parseJson(line);
    if (!event) {
      lines.push(line);
    } else if (event.type === "session.error") {
      lines.push(asString(parseObject(event.data).message, ""));
    }
  }
  return lines.map((line) => line.trim()).filter(Boolean).join("\n");
}

const COPILOT_AUTH_REQUIRED_RE =
  /(?:no\s+authentication\s+(?:information|token|credentials?)|not\s+(?:logged|signed)\s+in|not\s+authenticated|(?:log\s?in|authentication)\s+(?:is\s+)?required|authentication\s+failed|\bcopilot\s+login\b|\bgh\s+auth\s+login\b|\/login\b|bad\s+credentials|\b401\b|unauthori[sz]ed)/i;

const COPILOT_SESSION_UNRECOVERABLE_RE =
  /no\s+session,?\s+task,?\s+or\s+name\s+matched|unknown\s+session|session\b.*\bnot\s+found|(?:could\s+not|cannot|failed\s+to)\s+(?:find|resume)\s+session|invalid\s+session/i;

const COPILOT_TRANSIENT_NETWORK_RE =
  /ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch\s+failed|socket\s+hang\s+up|network\s+(?:error|is\s+unreachable)|getaddrinfo/i;

const COPILOT_MODEL_NOT_FOUND_RE =
  /model\s+"?[^"\s]+"?\s+is\s+not\s+(?:available|supported)|model\s+not\s+(?:found|available|supported)|(?:unknown|invalid)\s+model/i;

export function detectCopilotAuthRequired(input: { stdout: string; stderr: string }): { requiresAuth: boolean } {
  return { requiresAuth: COPILOT_AUTH_REQUIRED_RE.test(diagnosticText(input.stdout, input.stderr)) };
}

export function isCopilotSessionUnrecoverableError(stdout: string, stderr: string): boolean {
  return COPILOT_SESSION_UNRECOVERABLE_RE.test(diagnosticText(stdout, stderr));
}

export function isCopilotTransientNetworkError(stdout: string, stderr: string): boolean {
  return COPILOT_TRANSIENT_NETWORK_RE.test(diagnosticText(stdout, stderr));
}

export function isCopilotModelNotFoundError(stdout: string, stderr: string): boolean {
  return COPILOT_MODEL_NOT_FOUND_RE.test(diagnosticText(stdout, stderr));
}

export function describeCopilotFailure(input: { errorMessage?: string | null; stderr?: string }): string | null {
  const detail = (input.errorMessage ?? "").trim() || firstNonEmptyLine(input.stderr ?? "");
  if (!detail) return null;
  return `Copilot run failed: ${truncateText(detail.replace(/\s+/g, " "), MAX_FAILURE_DETAIL_CHARS)}`;
}

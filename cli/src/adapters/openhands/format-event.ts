import pc from "picocolors";

const EVENT_PREFIX = "[openhands:event] ";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function printOpenHandsEvent(raw: string, debug: boolean): void {
  const line = raw.trim();
  if (!line) return;
  if (!line.startsWith(EVENT_PREFIX)) {
    console.log(line);
    return;
  }
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(line.slice(EVENT_PREFIX.length)) as Record<string, unknown>;
  } catch {
    console.log(line);
    return;
  }
  switch (event.kind) {
    case "PaperclipInit":
      console.log(pc.blue(`OpenHands conversation ${text(event.conversationId)}${event.model ? ` (${text(event.model)})` : ""}`));
      break;
    case "PaperclipResult": {
      const cost = typeof event.costUsd === "number" ? event.costUsd.toFixed(4) : "0.0000";
      const summary = `result: ${text(event.status)} (input ${String(event.inputTokens ?? 0)}, cached ${String(event.cachedTokens ?? 0)}, output ${String(event.outputTokens ?? 0)}, USD ${cost})`;
      console.log((event.status === "finished" ? pc.blue : pc.red)(summary));
      break;
    }
    case "MessageEvent":
      console.log((event.source === "agent" ? pc.green : pc.gray)(`${event.source === "agent" ? "assistant" : "user"}: ${text(event.text)}`));
      break;
    case "ActionEvent": {
      const thinking = text(event.reasoning) || text(event.thought);
      if (thinking) console.log(pc.gray(`thinking: ${thinking}`));
      console.log(pc.yellow(`tool_call: ${text(event.toolName) || "action"}`));
      if (debug && event.action) console.log(pc.gray(JSON.stringify(event.action, null, 2)));
      break;
    }
    case "ObservationEvent":
    case "AgentErrorEvent":
    case "UserRejectObservation":
      console.log((event.isError === true || event.kind !== "ObservationEvent" ? pc.red : pc.cyan)(text(event.text) || "tool result"));
      break;
    case "ConversationErrorEvent":
      console.error(pc.red(text(event.detail) || text(event.text) || "OpenHands error"));
      break;
    default:
      console.log(pc.blue(`OpenHands event: ${text(event.kind)}`));
  }
}

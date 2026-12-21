import pc from "picocolors";
import { parseOpenHandsStdoutLine } from "../ui/parse-stdout.js";

export function printOpenHandsEvent(raw: string, debug: boolean): void {
  const entries = parseOpenHandsStdoutLine(raw, new Date().toISOString());
  for (const entry of entries) {
    switch (entry.kind) {
      case "assistant":
        console.log(pc.green(`assistant: ${entry.text}`));
        break;
      case "thinking":
        console.log(pc.gray(`thinking: ${entry.text}`));
        break;
      case "user":
        console.log(pc.gray(`user: ${entry.text}`));
        break;
      case "tool_call":
        console.log(pc.yellow(`tool_call: ${entry.name}`));
        if (debug) console.log(pc.gray(JSON.stringify(entry.input, null, 2)));
        break;
      case "tool_result":
        console.log((entry.isError ? pc.red : pc.cyan)(entry.content || "tool result"));
        break;
      case "result": {
        const cost = entry.costUsd.toFixed(4);
        const line = `result: ${entry.subtype} (input ${entry.inputTokens}, cached ${entry.cachedTokens}, output ${entry.outputTokens}, USD ${cost})`;
        console.log((entry.isError ? pc.red : pc.blue)(line));
        break;
      }
      case "init":
        console.log(pc.blue(`OpenHands conversation ${entry.sessionId}${entry.model ? ` (${entry.model})` : ""}`));
        break;
      case "stderr":
        console.error(pc.red(entry.text));
        break;
      case "system":
        console.log(pc.blue(entry.text));
        break;
      default:
        console.log("text" in entry ? entry.text : JSON.stringify(entry));
    }
  }
}

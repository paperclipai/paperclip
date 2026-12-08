import pc from "picocolors";
import { parseCopilotStdoutLine } from "../ui/parse-stdout.js";

function stringifyInput(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

export function printCopilotStreamEvent(raw: string, debug: boolean): void {
  const line = raw.trim();
  if (!line) return;

  const entries = parseCopilotStdoutLine(line, new Date().toISOString());
  if (entries.length === 0 && debug) console.log(pc.gray(line));

  for (const entry of entries) {
    switch (entry.kind) {
      case "init":
        console.log(pc.blue(`Copilot session: ${entry.sessionId} (model: ${entry.model})`));
        break;
      case "assistant":
        console.log(pc.green(`assistant: ${entry.text}`));
        break;
      case "thinking":
        console.log(pc.gray(`thinking: ${entry.text}`));
        break;
      case "tool_call":
        console.log(pc.yellow(`tool_call: ${entry.name}`));
        console.log(pc.gray(stringifyInput(entry.input)));
        break;
      case "tool_result":
        console.log((entry.isError ? pc.red : pc.cyan)("tool_result"));
        if (entry.content) console.log(pc.gray(entry.content));
        break;
      case "system":
        console.log(pc.blue(entry.text));
        break;
      case "stderr":
        console.log(pc.red(`error: ${entry.text}`));
        break;
      default:
        console.log("text" in entry ? entry.text : line);
    }
  }
}

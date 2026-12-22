import pc from "picocolors";
import { createVibeStreamParser } from "../server/parse.js";

let parser: ReturnType<typeof createVibeStreamParser> | null = null;

export function printVibeStreamEvent(raw: string, debug: boolean): void {
  const line = raw.trim();
  if (!line) return;
  if (!parser) parser = createVibeStreamParser();
  const entries = parser.parseLine(line);
  if (entries.length === 0) {
    if (debug) console.log(pc.gray(line));
    return;
  }
  for (const entry of entries) {
    if (entry.kind === "assistant") {
      console.log(pc.green(entry.text));
    } else if (entry.kind === "tool") {
      console.log(pc.yellow(entry.text));
    } else if (entry.kind === "raw") {
      console.log(debug ? pc.gray(entry.text) : entry.text);
    } else {
      console.log(pc.blue(entry.text));
    }
  }
}

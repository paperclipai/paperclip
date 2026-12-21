import type { TranscriptEntry } from "@paperclipai/adapter-utils";
import { createVibeStreamParser, type VibeStreamEntry } from "../server/parse.js";

function toTranscriptEntries(entries: VibeStreamEntry[], ts: string): TranscriptEntry[] {
  return entries.map((entry): TranscriptEntry => {
    if (entry.kind === "assistant") {
      return { kind: "assistant", ts, text: entry.text };
    }
    if (entry.kind === "tool") {
      return {
        kind: "tool_result",
        ts,
        toolUseId: "",
        toolName: entry.toolName,
        content: entry.text,
        isError: entry.isError === true,
      };
    }
    if (entry.kind === "raw") {
      return { kind: "stdout", ts, text: entry.text };
    }
    return { kind: "system", ts, text: entry.text };
  });
}

let fallbackParser: ReturnType<typeof createVibeStreamParser> | null = null;

export function parseVibeStdoutLine(line: string, ts: string): TranscriptEntry[] {
  if (line.trim().length === 0) return [];
  if (!fallbackParser) fallbackParser = createVibeStreamParser();
  return toTranscriptEntries(fallbackParser.parseLine(line), ts);
}

export function createVibeStdoutParser() {
  let parser = createVibeStreamParser();
  return {
    parseLine: (line: string, ts: string): TranscriptEntry[] => {
      if (line.trim().length === 0) return [];
      return toTranscriptEntries(parser.parseLine(line), ts);
    },
    reset: () => {
      parser = createVibeStreamParser();
    },
  };
}

export function resetVibeParserState(): void {
  fallbackParser = null;
}

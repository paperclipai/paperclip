import pc from "picocolors";

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  const record = asRecord(content);
  return record ? asString(record.text, "") : "";
}

/** Pretty-print one AtomCode `--output-format jsonl` line for `--watch`. */
export function printAtomCodeStreamEvent(raw: string, _debug: boolean): void {
  const line = raw.trim();
  if (!line) return;

  const parsed = asRecord(safeJsonParse(line));
  if (!parsed) {
    console.log(line);
    return;
  }

  switch (asString(parsed.type)) {
    case "run.started": {
      const model = asString(parsed.model, "unknown model");
      const provider = asString(parsed.provider, "unknown provider");
      console.log(pc.blue(`AtomCode started (${provider} / ${model})`));
      return;
    }
    case "reasoning.delta": {
      const text = asString(parsed.text);
      if (text) process.stdout.write(pc.gray(text));
      return;
    }
    case "message.delta": {
      const text = asString(parsed.text);
      if (text) process.stdout.write(pc.green(text));
      return;
    }
    case "tool.started": {
      console.log(pc.yellow(`tool_start: ${asString(parsed.name, "tool")}`));
      const args = parsed.arguments;
      if (args !== undefined) {
        try {
          console.log(pc.gray(JSON.stringify(args, null, 2)));
        } catch {
          console.log(pc.gray(String(args)));
        }
      }
      return;
    }
    case "tool.completed": {
      const output = textOf(parsed.content);
      if (output) console.log((parsed.is_error === true ? pc.red : pc.gray)(output));
      return;
    }
    case "turn.completed": {
      const failed = typeof parsed.exit_code === "number" && parsed.exit_code !== 0;
      const tokens = typeof parsed.total_tokens === "number" ? parsed.total_tokens : 0;
      const summary = `turn completed (${tokens} tokens)`;
      console.log(failed ? pc.red(summary) : pc.blue(summary));
      return;
    }
    // `usage` duplicates `turn.completed`'s totals; printing it twice is noise.
    case "usage":
      return;
    default:
      return;
  }
}

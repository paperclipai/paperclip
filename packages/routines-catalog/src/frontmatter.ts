export interface MarkdownDoc {
  frontmatter: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

export function asStringArray(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;

  const out: string[] = [];
  for (const item of value) {
    const text = asString(item);
    if (!text) return null;
    out.push(text);
  }
  return out;
}

export function parseFrontmatterMarkdown(raw: string): MarkdownDoc {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: {}, body: normalized.trim(), hasFrontmatter: false };
  }

  const closing = normalized.indexOf("\n---\n", 4);
  const closingAtEnd = closing < 0 && normalized.endsWith("\n---") ? normalized.length - 4 : -1;
  const endIdx = closing >= 0 ? closing : closingAtEnd;
  if (endIdx < 0) {
    return { frontmatter: {}, body: normalized.trim(), hasFrontmatter: false };
  }

  const frontmatterRaw = normalized.slice(4, endIdx).trim();
  const body = closing >= 0 ? normalized.slice(closing + 5).trim() : "";
  return {
    frontmatter: parseYamlFrontmatter(frontmatterRaw),
    body,
    hasFrontmatter: true,
  };
}

interface YamlLine {
  indent: number;
  content: string;
}

const YAML_BLOCK_SCALAR_RE = /^[|>][+-]?\d*$/;

function parseYamlFrontmatter(raw: string): Record<string, unknown> {
  const prepared = prepareYamlLines(raw);
  if (prepared.length === 0) return {};
  const parsed = parseYamlBlock(prepared, 0, prepared[0]!.indent);
  if (parsed.nextIndex < prepared.length) {
    const leftover = prepared[parsed.nextIndex]!;
    throw new Error(`Unsupported or unexpected YAML frontmatter line: "${leftover.content}"`);
  }
  return isPlainRecord(parsed.value) ? parsed.value : {};
}

function prepareYamlLines(raw: string): YamlLine[] {
  return raw
    .split("\n")
    .map((line) => ({
      indent: line.match(/^ */)?.[0].length ?? 0,
      content: line.trim(),
    }))
    .filter((line) => line.content.length > 0 && !line.content.startsWith("#"));
}

function splitKeyValue(content: string): { key: string; remainder: string } | null {
  const match = content.match(/^([A-Za-z0-9_.-]+)\s*:(?:\s+(.*))?$/);
  if (!match) return null;
  return {
    key: match[1]!,
    remainder: (match[2] ?? "").trim(),
  };
}

function isSequenceItem(content: string): boolean {
  return content === "-" || content.startsWith("- ");
}

function parseYamlBlock(
  lines: YamlLine[],
  startIndex: number,
  indentLevel: number,
): { value: unknown; nextIndex: number } {
  let index = startIndex;
  if (index >= lines.length || lines[index]!.indent < indentLevel) {
    return { value: {}, nextIndex: index };
  }

  const actualIndent = lines[index]!.indent;
  if (isSequenceItem(lines[index]!.content)) {
    const values: unknown[] = [];
    while (index < lines.length) {
      const line = lines[index]!;
      if (line.indent < actualIndent) break;
      if (line.indent !== actualIndent || !isSequenceItem(line.content)) break;

      const remainder = line.content === "-" ? "" : line.content.slice(2).trim();
      index += 1;

      if (!remainder) {
        if (index < lines.length && lines[index]!.indent > actualIndent) {
          const nested = parseYamlBlock(lines, index, lines[index]!.indent);
          values.push(nested.value);
          index = nested.nextIndex;
        } else {
          values.push(null);
        }
        continue;
      }

      // Inline map entry starting on the sequence dash line, e.g.:
      //   - key: github_author
      //     label: GitHub username
      const inlineKv = splitKeyValue(remainder);
      if (inlineKv) {
        const entryRecord: Record<string, unknown> = {};
        const itemContentIndent = actualIndent + 2;
        if (!inlineKv.remainder) {
          if (index < lines.length && lines[index]!.indent > itemContentIndent) {
            const nested = parseYamlBlock(lines, index, lines[index]!.indent);
            entryRecord[inlineKv.key] = nested.value;
            index = nested.nextIndex;
          } else {
            entryRecord[inlineKv.key] = {};
          }
        } else {
          entryRecord[inlineKv.key] = parseYamlScalar(inlineKv.remainder);
        }

        if (index < lines.length && lines[index]!.indent > actualIndent) {
          const continuation = parseYamlMap(lines, index, lines[index]!.indent);
          Object.assign(entryRecord, continuation.value);
          index = continuation.nextIndex;
        }
        values.push(entryRecord);
        continue;
      }

      values.push(parseYamlScalar(remainder));
    }
    return { value: values, nextIndex: index };
  }

  return parseYamlMap(lines, index, actualIndent);
}

function parseYamlMap(
  lines: YamlLine[],
  startIndex: number,
  indentLevel: number,
): { value: Record<string, unknown>; nextIndex: number } {
  let index = startIndex;
  const record: Record<string, unknown> = {};

  while (index < lines.length) {
    const line = lines[index]!;
    if (line.indent < indentLevel) break;
    if (line.indent !== indentLevel || isSequenceItem(line.content)) break;

    const kv = splitKeyValue(line.content);
    if (!kv) {
      throw new Error(`Unsupported YAML frontmatter line: "${line.content}"`);
    }

    index += 1;
    if (!kv.remainder) {
      if (index < lines.length && lines[index]!.indent > indentLevel) {
        const nested = parseYamlBlock(lines, index, lines[index]!.indent);
        record[kv.key] = nested.value;
        index = nested.nextIndex;
      } else {
        record[kv.key] = null;
      }
      continue;
    }

    if (YAML_BLOCK_SCALAR_RE.test(kv.remainder)) {
      throw new Error(`YAML block scalar syntax ("${kv.remainder}") is not supported for key "${kv.key}". Use a single-line or quoted scalar instead.`);
    }

    record[kv.key] = parseYamlScalar(kv.remainder);
    if (index < lines.length && lines[index]!.indent > indentLevel) {
      throw new Error(`Unexpected indented YAML content after scalar key "${kv.key}": "${lines[index]!.content}"`);
    }
  }

  return { value: record, nextIndex: index };
}

function parseInlineArray(rawValue: string): unknown[] {
  const inner = rawValue.slice(1, -1).trim();
  if (!inner) return [];

  const items: unknown[] = [];
  let current = "";
  let quote: "\"" | "'" | null = null;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === "\"" && i + 1 < inner.length) {
        i += 1;
        current += inner[i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === "\"" || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === ",") {
      items.push(parseYamlScalar(current));
      current = "";
      continue;
    }

    current += ch;
  }

  if (current.trim().length > 0) {
    items.push(parseYamlScalar(current));
  }

  return items;
}

function parseYamlScalar(rawValue: string): unknown {
  const trimmed = rawValue.trim();
  if (trimmed === "") return "";
  if (trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "[]") return [];
  if (trimmed === "{}") return {};
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);

  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return parseInlineArray(trimmed);
    }
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }

  return trimmed;
}

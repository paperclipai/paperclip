/**
 * Notes left on a file in the Files viewer.
 *
 * Files have no comment store of their own, so a note is posted as a comment on the task the file was sent in,
 * with its anchor written out in plain words. People reading the task see a normal comment; the viewer reads the
 * same comments back and puts each note next to the spot it points at.
 */

export type FileNoteAnchor =
  | { kind: "text"; quote: string }
  | { kind: "cell"; row: number; column: string; value: string }
  | { kind: "pin"; number: number; x: number; y: number };

export type FileNote = {
  id: string;
  anchor: FileNoteAnchor | null;
  body: string;
  createdAt: string | Date | null;
  authorUserId: string | null;
  authorAgentId: string | null;
};

type CommentLike = {
  id: string;
  body: string;
  createdAt?: string | Date | null;
  authorUserId?: string | null;
  authorAgentId?: string | null;
};

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function fileLabel(fileName: string): string {
  return oneLine(fileName).replace(/`/g, "'");
}

/** The comment body for a note. Plain markdown, readable on the task without the viewer. */
export function formatFileNote(fileName: string, anchor: FileNoteAnchor | null, body: string): string {
  const name = "`" + fileLabel(fileName) + "`";
  const text = body.trim();
  if (!anchor) return `Note on ${name}:\n\n${text}`;
  if (anchor.kind === "text") return `Note on ${name}:\n\n> ${oneLine(anchor.quote)}\n\n${text}`;
  if (anchor.kind === "cell") {
    return `Note on ${name}, row ${anchor.row} · ${oneLine(anchor.column)}:\n\n> ${oneLine(anchor.value) || "(empty)"}\n\n${text}`;
  }
  return `Note on ${name}, pin ${anchor.number} at ${Math.round(anchor.x * 10) / 10}% ${Math.round(anchor.y)}px:\n\n${text}`;
}

const NOTE_PATTERN =
  /^Note on `([^`\n]+)`(?:, (?:row (\d+) · ([^\n:]+)|pin (\d+) at (\d+(?:\.\d+)?)% (\d+)px))?:\n\n(?:> ([^\n]*)(?:\n\n|$))?([\s\S]*)$/;

/** Reads a comment back as a note on this file, or null when it is any other comment. */
export function parseFileNote(fileName: string, comment: CommentLike): FileNote | null {
  const match = NOTE_PATTERN.exec(comment.body.trim());
  if (!match || match[1] !== fileLabel(fileName)) return null;
  const [, , row, column, pin, x, y, quote, rest] = match;
  let anchor: FileNoteAnchor | null = null;
  if (row && column) {
    anchor = { kind: "cell", row: Number(row), column: column.trim(), value: quote === "(empty)" ? "" : quote ?? "" };
  } else if (pin && x && y) {
    anchor = { kind: "pin", number: Number(pin), x: Number(x), y: Number(y) };
  } else if (quote) {
    anchor = { kind: "text", quote };
  }
  return {
    id: comment.id,
    anchor,
    body: (rest ?? "").trim(),
    createdAt: comment.createdAt ?? null,
    authorUserId: comment.authorUserId ?? null,
    authorAgentId: comment.authorAgentId ?? null,
  };
}

/** Notes on this file among a task's comments, oldest first. */
export function fileNotesFromComments(fileName: string, comments: readonly CommentLike[]): FileNote[] {
  const notes = comments
    .map((comment) => parseFileNote(fileName, comment))
    .filter((note): note is FileNote => note !== null);
  return notes.sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
}

export function fileNoteAnchorLabel(anchor: FileNoteAnchor): string {
  if (anchor.kind === "text") return `“${anchor.quote}”`;
  if (anchor.kind === "cell") return `Row ${anchor.row} · ${anchor.column}${anchor.value ? `: ${anchor.value}` : ""}`;
  return `Pin ${anchor.number}`;
}

/** Splits CSV text into rows. Handles quoted fields; good enough for previews, not a full parser. */
export function parseCsv(text: string, limit = 500): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length >= limit) return rows;
    } else {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export type FilePreviewKind = "document" | "markdown" | "csv" | "text" | "image" | "video" | "pdf" | "html" | "none";

/** How the viewer shows a file, from what the artifacts list says about it. */
export function filePreviewKind(file: { source: string; mediaKind: string; contentType: string | null; title: string; contentPath: string | null }): FilePreviewKind {
  if (file.source === "document") return "document";
  const type = (file.contentType ?? "").toLowerCase();
  const name = file.title.toLowerCase();
  if (!file.contentPath) return "none";
  if (file.mediaKind === "image" || type.startsWith("image/")) return "image";
  if (file.mediaKind === "video" || type.startsWith("video/")) return "video";
  if (type === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (type === "text/html" || name.endsWith(".html") || name.endsWith(".htm")) return "html";
  if (type === "text/csv" || name.endsWith(".csv")) return "csv";
  if (type === "text/markdown" || name.endsWith(".md") || name.endsWith(".markdown")) return "markdown";
  if (file.mediaKind === "text" || type.startsWith("text/") || type === "application/json") return "text";
  return "none";
}

/** The document key in a document artifact's link (`…#document-<key>`). */
export function documentKeyFromHref(href: string): string | null {
  const match = /#document-([^#&?]+)$/.exec(href);
  const raw = match?.[1];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

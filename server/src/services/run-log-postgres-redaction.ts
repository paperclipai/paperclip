/** Historical PostgreSQL URL masking for byte range log readers. */
export const POSTGRES_URI_READ_CONTEXT_BYTES = 256 * 1024;
const POSTGRES_URI_SCHEME_RE = /postgres(?:ql)?:\/\//gi;
const POSTGRES_URI_MAX_SCHEMES_PER_READ = 1_024;
const POSTGRES_URI_MAX_SCAN_CHARS_PER_READ = 2 * 1024 * 1024;
const POSTGRES_URI_AUTHORITY_END_RE = /[@ \t\n\r\f\v"\x60<>\\/?#]/;
const POSTGRES_URI_URL_END_RE = /[ \t\n\r\f\v"\x60<>\\]/;
const RUN_LOG_TRUNCATION_MARKER_RE = /\n\[paperclip truncated run log chunk: omitted \d+ chars\]\n/y;
// Historical log bytes are scanned as Latin-1 to preserve byte offsets. A
// UTF-8 continuation byte can look like Unicode whitespace after that decode.
const BYTE_STREAM_WHITESPACE_RE = /[ \t\n\r\f\v]/;

type MappedChunk = { text: string; starts: number[]; ends: number[] };

function runLogTruncationMarkerLength(text: string, index: number): number {
  RUN_LOG_TRUNCATION_MARKER_RE.lastIndex = index;
  return RUN_LOG_TRUNCATION_MARKER_RE.exec(text)?.[0].length ?? 0;
}

function mappedRunLogChunk(line: string, lineStart: number): MappedChunk | null {
  const field = /"chunk"\s*:\s*"/.exec(line);
  if (!field) return null;
  const starts: number[] = [];
  const ends: number[] = [];
  let text = "";
  let index = field.index + field[0].length;
  while (index < line.length && line[index] !== '"') {
    const start = index;
    let decoded: string;
    if (line[index] === "\\") {
      index += line[index + 1] === "u" ? 6 : 2;
      if (index > line.length) return null;
      decoded = JSON.parse(`"${line.slice(start, index)}"`) as string;
    } else {
      decoded = line[index]!;
      index += 1;
    }
    text += decoded;
    for (let character = 0; character < decoded.length; character += 1) {
      starts.push(lineStart + start);
      ends.push(lineStart + index);
    }
  }
  return index < line.length ? { text, starts, ends } : null;
}

/** Mask only chunk bytes, preserving NDJSON framing and original API offsets. */
function maskPostgresCredentialsInRange(
  bytes: Buffer,
  pageStart: number,
  pageEnd: number,
  sourceOffset: number,
  rightTruncated: boolean,
) {
  const source = bytes.toString("latin1");
  const streams = new Map<string, MappedChunk>();
  const maskUnclassifiedLine = (start: number, end: number) => {
    const maskStart = Math.max(pageStart, start);
    const maskEnd = Math.min(pageEnd, end);
    if (maskStart < maskEnd) bytes.fill(0x2a, maskStart, maskEnd);
  };
  for (let lineStart = 0; lineStart < source.length;) {
    const newline = source.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? source.length : newline;
    const line = source.slice(lineStart, lineEnd);
    if (line.length) {
      try {
        const record = JSON.parse(line) as { stream?: unknown; chunk?: unknown };
        const streamName = record.stream;
        const chunk = record.chunk;
        if (typeof streamName !== "string" || typeof chunk !== "string") {
          maskUnclassifiedLine(lineStart, lineEnd);
        } else {
          const mapped = mappedRunLogChunk(line, lineStart);
          if (!mapped || mapped.text !== chunk) {
            maskUnclassifiedLine(lineStart, lineEnd);
          } else {
            const stream = streams.get(streamName) ?? { text: "", starts: [], ends: [] };
            stream.text += mapped.text;
            for (let index = 0; index < mapped.starts.length; index += 1) {
              stream.starts.push(mapped.starts[index]!);
              stream.ends.push(mapped.ends[index]!);
            }
            streams.set(streamName, stream);
          }
        }
      } catch {
        // A bounded range can start or end inside a historical oversized
        // record. Its chunk may contain escaped bytes or a URL completed in
        // another record, so no substring of the partial line is provably safe.
        maskUnclassifiedLine(lineStart, lineEnd);
      }
    }
    if (newline < 0) break;
    lineStart = newline + 1;
  }

  let remainingSchemes = POSTGRES_URI_MAX_SCHEMES_PER_READ;
  let remainingScanChars = POSTGRES_URI_MAX_SCAN_CHARS_PER_READ;
  for (const stream of streams.values()) {
    // Mapped character spans can cross NDJSON records, but never their JSON
    // framing. Coalesce adjacent raw bytes before filling them.
    const applyMask = (deltas?: Int32Array) => {
      let depth = 0;
      let spanStart = -1;
      let spanEnd = -1;
      for (let index = 0; index < stream.text.length; index += 1) {
        depth += deltas?.[index] ?? 0;
        if (!deltas || depth > 0) {
          const start = stream.starts[index]!;
          const end = stream.ends[index]!;
          if (spanStart >= 0 && start > spanEnd) {
            bytes.fill(0x2a, spanStart, spanEnd);
            spanStart = -1;
          }
          if (spanStart < 0) spanStart = start;
          spanEnd = Math.max(spanEnd, end);
        } else if (spanStart >= 0) {
          bytes.fill(0x2a, spanStart, spanEnd);
          spanStart = -1;
          spanEnd = -1;
        }
      }
      if (spanStart >= 0) bytes.fill(0x2a, spanStart, spanEnd);
    };

    // Ordinary HTTP reads contain at most 1 MiB of page and 512 KiB of
    // context. Oversized direct reads and scheme floods conceal chunk text
    // without touching record framing or byte offsets.
    if (stream.text.length > remainingScanChars || remainingSchemes === 0) {
      applyMask();
      remainingScanChars = 0;
      remainingSchemes = 0;
      continue;
    }
    remainingScanChars -= stream.text.length;
    const deltas = new Int32Array(stream.text.length + 1);
    const maskCharacters = (start: number, end: number) => {
      if (start >= end) return;
      deltas[start]! += 1;
      deltas[end]! -= 1;
    };

    // If the bounded lookbehind began inside a prior chunk, its URL scheme
    // may be outside this read. The token might be userinfo or a query value,
    // so hide it through the next whitespace rather than stopping at @.
    if (sourceOffset > 0) {
      const firstScheme = stream.text.search(POSTGRES_URI_SCHEME_RE);
      const firstBoundary = stream.text.search(BYTE_STREAM_WHITESPACE_RE);
      const end = Math.min(
        firstScheme < 0 ? stream.text.length : firstScheme,
        firstBoundary < 0 ? stream.text.length : firstBoundary,
      );
      maskCharacters(0, end);
    }

    POSTGRES_URI_SCHEME_RE.lastIndex = 0;
    let urlEnd = 0;
    let nextQuery = stream.text.indexOf("?");
    let markerAtUrlEnd = -1;
    let markerTailStart = -1;
    let markerTailEnd = -1;
    let overSchemeLimit = false;
    for (const match of stream.text.matchAll(POSTGRES_URI_SCHEME_RE)) {
      if (remainingSchemes === 0) {
        overSchemeLimit = true;
        break;
      }
      remainingSchemes -= 1;
      const userinfoStart = match.index + match[0].length;
      let end = userinfoStart;
      while (end < stream.text.length && !POSTGRES_URI_AUTHORITY_END_RE.test(stream.text[end]!)) end += 1;
      // Older writers truncated a chunk after redaction, leaving a partial
      // authority before this marker even when the following tail has no @.
      const cutByMarker = runLogTruncationMarkerLength(stream.text, end) > 0;
      if (stream.text[end] === "@" || cutByMarker || (end === stream.text.length &&
        (rightTruncated || stream.text.slice(userinfoStart, end).includes(":")))) {
        maskCharacters(userinfoStart, end);
      }

      // Both cursors move forward only. Dense, unspaced URL tokens therefore
      // cannot repeatedly scan the remaining log context.
      if (urlEnd < userinfoStart) urlEnd = userinfoStart;
      while (urlEnd < stream.text.length && !POSTGRES_URI_URL_END_RE.test(stream.text[urlEnd]!)) urlEnd += 1;
      while (nextQuery >= 0 && nextQuery < userinfoStart) {
        nextQuery = stream.text.indexOf("?", nextQuery + 1);
      }
      if (nextQuery >= 0 && nextQuery < urlEnd) maskCharacters(nextQuery + 1, urlEnd);

      // A historical compacted chunk can resume inside userinfo or a query
      // value after this marker. Cache the tail while matches share a token.
      if (markerAtUrlEnd !== urlEnd) {
        markerAtUrlEnd = urlEnd;
        const markerLength = runLogTruncationMarkerLength(stream.text, urlEnd);
        markerTailStart = markerLength ? urlEnd + markerLength : -1;
        markerTailEnd = markerTailStart;
        if (markerTailStart >= 0) {
          while (markerTailEnd < stream.text.length &&
            !BYTE_STREAM_WHITESPACE_RE.test(stream.text[markerTailEnd]!)) markerTailEnd += 1;
        }
      }
      if (markerTailStart >= 0) maskCharacters(markerTailStart, markerTailEnd);
    }
    if (overSchemeLimit) {
      remainingSchemes = 0;
      applyMask();
    } else {
      applyMask(deltas);
    }
  }
}

export async function redactHistoricalRunLogPage(
  page: Buffer,
  pageOffset: number,
  readRange: (start: number, length: number) => Promise<{ bytes: Buffer; nextOffset?: number }>,
): Promise<Buffer> {
  if (page.length === 0) return page;
  const contextStart = Math.max(0, pageOffset - POSTGRES_URI_READ_CONTEXT_BYTES);
  const left = contextStart < pageOffset
    ? await readRange(contextStart, pageOffset - contextStart)
    : { bytes: Buffer.alloc(0), nextOffset: undefined };
  if (left.bytes.length !== pageOffset - contextStart)
    throw new Error("Run log changed while reading its redaction context");
  const right = await readRange(pageOffset + page.length, POSTGRES_URI_READ_CONTEXT_BYTES);
  const combined = Buffer.concat([left.bytes, page, right.bytes]);
  maskPostgresCredentialsInRange(
    combined,
    left.bytes.length,
    left.bytes.length + page.length,
    contextStart,
    right.nextOffset !== undefined,
  );
  return combined.subarray(left.bytes.length, left.bytes.length + page.length);
}

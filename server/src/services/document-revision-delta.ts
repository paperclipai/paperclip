import { and, asc, desc, eq, gte, lt, lte, sql } from "drizzle-orm";
import { documentRevisions, type Db } from "@paperclipai/db";

export const DOCUMENT_REVISION_KEYFRAME_INTERVAL = 10;
export const DOCUMENT_REVISION_DELTA_MAX_RATIO = 0.5;
const MIN_BODY_LENGTH_FOR_DELTA = 128;
const MAX_LINE_DIFF_CELLS = 1_500_000;

interface SpliceDeltaPayload {
  v: 1;
  m: "splice";
  p: number;
  d: number;
  i: string;
}

type LineDiffOp = number | string[];

interface LinesDeltaPayload {
  v: 1;
  m: "lines";
  p: number;
  s: number;
  ops: LineDiffOp[];
}

type DocumentDeltaPayload = SpliceDeltaPayload | LinesDeltaPayload;

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1;
  }
  return i;
}

function commonSuffixLength(a: string, b: string, prefixLen: number): number {
  const max = Math.min(a.length, b.length) - prefixLen;
  let i = 0;
  while (
    i < max &&
    a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)
  ) {
    i += 1;
  }
  return i;
}

export function buildLineDiffOps(oldLines: string[], newLines: string[]): LineDiffOp[] | null {
  const m = oldLines.length;
  const n = newLines.length;
  if (m === 0 || n === 0 || m * n > MAX_LINE_DIFF_CELLS) {
    return null;
  }

  // Standard DP LCS table stored in flat Int32Array for low memory overhead.
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOff = i * stride;
    const nextRowOff = (i + 1) * stride;
    const oldLine = oldLines[i];
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldLine === newLines[j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
      } else {
        const down = dp[nextRowOff + j]!;
        const right = dp[rowOff + j + 1]!;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const ops: LineDiffOp[] = [];
  const pushKeep = (count: number) => {
    if (count <= 0) return;
    const last = ops[ops.length - 1];
    if (typeof last === "number" && last > 0) {
      ops[ops.length - 1] = last + count;
    } else {
      ops.push(count);
    }
  };
  const pushDelete = (count: number) => {
    if (count <= 0) return;
    const last = ops[ops.length - 1];
    if (typeof last === "number" && last < 0) {
      ops[ops.length - 1] = last - count;
    } else {
      ops.push(-count);
    }
  };
  const pushInsert = (line: string) => {
    const last = ops[ops.length - 1];
    if (Array.isArray(last)) {
      last.push(line);
    } else {
      ops.push([line]);
    }
  };

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      pushKeep(1);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      pushDelete(1);
      i += 1;
    } else {
      pushInsert(newLines[j]!);
      j += 1;
    }
  }
  if (i < m) pushDelete(m - i);
  while (j < n) {
    pushInsert(newLines[j]!);
    j += 1;
  }

  return ops;
}

/**
 * Encodes a forward delta from `prevBody` to `nextBody`.
 * Uses a fast O(N) prefix/suffix splice for localized edits, and falls back to
 * a compact line-level LCS patch when edits span multiple regions of a document.
 */
export function encodeDocumentDelta(prevBody: string, nextBody: string): string {
  const p = commonPrefixLength(prevBody, nextBody);
  const s = commonSuffixLength(prevBody, nextBody, p);
  const oldMid = prevBody.slice(p, prevBody.length - s);
  const newMid = nextBody.slice(p, nextBody.length - s);

  const splicePayload: SpliceDeltaPayload = {
    v: 1,
    m: "splice",
    p,
    d: oldMid.length,
    i: newMid,
  };
  const spliceJson = JSON.stringify(splicePayload);

  if (
    oldMid.length + newMid.length > 256 &&
    oldMid.includes("\n") &&
    newMid.includes("\n")
  ) {
    const oldLines = oldMid.split("\n");
    const newLines = newMid.split("\n");
    const ops = buildLineDiffOps(oldLines, newLines);
    if (ops) {
      const linesPayload: LinesDeltaPayload = {
        v: 1,
        m: "lines",
        p,
        s,
        ops,
      };
      const linesJson = JSON.stringify(linesPayload);
      if (linesJson.length < spliceJson.length) {
        return linesJson;
      }
    }
  }

  return spliceJson;
}

/**
 * Applies a forward delta produced by `encodeDocumentDelta` onto `baseBody`.
 */
export function applyDocumentDelta(baseBody: string, deltaJson: string): string {
  const payload = JSON.parse(deltaJson) as DocumentDeltaPayload;
  if (!payload || payload.v !== 1) {
    throw new Error("Unsupported document revision delta version");
  }

  if (payload.m === "splice") {
    return (
      baseBody.slice(0, payload.p) +
      payload.i +
      baseBody.slice(payload.p + payload.d)
    );
  }

  if (payload.m === "lines") {
    const prefix = baseBody.slice(0, payload.p);
    const suffix = payload.s > 0 ? baseBody.slice(baseBody.length - payload.s) : "";
    const oldMid = baseBody.slice(payload.p, baseBody.length - payload.s);
    const oldLines = oldMid.split("\n");
    const out: string[] = [];
    let cursor = 0;

    for (const op of payload.ops) {
      if (typeof op === "number") {
        if (op > 0) {
          for (let k = 0; k < op; k += 1) {
            out.push(oldLines[cursor + k]!);
          }
          cursor += op;
        } else if (op < 0) {
          cursor += -op;
        }
      } else if (Array.isArray(op)) {
        for (const line of op) {
          out.push(line);
        }
      }
    }

    return prefix + out.join("\n") + suffix;
  }

  throw new Error("Unsupported document revision delta mode");
}

export interface PreparedDocumentRevisionStorage {
  storageMode: "snapshot" | "delta";
  baseRevisionNumber: number | null;
  storedBody: string;
  bodyLength: number;
}

/**
 * Chooses whether to store `nextBody` as a full snapshot (keyframe) or a
 * compact forward delta against `prevBody`.
 *
 * Keyframes are written every `DOCUMENT_REVISION_KEYFRAME_INTERVAL` (10)
 * revisions, for small bodies, or whenever cumulative delta bytes since the
 * last keyframe would exceed 50% of `nextBody.length`.
 */
export async function prepareDocumentRevisionStorageInTx(
  tx: Db,
  params: {
    documentId: string;
    nextRevisionNumber: number;
    prevBody: string | null;
    nextBody: string;
  },
): Promise<PreparedDocumentRevisionStorage> {
  const { documentId, nextRevisionNumber, prevBody, nextBody } = params;
  const bodyLength = nextBody.length;

  const snapshotResult: PreparedDocumentRevisionStorage = {
    storageMode: "snapshot",
    baseRevisionNumber: null,
    storedBody: nextBody,
    bodyLength,
  };

  if (
    prevBody === null ||
    nextRevisionNumber <= 1 ||
    (nextRevisionNumber - 1) % DOCUMENT_REVISION_KEYFRAME_INTERVAL === 0 ||
    bodyLength < MIN_BODY_LENGTH_FOR_DELTA
  ) {
    return snapshotResult;
  }

  const [lastSnapshot] = await tx
    .select({
      revisionNumber: documentRevisions.revisionNumber,
    })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.documentId, documentId),
        lt(documentRevisions.revisionNumber, nextRevisionNumber),
        eq(documentRevisions.storageMode, "snapshot"),
      ),
    )
    .orderBy(desc(documentRevisions.revisionNumber))
    .limit(1);

  if (!lastSnapshot) {
    return snapshotResult;
  }

  const distanceFromKeyframe = nextRevisionNumber - lastSnapshot.revisionNumber;
  if (distanceFromKeyframe >= DOCUMENT_REVISION_KEYFRAME_INTERVAL) {
    return snapshotResult;
  }

  const deltaJson = encodeDocumentDelta(prevBody, nextBody);
  if (deltaJson.length >= Math.floor(bodyLength * DOCUMENT_REVISION_DELTA_MAX_RATIO)) {
    return snapshotResult;
  }

  const [deltaStats] = await tx
    .select({
      totalDeltaChars: sql<number>`coalesce(sum(char_length(${documentRevisions.body})), 0)::int`,
    })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.documentId, documentId),
        gte(documentRevisions.revisionNumber, lastSnapshot.revisionNumber + 1),
        lt(documentRevisions.revisionNumber, nextRevisionNumber),
        eq(documentRevisions.storageMode, "delta"),
      ),
    );

  const cumulativeDeltaChars = (deltaStats?.totalDeltaChars ?? 0) + deltaJson.length;
  if (cumulativeDeltaChars >= Math.floor(bodyLength * DOCUMENT_REVISION_DELTA_MAX_RATIO)) {
    return snapshotResult;
  }

  // Fast in-memory round-trip invariant check before persisting a delta.
  if (applyDocumentDelta(prevBody, deltaJson) !== nextBody) {
    return snapshotResult;
  }

  return {
    storageMode: "delta",
    baseRevisionNumber: lastSnapshot.revisionNumber,
    storedBody: deltaJson,
    bodyLength,
  };
}

export interface ReconstructableRevisionRow {
  id: string;
  revisionNumber: number;
  body: string;
  storageMode: string | null | undefined;
  baseRevisionNumber: number | null | undefined;
}

/**
 * Reconstructs plain-text bodies for a set of revisions belonging to a single
 * document. Snapshot rows pass through with zero extra queries; delta rows are
 * reconstructed in one bounded range scan on `(document_id, revision_number)`.
 */
export async function reconstructDocumentRevisionBodiesInTx(
  tx: Db,
  documentId: string,
  targetRows: readonly ReconstructableRevisionRow[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (targetRows.length === 0) return result;

  const deltaRows = targetRows.filter(
    (row) => row.storageMode === "delta" && typeof row.baseRevisionNumber === "number",
  );
  for (const row of targetRows) {
    if (row.storageMode !== "delta" || typeof row.baseRevisionNumber !== "number") {
      result.set(row.id, row.body);
    }
  }
  if (deltaRows.length === 0) {
    return result;
  }

  let minBase = Number.POSITIVE_INFINITY;
  let maxRev = 0;
  for (const row of deltaRows) {
    if (row.baseRevisionNumber! < minBase) minBase = row.baseRevisionNumber!;
    if (row.revisionNumber > maxRev) maxRev = row.revisionNumber;
  }

  const chainRows = await tx
    .select({
      revisionNumber: documentRevisions.revisionNumber,
      body: documentRevisions.body,
      storageMode: documentRevisions.storageMode,
    })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.documentId, documentId),
        gte(documentRevisions.revisionNumber, minBase),
        lte(documentRevisions.revisionNumber, maxRev),
      ),
    )
    .orderBy(asc(documentRevisions.revisionNumber));

  const reconstructedByNumber = new Map<number, string>();
  let currentText: string | null = null;

  for (const row of chainRows) {
    if (row.storageMode !== "delta") {
      currentText = row.body;
    } else if (currentText !== null) {
      currentText = applyDocumentDelta(currentText, row.body);
    }
    if (currentText !== null) {
      reconstructedByNumber.set(row.revisionNumber, currentText);
    }
  }

  for (const row of deltaRows) {
    const reconstructed = reconstructedByNumber.get(row.revisionNumber);
    if (reconstructed === undefined) {
      throw new Error(
        `Failed to reconstruct delta revision ${row.revisionNumber} for document ${documentId}`,
      );
    }
    result.set(row.id, reconstructed);
  }

  return result;
}

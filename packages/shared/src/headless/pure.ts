export const CHANNEL_PATH_REGEX = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

export const CLAIMABLE_TASK_STATUSES = ["todo", "backlog", "in_review"] as const;
export type ClaimableTaskStatus = (typeof CLAIMABLE_TASK_STATUSES)[number];

export const TASK_CLAIM_ASSIGNEE_MODES = ["unassigned", "me", "any"] as const;
export type TaskClaimAssigneeMode = (typeof TASK_CLAIM_ASSIGNEE_MODES)[number];

export interface NormalizedChannelPath {
  path: string;
  isSubtreePrefix: boolean;
}

export function normalizeChannelPath(
  input: string,
  opts?: { allowSubtreePrefix?: boolean },
): NormalizedChannelPath {
  const allowSubtreePrefix = opts?.allowSubtreePrefix ?? true;
  let trimmed = input.trim();
  if (trimmed.startsWith("#")) {
    trimmed = trimmed.slice(1).trim();
  }
  trimmed = trimmed.toLowerCase();

  const isSubtreePrefix = trimmed.endsWith("/");
  if (isSubtreePrefix && !allowSubtreePrefix) {
    throw new Error(
      `Invalid channel path "${input}": trailing '/' is only allowed for subtree queries`,
    );
  }

  const candidate = isSubtreePrefix ? trimmed.slice(0, -1) : trimmed;
  if (!CHANNEL_PATH_REGEX.test(candidate)) {
    throw new Error(
      `Invalid channel path "${input}": segments must be lowercase alphanumeric with '-' or '_' separated by '/'`,
    );
  }

  return { path: candidate, isSubtreePrefix };
}

const TITLE_MAX_LEN = 120;

function truncateTitle(raw: string, maxLen = TITLE_MAX_LEN): string {
  if (raw.length <= maxLen) return raw;
  const slice = raw.slice(0, maxLen - 1);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > Math.floor(maxLen * 0.6)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

export function splitMessageIntoTitleAndDescription(
  text: string,
  fallbackLabel?: string,
): { title: string; description: string | null } {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    const fallback = fallbackLabel?.trim() || "Untitled post";
    return {
      title: truncateTitle(fallback, TITLE_MAX_LEN),
      description: null,
    };
  }

  const nonEmptyLines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const firstRaw = nonEmptyLines[0] ?? normalized;
  const withoutHeading = firstRaw.replace(/^#{1,6}\s+/, "").trim();
  const baseLine = withoutHeading.length > 0 ? withoutHeading : firstRaw;
  const title = truncateTitle(baseLine, TITLE_MAX_LEN);

  if (nonEmptyLines.length === 1 && baseLine.length <= TITLE_MAX_LEN) {
    return { title, description: null };
  }

  return { title, description: normalized };
}

export const SCHEMA_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SCHEMA_REF_REGEX = /^([a-z0-9][a-z0-9_-]{0,63})@([1-9][0-9]*)$/;

export interface ParsedSchemaRef {
  name: string;
  version: number;
  ref: string;
}

export function parseSchemaRef(ref: string): ParsedSchemaRef {
  const trimmed = ref.trim();
  const match = SCHEMA_REF_REGEX.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid schema reference "${ref}": expected <name>@<positive-integer> (e.g. security-finding@1)`,
    );
  }
  const name = match[1]!;
  const version = Number.parseInt(match[2]!, 10);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error(`Invalid schema version in "${ref}"`);
  }
  return { name, version, ref: `${name}@${version}` };
}

const DURATION_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i;

const UNIT_MULTIPLIERS_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseDurationMs(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error(`Invalid duration number: ${input}`);
    }
    return Math.floor(input);
  }
  const trimmed = input.trim();
  const match = DURATION_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid duration "${input}": expected <number><ms|s|m|h|d> (e.g. "30s", "5m", "2h", "7d")`,
    );
  }
  const amount = Number.parseFloat(match[1]!);
  const unit = match[2]!.toLowerCase();
  const multiplier = UNIT_MULTIPLIERS_MS[unit];
  if (!Number.isFinite(amount) || amount < 0 || multiplier === undefined) {
    throw new Error(`Invalid duration "${input}"`);
  }
  return Math.floor(amount * multiplier);
}

const EVENT_CURSOR_RE = /^evt_([0-9]+)$/;

export function formatEventCursor(seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error(`Invalid event sequence number: ${seq}`);
  }
  return `evt_${seq}`;
}

export function parseEventCursor(cursor: string): number | null {
  const match = EVENT_CURSOR_RE.exec(cursor.trim());
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

// Delivery metadata extracted from public webhook fire payloads for
// `routine.webhook_received` / `routine.webhook_rejected` activity details.
//
// Security posture (fixed whitelist, never dynamic): an exact key→body-path
// table is evaluated top-down, first match wins. Only scalar string/number/
// boolean values are kept, truncated; unknown keys, nested objects and arrays
// are dropped. Headers and authentication material never enter details —
// callers pass the parsed JSON payload only.

const FIRE_WEBHOOK_METADATA_FIELDS: Array<[key: string, paths: string[]]> = [
  ["relay", ["relay"]],
  ["repo", ["repo", "repository.full_name"]],
  ["ghEvent", ["ghEvent", "event"]],
  ["action", ["action"]],
  ["pr", ["pr", "number", "pull_request.number"]],
  ["branch", ["branch", "ref"]],
  ["sender", ["sender", "sender.login"]],
  ["headSha", ["headSha", "head_sha", "sha"]],
  ["ts", ["ts", "timestamp"]],
  ["reviewState", ["reviewState", "review.state", "state"]],
];

const FIRE_METADATA_VALUE_LIMIT = 128;

function fireMetadataScalar(value: unknown): string | null {
  if (typeof value === "string") return value.slice(0, FIRE_METADATA_VALUE_LIMIT);
  if (typeof value === "number" || typeof value === "boolean") return String(value).slice(0, FIRE_METADATA_VALUE_LIMIT);
  return null;
}

export function collectFireWebhookMetadata(payload: Record<string, unknown> | null | undefined): Record<string, string> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  const out: Record<string, string> = {};
  for (const [key, paths] of FIRE_WEBHOOK_METADATA_FIELDS) {
    for (const path of paths) {
      let current: unknown = payload;
      let ok = true;
      for (const part of path.split(".")) {
        if (!current || typeof current !== "object" || Array.isArray(current) || !(part in current)) {
          ok = false;
          break;
        }
        current = (current as Record<string, unknown>)[part];
      }
      if (ok) {
        const scalar = fireMetadataScalar(current);
        if (scalar !== null) {
          out[key] = scalar;
          break;
        }
      }
    }
  }
  return out;
}

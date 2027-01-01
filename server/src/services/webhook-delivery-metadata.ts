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

function isLoneSurrogate(codePoint: number, unitCount: number): boolean {
  return unitCount === 1 && codePoint >= 0xd800 && codePoint <= 0xdfff;
}

function fireMetadataSanitize(value: string): string {
  let out = "";
  for (const ch of value) {
    const codePoint = ch.codePointAt(0) ?? 0;
    if (codePoint === 0 || isLoneSurrogate(codePoint, ch.length)) continue;
    if (out.length + ch.length > FIRE_METADATA_VALUE_LIMIT) break;
    out += ch;
  }
  return out;
}

function fireMetadataScalar(value: unknown): string | null {
  if (typeof value === "string") return fireMetadataSanitize(value);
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

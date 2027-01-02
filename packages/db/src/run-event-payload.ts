import { customType } from "drizzle-orm/pg-core";

// Reserved only in the on-disk representation, never in a decoded event.
const originalJsonKey = "$paperclipRunEventJsonV1";
const unsafeJsonbEscapeRe = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i;

/** Keep JSONB routing fields queryable while retaining JSON strings containing NUL or unpaired surrogates. */
export function encodeRunEventPayload(payload: Record<string, unknown>): string {
  const originalJson = JSON.stringify(payload);
  if (!unsafeJsonbEscapeRe.test(originalJson) && !originalJson.includes(originalJsonKey)) {
    return originalJson;
  }

  const original = JSON.parse(originalJson) as Record<string, unknown>;
  let needsEncoding = Object.hasOwn(original, originalJsonKey);
  function projectString(value: string): string {
    let out = "";
    let changed = false;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code === 0) {
        out += "\\u0000";
        changed = true;
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += value[i]! + value[i + 1]!;
          i += 1;
        } else {
          out += "\ufffd";
          changed = true;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        out += "\ufffd";
        changed = true;
      } else {
        out += value[i]!;
      }
    }
    if (changed) needsEncoding = true;
    return changed ? out : value;
  }
  function project(value: unknown): unknown {
    if (typeof value === "string") return projectString(value);
    if (Array.isArray(value)) return value.map(project);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
        projectString(key), project(entry),
      ]));
    }
    return value;
  }

  const projection = project(original) as Record<string, unknown>;
  if (!needsEncoding) return originalJson;
  // JSON.stringify escapes the original JSON a second time: PostgreSQL receives
  // literal backslashes, not an unsupported U+0000 or unpaired UTF-16 surrogate.
  // Decode before hashing/replay.
  return JSON.stringify({ ...projection, [originalJsonKey]: originalJson });
}

export function decodeRunEventPayload(value: string | Record<string, unknown>): Record<string, unknown> {
  const payload = typeof value === "string" ? JSON.parse(value) as Record<string, unknown> : value;
  if (Object.hasOwn(payload, originalJsonKey)) {
    const originalJson = payload[originalJsonKey];
    if (typeof originalJson !== "string") throw new Error("Invalid run-event payload encoding");
    const original: unknown = JSON.parse(originalJson);
    if (original === null || typeof original !== "object" || Array.isArray(original)) {
      throw new Error("Invalid run-event payload encoding");
    }
    return original as Record<string, unknown>;
  }
  return payload;
}

// The SQL type stays JSONB; existing rows and SQL routing queries are unchanged.
export const runEventPayload = customType<{
  data: Record<string, unknown>;
  driverData: string;
}>({
  dataType: () => "jsonb",
  toDriver: encodeRunEventPayload,
  fromDriver: decodeRunEventPayload,
});

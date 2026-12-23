import { createHash } from "node:crypto";
import { NATIVE_APP_TOOL_NAME_MAX_LENGTH } from "@paperclipai/shared";

export const ASSIGNED_TOOL_NAME_MAX_LENGTH = NATIVE_APP_TOOL_NAME_MAX_LENGTH;
export const ASSIGNED_TOOL_NAME_CACHE_ENTRIES = 4096;

const ASSIGNED_TOOL_NAME_PREFIX = "app_";
const ASSIGNED_TOOL_NAME_DIGEST_LENGTH = 12;
const ASSIGNED_TOOL_NAME_READABLE_MAX_LENGTH =
  ASSIGNED_TOOL_NAME_MAX_LENGTH - ASSIGNED_TOOL_NAME_PREFIX.length - 1 - ASSIGNED_TOOL_NAME_DIGEST_LENGTH;
const ASSIGNED_TOOL_NAME_PAIR_MAX_LENGTH = ASSIGNED_TOOL_NAME_READABLE_MAX_LENGTH - 1;
const ASSIGNED_TOOL_NAME_MIN_PROVIDER_LENGTH = 12;
const ASSIGNED_TOOL_NAME_CACHE_MAX_KEY_LENGTH = 512;
const assignedToolNameCache = new Map<string, string>();

export function assignedToolNameCacheSize(): number {
  return assignedToolNameCache.size;
}

function sanitizeAssignedToolSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

function assignedToolDigest(name: string): string {
  return createHash("sha256").update(name).digest("hex").slice(0, ASSIGNED_TOOL_NAME_DIGEST_LENGTH);
}

export function legacyAssignedToolName(name: string): string {
  const separator = name.lastIndexOf(":");
  const readable = separator >= 0
    ? `${sanitizeAssignedToolSegment(name.slice(0, separator)).slice(0, 20) || "tool"}_${sanitizeAssignedToolSegment(name.slice(separator + 1)).slice(-26) || "action"}`
    : sanitizeAssignedToolSegment(name).slice(0, 47) || "tool";
  return `${ASSIGNED_TOOL_NAME_PREFIX}${readable}_${assignedToolDigest(name)}`;
}

export function assignedToolName(name: string): string {
  const cached = assignedToolNameCache.get(name);
  if (cached !== undefined) {
    assignedToolNameCache.delete(name);
    assignedToolNameCache.set(name, cached);
    return cached;
  }
  const separator = name.lastIndexOf(":");
  let readable: string;
  if (separator >= 0) {
    const provider = sanitizeAssignedToolSegment(name.slice(0, separator)) || "tool";
    const action = sanitizeAssignedToolSegment(name.slice(separator + 1)) || "action";
    const providerLimit = Math.max(
      ASSIGNED_TOOL_NAME_MIN_PROVIDER_LENGTH,
      ASSIGNED_TOOL_NAME_PAIR_MAX_LENGTH - action.length,
    );
    const providerPart = provider.slice(0, providerLimit).replace(/_+$/, "") || "tool";
    const actionLimit = ASSIGNED_TOOL_NAME_PAIR_MAX_LENGTH - providerPart.length;
    const actionPart = action.slice(-actionLimit).replace(/^_+/, "") || "action";
    readable = `${providerPart}_${actionPart}`;
  } else {
    readable =
      sanitizeAssignedToolSegment(name).slice(0, ASSIGNED_TOOL_NAME_READABLE_MAX_LENGTH).replace(/_+$/, "") ||
      "tool";
  }
  const result = `${ASSIGNED_TOOL_NAME_PREFIX}${readable}_${assignedToolDigest(name)}`;
  if (name.length <= ASSIGNED_TOOL_NAME_CACHE_MAX_KEY_LENGTH) {
    assignedToolNameCache.set(name, result);
    while (assignedToolNameCache.size > ASSIGNED_TOOL_NAME_CACHE_ENTRIES) {
      assignedToolNameCache.delete(assignedToolNameCache.keys().next().value!);
    }
  }
  return result;
}

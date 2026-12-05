import type { CapabilityJsonValue } from "../mock-core/capability-control-plane-types.js";
import type { PaperclipJsonValue } from "../catalog/semantic-action-types.js";
import {
  getSemanticPreservedSigV4PostKeys,
  protectSemanticStructuredTransferCapabilitiesInText,
  protectSemanticTransferCapabilityUrls,
} from "./transfer-capabilities.js";

export const CAPABILITY_REDACTED = "[REDACTED]";

export interface PaperclipSemanticRedactionOptions {
  /**
   * Preserve strictly validated short-lived transfer capabilities on live
   * semantic tool returns while keeping durable receipts, authorization
   * records, and stored idempotency outcomes fail-closed (default `false`).
   */
  readonly preserveTransferCapabilities?: boolean;
}

export function redactSemanticValue(
  value: unknown,
  key = "",
  options?: PaperclipSemanticRedactionOptions,
): CapabilityJsonValue {
  if (key.length === 0) {
    return redactPaperclipSemanticValue(value, options) as CapabilityJsonValue;
  }
  const wrapped = redactPaperclipSemanticValue({ [key]: value }, options);
  if (typeof wrapped !== "object" || wrapped === null || Array.isArray(wrapped)) {
    return CAPABILITY_REDACTED;
  }
  const object = wrapped as { readonly [entryKey: string]: PaperclipJsonValue };
  return (object[key] ?? CAPABILITY_REDACTED) as CapabilityJsonValue;
}

const PAPERCLIP_SENSITIVE_KEY =
  /(?:authorization(?:[-_]?code)?|cookie|credentials?|passwords?|passwd|private.?key|secrets?|token|api.?key|connection.?string)(?:[-_]?(?:value|header|prod(?:uction)?|dev(?:elopment)?|test|staging|primary|secondary))*$/i;
const PAPERCLIP_SECRET_VALUE =
  /(?:\bBearer\s+(?!(?:tokens?|authentication|authorization|credentials?|schemes?|flows?)[.,;:!?]?(?:\s|$))[A-Za-z0-9._~+/=-]{8,}|\b(?:sk|pk|pcgw|ghp|github_pat)_[A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/gi;
const PAPERCLIP_SECRET_QUERY =
  /([?&](?:code|key|secret|state|token|api[_-]?key|access[_-]?token|x-amz-credential|x-amz-security-token|x-goog-credential)=)(?:[^&#\s"'`<>\\]|\\(?!\\{0,7}u0026|\\{0,7}["'](?:\s|$|[,}\]"'>]))[^\s])+/gi;
const PAPERCLIP_PAPERCLIP_SECRET_QUERY_DETECT =
  /[?&](?:code|key|secret|state|token|api[_-]?key|access[_-]?token|x-amz-credential|x-amz-security-token|x-goog-credential)=(?:[^&#\s"'`<>\\]|\\(?!\\{0,7}u0026|\\{0,7}["'](?:\s|$|[,}\]"'>]))[^\s])+/i;
const PAPERCLIP_JSON_CREDENTIAL_FIELD =
  /("(?:x-amz-credential|x-amz-security-token|x-goog-credential)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi;
const PAPERCLIP_JSON_CREDENTIAL_FIELD_DETECT =
  /"(?:x-amz-credential|x-amz-security-token|x-goog-credential)"\s*:\s*"[^"\\]*(?:\\.[^"\\]*)*"/i;

const PAPERCLIP_MAX_DEPTH = 16;
const PAPERCLIP_MAX_NODES = 10_000;
const PAPERCLIP_MAX_ARRAY_ITEMS = 512;
const PAPERCLIP_MAX_OBJECT_KEYS = 512;
const PAPERCLIP_MAX_STRING_LENGTH = 200_000;

export const PAPERCLIP_SEMANTIC_REDACTED = "[REDACTED]";
export const PAPERCLIP_SEMANTIC_TRUNCATED = "[TRUNCATED]";

export interface PaperclipSemanticValueSafety {
  readonly containsProtectedData: boolean;
  readonly withinBounds: boolean;
}

export function inspectPaperclipSemanticValue(
  value: unknown,
): PaperclipSemanticValueSafety {
  return inspectValueSafety(value, true);
}

/** Validate transport bounds without inspecting credential content. */
export function isPaperclipSemanticValueWithinBounds(value: unknown): boolean {
  return inspectValueSafety(value, false).withinBounds;
}

function inspectValueSafety(
  value: unknown,
  detectCredentials: boolean,
): PaperclipSemanticValueSafety {
  const state = { nodes: 0, protected: false, withinBounds: true, detectCredentials };
  inspect(value, "", 0, state, new Set<object>());
  return Object.freeze({
    containsProtectedData: state.protected,
    withinBounds: state.withinBounds,
  });
}

export function redactPaperclipSemanticValue(
  value: unknown,
  options?: PaperclipSemanticRedactionOptions,
): PaperclipJsonValue {
  const state = { nodes: 0 };
  return redact(
    value,
    "",
    0,
    state,
    new Set<object>(),
    options?.preserveTransferCapabilities === true,
  );
}

function inspect(
  value: unknown,
  key: string,
  depth: number,
  state: {
    nodes: number;
    protected: boolean;
    withinBounds: boolean;
    detectCredentials: boolean;
  },
  ancestors: Set<object>,
): void {
  state.nodes += 1;
  if (state.nodes > PAPERCLIP_MAX_NODES || depth > PAPERCLIP_MAX_DEPTH) {
    state.withinBounds = false;
    return;
  }
  if (state.detectCredentials && PAPERCLIP_SENSITIVE_KEY.test(key)) {
    state.protected = true;
  }
  if (typeof value === "string") {
    if (value.length > PAPERCLIP_MAX_STRING_LENGTH) state.withinBounds = false;
    PAPERCLIP_SECRET_VALUE.lastIndex = 0;
    if (
      state.detectCredentials &&
      (PAPERCLIP_SECRET_VALUE.test(value) ||
        PAPERCLIP_PAPERCLIP_SECRET_QUERY_DETECT.test(value) ||
        PAPERCLIP_JSON_CREDENTIAL_FIELD_DETECT.test(value))
    ) {
      state.protected = true;
    }
    PAPERCLIP_SECRET_VALUE.lastIndex = 0;
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > PAPERCLIP_MAX_ARRAY_ITEMS) state.withinBounds = false;
    if (ancestors.has(value)) {
      state.withinBounds = false;
      return;
    }
    ancestors.add(value);
    for (const child of value.slice(0, PAPERCLIP_MAX_ARRAY_ITEMS)) {
      inspect(child, "", depth + 1, state, ancestors);
    }
    ancestors.delete(value);
    return;
  }
  if (typeof value === "object" && value !== null) {
    if (ancestors.has(value)) {
      state.withinBounds = false;
      return;
    }
    const entries = Object.entries(value);
    if (entries.length > PAPERCLIP_MAX_OBJECT_KEYS) state.withinBounds = false;
    ancestors.add(value);
    for (const [childKey, child] of entries.slice(0, PAPERCLIP_MAX_OBJECT_KEYS)) {
      inspect(child, childKey, depth + 1, state, ancestors);
    }
    ancestors.delete(value);
    return;
  }
  if (
    value !== null &&
    typeof value !== "number" &&
    typeof value !== "boolean" &&
    typeof value !== "undefined"
  ) {
    state.withinBounds = false;
  }
}

function redactString(
  value: string,
  preserveTransferCapabilities: boolean,
): string {
  if (!preserveTransferCapabilities) {
    PAPERCLIP_SECRET_VALUE.lastIndex = 0;
    const redacted = value
      .replace(PAPERCLIP_SECRET_VALUE, PAPERCLIP_SEMANTIC_REDACTED)
      .replace(PAPERCLIP_SECRET_QUERY, `$1${PAPERCLIP_SEMANTIC_REDACTED}`)
      .replace(PAPERCLIP_JSON_CREDENTIAL_FIELD, `$1${PAPERCLIP_SEMANTIC_REDACTED}$3`);
    PAPERCLIP_SECRET_VALUE.lastIndex = 0;
    return redacted;
  }
  const structured = protectSemanticStructuredTransferCapabilitiesInText(value);
  const urls = protectSemanticTransferCapabilityUrls(structured.text);
  PAPERCLIP_SECRET_VALUE.lastIndex = 0;
  const redacted = urls.text
    .replace(PAPERCLIP_SECRET_VALUE, PAPERCLIP_SEMANTIC_REDACTED)
    .replace(PAPERCLIP_SECRET_QUERY, `$1${PAPERCLIP_SEMANTIC_REDACTED}`)
    .replace(PAPERCLIP_JSON_CREDENTIAL_FIELD, `$1${PAPERCLIP_SEMANTIC_REDACTED}$3`);
  PAPERCLIP_SECRET_VALUE.lastIndex = 0;
  return structured.restore(urls.restore(redacted));
}

function redact(
  value: unknown,
  key: string,
  depth: number,
  state: { nodes: number },
  ancestors: Set<object>,
  preserveTransferCapabilities: boolean,
): PaperclipJsonValue {
  state.nodes += 1;
  if (state.nodes > PAPERCLIP_MAX_NODES || depth > PAPERCLIP_MAX_DEPTH) {
    return PAPERCLIP_SEMANTIC_TRUNCATED;
  }
  if (PAPERCLIP_SENSITIVE_KEY.test(key)) return PAPERCLIP_SEMANTIC_REDACTED;
  if (typeof value === "string") {
    const redacted = redactString(value, preserveTransferCapabilities);
    return redacted.length <= PAPERCLIP_MAX_STRING_LENGTH
      ? redacted
      : `${redacted.slice(0, PAPERCLIP_MAX_STRING_LENGTH)}${PAPERCLIP_SEMANTIC_TRUNCATED}`;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return PAPERCLIP_SEMANTIC_TRUNCATED;
    ancestors.add(value);
    const result = value
      .slice(0, PAPERCLIP_MAX_ARRAY_ITEMS)
      .map((child) =>
        redact(child, "", depth + 1, state, ancestors, preserveTransferCapabilities),
      );
    ancestors.delete(value);
    if (value.length > PAPERCLIP_MAX_ARRAY_ITEMS) {
      result.push(PAPERCLIP_SEMANTIC_TRUNCATED);
    }
    return result;
  }
  if (typeof value === "object" && value !== null) {
    if (ancestors.has(value)) return PAPERCLIP_SEMANTIC_TRUNCATED;
    const record = value as Record<string, unknown>;
    const sigV4PostKeys = preserveTransferCapabilities
      ? getSemanticPreservedSigV4PostKeys(record)
      : null;
    ancestors.add(value);
    const entries = Object.entries(record)
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, PAPERCLIP_MAX_OBJECT_KEYS)
      .map(([childKey, child]) => {
        if (
          preserveTransferCapabilities &&
          typeof child === "string" &&
          sigV4PostKeys?.has(childKey)
        ) {
          state.nodes += 1;
          const bounded =
            state.nodes > PAPERCLIP_MAX_NODES || depth + 1 > PAPERCLIP_MAX_DEPTH
              ? PAPERCLIP_SEMANTIC_TRUNCATED
              : child.length <= PAPERCLIP_MAX_STRING_LENGTH
                ? child
                : `${child.slice(0, PAPERCLIP_MAX_STRING_LENGTH)}${PAPERCLIP_SEMANTIC_TRUNCATED}`;
          return [childKey, bounded] as const;
        }
        return [
          childKey,
          redact(
            child,
            childKey,
            depth + 1,
            state,
            ancestors,
            preserveTransferCapabilities,
          ),
        ] as const;
      });
    ancestors.delete(value);
    const result: Record<string, PaperclipJsonValue> =
      Object.fromEntries(entries);
    if (Object.keys(value).length > PAPERCLIP_MAX_OBJECT_KEYS) {
      result.__paperclip_truncated__ = PAPERCLIP_SEMANTIC_TRUNCATED;
    }
    return result;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean" || value === null) return value;
  return PAPERCLIP_SEMANTIC_TRUNCATED;
}

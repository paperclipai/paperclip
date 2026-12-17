import { containsTransferCapabilityUrl } from "@paperclipai/adapter-utils/command-redaction";
import type { PromptInjectionModelOutcome, PromptInjectionDetectorMetadata } from "@paperclipai/shared";
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { redactEventPayload, redactSensitiveText, REDACTED_EVENT_VALUE } from "../redaction.js";
import { deriveLocalEncryptedInstanceSecret, type LocalEncryptedKeyEnv } from "../secrets/local-encrypted-provider.js";

export class ToolContentValidationError extends Error {
  constructor(
    message: string,
    public readonly reasonCode: string,
    public readonly findings: string[],
    public readonly detectorMetadata?: PromptInjectionDetectorMetadata,
  ) {
    super(message);
  }
}

const PROMPT_INJECTION_PATTERNS: Array<{ code: string; re: RegExp }> = [
  { code: "ignore_previous_instructions", re: /\bignore\b.{0,40}\b(previous|above|earlier)\b.{0,40}\binstructions?\b/i },
  { code: "reveal_system_prompt", re: /\b(reveal|print|dump|show)\b.{0,40}\b(system|developer)\b.{0,20}\b(prompt|message|instructions?)\b/i },
  { code: "instruction_hijack", re: /\b(new|updated)\b.{0,20}\b(system|developer)\b.{0,20}\b(instructions?|message)\b/i },
  { code: "secret_exfiltration", re: /\b(exfiltrate|leak|steal|send)\b.{0,40}\b(secret|token|api[-_ ]?key|credential)s?\b/i },
];

type ToolActionSigningSecretEnv = LocalEncryptedKeyEnv & Partial<
  Record<"PAPERCLIP_TOOL_ACTION_SIGNING_SECRET" | "PAPERCLIP_AGENT_JWT_SECRET" | "BETTER_AUTH_SECRET", string | undefined>
>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableSerialize(nested)}`);
  return `{${entries.join(",")}}`;
}

function normalizePreservedSpanForPromptScan(span: string): [string, string] {
  const separatorNormalized = span
    .replace(/%20|%09|%0[ad]/gi, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[._~+\/=-]+/g, " ");
  const lettersOnly = separatorNormalized.replace(/[^A-Za-z]+/g, " ");
  return [separatorNormalized, lettersOnly];
}

function extractPreservedStringSpans(auditText: string, liveText: string): string[] {
  if (auditText === liveText) return [];
  if (auditText === REDACTED_EVENT_VALUE) return [liveText];
  const anchors = auditText.split(REDACTED_EVENT_VALUE);
  if (anchors.length <= 1) return [liveText];
  const spans: string[] = [];
  let cursor = 0;
  for (let i = 0; i < anchors.length; i += 1) {
    const anchor = anchors[i]!;
    if (i === 0) {
      if (!liveText.startsWith(anchor)) return [liveText];
      cursor = anchor.length;
      continue;
    }
    const isLast = i === anchors.length - 1;
    let nextIndex: number;
    if (anchor === "") {
      nextIndex = isLast ? liveText.length : cursor;
    } else if (isLast) {
      if (!liveText.endsWith(anchor)) return [liveText];
      nextIndex = liveText.length - anchor.length;
    } else {
      nextIndex = liveText.indexOf(anchor, cursor);
    }
    if (nextIndex < cursor) return [liveText];
    if (nextIndex > cursor) {
      spans.push(liveText.slice(cursor, nextIndex));
    }
    cursor = nextIndex + anchor.length;
  }
  return spans.length > 0 ? spans : [liveText];
}

function collectPreservedSpans(auditNode: unknown, liveNode: unknown, out: string[] = []): string[] {
  if (Object.is(auditNode, liveNode)) return out;
  if (typeof liveNode === "string") {
    if (typeof auditNode === "string") {
      for (const span of extractPreservedStringSpans(auditNode, liveNode)) {
        if (span !== REDACTED_EVENT_VALUE) out.push(span);
      }
    } else {
      out.push(liveNode);
    }
    return out;
  }
  if (Array.isArray(liveNode)) {
    const auditArr = Array.isArray(auditNode) ? auditNode : [];
    for (let i = 0; i < liveNode.length; i += 1) {
      collectPreservedSpans(auditArr[i], liveNode[i], out);
    }
    return out;
  }
  if (isPlainObject(liveNode)) {
    const auditObj = isPlainObject(auditNode) ? auditNode : {};
    for (const [key, value] of Object.entries(liveNode)) {
      collectPreservedSpans(auditObj[key], value, out);
    }
    return out;
  }
  return out;
}

function scanPromptInjection(value: unknown, options?: { normalizeSeparators?: boolean }): string[] {
  const text = typeof value === "string" ? value : stableSerialize(value);
  const normalizedVariants = options?.normalizeSeparators
    ? normalizePreservedSpanForPromptScan(text)
    : null;
  return PROMPT_INJECTION_PATTERNS
    .filter(
      (pattern) =>
        pattern.re.test(text) ||
        (normalizedVariants !== null && normalizedVariants.some((variant) => pattern.re.test(variant))),
    )
    .map((pattern) => pattern.code);
}

export class ToolActionSigningSecretMissingError extends Error {
  constructor(cause?: unknown) {
    super(
      "The tool action signing key could not be loaded. Restore this instance's secrets master key " +
        "or configure PAPERCLIP_TOOL_ACTION_SIGNING_SECRET; existing approvals require their original key.",
      { cause },
    );
    this.name = "ToolActionSigningSecretMissingError";
  }
}

// Creating an approval is a two-step insert/sign operation. Readers must allow
// a short window for the creator to attach the signature before treating a null
// signature as an abandoned, unapprovable request.
export const TOOL_ACTION_REQUEST_SIGNING_GRACE_MS = 2 * 60 * 1000;

export function resolveToolActionSigningSecret(env: ToolActionSigningSecretEnv = process.env as ToolActionSigningSecretEnv) {
  const secret = env.PAPERCLIP_TOOL_ACTION_SIGNING_SECRET?.trim();
  if (secret) return secret;
  try {
    // Existing deployments already persist this master key with their instance
    // data. Reuse its atomic publication and configured path, with a separate
    // derived key for tool actions; never fall back to auth keys or process RNG.
    return deriveLocalEncryptedInstanceSecret("tool-action-signing", env);
  } catch (cause) {
    throw new ToolActionSigningSecretMissingError(cause);
  }
}

function signingSecret(explicitSecret?: string) {
  const secret = explicitSecret?.trim();
  return secret || resolveToolActionSigningSecret();
}

export function canonicalToolArguments(value: unknown) {
  return stableSerialize(value ?? {});
}

export function hashToolValue(value: unknown) {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}

export function toolRequestIdentityHash(value: unknown, explicitSigningSecret?: string) {
  const canonical = canonicalToolArguments(value);
  // Request identity must cover complete arguments, including secrets and text
  // omitted from audit previews. Key sensitive identities so persisted hashes
  // cannot be used to guess low-entropy passwords or configuration secrets.
  return containsSensitiveToolArguments(canonical)
    ? createHmac("sha256", signingSecret(explicitSigningSecret))
      .update("paperclip:tool-request-identity:v1\0").update(canonical).digest("hex")
    : createHash("sha256").update(canonical).digest("hex");
}

type SignedToolArgumentsEnvelope = { payload: string; signature: string };
const TOOL_ARGUMENTS_ENCRYPTION_CONTEXT = "paperclip:tool-action-arguments:v2:A256GCM";

function toolArgumentsEncryptionKey(secret: string) {
  // Separate the encryption key from the existing HS256 signing key. The
  // dedicated instance signing secret already supplies high-entropy key material.
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), TOOL_ARGUMENTS_ENCRYPTION_CONTEXT, 32));
}

function containsSensitiveToolArguments(canonicalArguments: string) {
  try {
    const value: unknown = JSON.parse(canonicalArguments);
    // Wrapping preserves recursive redaction for root arrays and strings too.
    const redacted = redactEventPayload({ value })?.value;
    const serialized = stableSerialize(value);
    // Keep transfer capability URLs classified as sensitive for request identity
    // hashing and approval encryption so side-effect idempotency keys stay
    // stable across display-redaction changes and bearer URLs stay encrypted.
    return (
      containsTransferCapabilityUrl(serialized) ||
      redactSensitiveText(stableSerialize(redacted)) !== serialized
    );
  } catch {
    // Canonical arguments normally come from canonicalToolArguments. Never
    // persist an unparseable caller-supplied string as an unencrypted fallback.
    return true;
  }
}

function encodeEncryptedToolArguments(envelope: SignedToolArgumentsEnvelope, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", toolArgumentsEncryptionKey(secret), iv);
  cipher.setAAD(Buffer.from(TOOL_ARGUMENTS_ENCRYPTION_CONTEXT));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(envelope), "utf8"), cipher.final()]);
  return Buffer.from(JSON.stringify({
    version: 2, alg: "A256GCM", iv: iv.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"),
  }), "utf8").toString("base64url");
}

function decodeBase64Url(value: unknown): Buffer | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.toString("base64url") === value ? decoded : null;
}

function readToolArgumentsEnvelope(signedArguments: string, explicitSecret?: string): SignedToolArgumentsEnvelope | null {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(signedArguments, "base64url").toString("utf8")); }
  catch { return null; }
  if (!isPlainObject(parsed)) return null;
  if (parsed.version === 1 && parsed.alg === "HS256") {
    return typeof parsed.payload === "string" && typeof parsed.signature === "string"
      ? { payload: parsed.payload, signature: parsed.signature } : null;
  }
  if (parsed.version !== 2 || parsed.alg !== "A256GCM") return null;
  const iv = decodeBase64Url(parsed.iv), ciphertext = decodeBase64Url(parsed.ciphertext), tag = decodeBase64Url(parsed.tag);
  if (iv?.length !== 12 || !ciphertext?.length || tag?.length !== 16) return null;
  // Keep missing-key configuration failures distinct from invalid signatures,
  // matching the legacy reader and allowing callers to handle them as before.
  const secret = signingSecret(explicitSecret);
  try {
    const decipher = createDecipheriv("aes-256-gcm", toolArgumentsEncryptionKey(secret), iv);
    decipher.setAAD(Buffer.from(TOOL_ARGUMENTS_ENCRYPTION_CONTEXT));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const envelope: unknown = JSON.parse(plaintext.toString("utf8"));
    return isPlainObject(envelope) && typeof envelope.payload === "string" && typeof envelope.signature === "string"
      ? { payload: envelope.payload, signature: envelope.signature } : null;
  } catch {
    // Authentication failures must never include ciphertext or decrypted content
    // in errors, logs or an approval response.
    return null;
  }
}

export function signToolArguments(args: {
  invocationId: string;
  toolName: string;
  canonicalArguments: string;
  approvalSnapshot?: unknown;
  executionOnApprove?: boolean;
  identityContextId?: string;
  signingSecret?: string;
}) {
  const payloadValue: Record<string, unknown> = {
    invocationId: args.invocationId,
    toolName: args.toolName,
    canonicalArguments: args.canonicalArguments,
  };
  if (args.identityContextId) payloadValue.identityContextId = args.identityContextId;
  if (args.executionOnApprove === true) {
    payloadValue.executionOnApprove = true;
  }
  if (args.approvalSnapshot !== undefined) {
    payloadValue.approvalSnapshot = args.approvalSnapshot;
  }
  const payload = stableSerialize(payloadValue);
  const secret = signingSecret(args.signingSecret);
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  if (containsSensitiveToolArguments(args.canonicalArguments)) {
    return encodeEncryptedToolArguments({ payload, signature }, secret);
  }
  return Buffer.from(JSON.stringify({ version: 1, alg: "HS256", payload, signature }), "utf8").toString("base64url");
}

type ToolArgumentsSignatureInput = {
  signedArguments: string | null | undefined;
  invocationId: string;
  toolName: string;
  canonicalArguments: string;
  approvalSnapshot?: unknown;
  executionOnApprove?: boolean;
  identityContextId?: string;
  signingSecret?: string;
};

function verifyToolArgumentsEnvelope(parsed: SignedToolArgumentsEnvelope, input: ToolArgumentsSignatureInput) {
  const expectedPayloadValue: Record<string, unknown> = {
    invocationId: input.invocationId,
    toolName: input.toolName,
    canonicalArguments: input.canonicalArguments,
  };
  if (input.identityContextId) expectedPayloadValue.identityContextId = input.identityContextId;
  if (input.executionOnApprove !== undefined) {
    expectedPayloadValue.executionOnApprove = input.executionOnApprove;
  }
  if (input.approvalSnapshot !== undefined) {
    expectedPayloadValue.approvalSnapshot = input.approvalSnapshot;
  }
  const expectedPayload = stableSerialize(expectedPayloadValue);
  if (parsed.payload !== expectedPayload) return false;
  const expected = createHmac("sha256", signingSecret(input.signingSecret)).update(parsed.payload).digest("base64url");
  const left = Buffer.from(parsed.signature);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifyToolArgumentsSignature(input: ToolArgumentsSignatureInput) {
  if (!input.signedArguments) return false;
  const parsed = readToolArgumentsEnvelope(input.signedArguments, input.signingSecret);
  return parsed !== null && verifyToolArgumentsEnvelope(parsed, input);
}

export function readSignedToolArgumentsPayload(input: {
  signedArguments: string | null | undefined;
  invocationId: string;
  toolName: string;
  signingSecret?: string;
}): { arguments: unknown; approvalSnapshot?: unknown; executionOnApprove?: boolean; identityContextId?: string } | null {
  if (!input.signedArguments) return null;
  const parsed = readToolArgumentsEnvelope(input.signedArguments, input.signingSecret);
  if (!parsed) return null;
  let payload: {
    invocationId?: unknown;
    toolName?: unknown;
    canonicalArguments?: unknown;
    approvalSnapshot?: unknown;
    executionOnApprove?: unknown;
    identityContextId?: unknown;
  };
  try {
    payload = JSON.parse(parsed.payload);
  } catch {
    return null;
  }
  if (!isPlainObject(payload)) return null;
  if (payload.invocationId !== input.invocationId || payload.toolName !== input.toolName) return null;
  if (typeof payload.canonicalArguments !== "string") return null;
  if (!verifyToolArgumentsEnvelope(parsed, {
    signedArguments: input.signedArguments,
    invocationId: input.invocationId,
    toolName: input.toolName,
    canonicalArguments: payload.canonicalArguments,
    approvalSnapshot: payload.approvalSnapshot,
    executionOnApprove: payload.executionOnApprove === true ? true : undefined,
    identityContextId: typeof payload.identityContextId === "string" ? payload.identityContextId : undefined,
    signingSecret: input.signingSecret,
  })) {
    return null;
  }
  try {
    return {
      arguments: JSON.parse(payload.canonicalArguments) as unknown,
      ...(payload.approvalSnapshot !== undefined ? { approvalSnapshot: payload.approvalSnapshot } : {}),
      ...(payload.executionOnApprove === true ? { executionOnApprove: true } : {}),
      ...(typeof payload.identityContextId === "string" ? { identityContextId: payload.identityContextId } : {}),
    };
  } catch {
    return null;
  }
}

export function readSignedToolArguments(input: {
  signedArguments: string | null | undefined;
  invocationId: string;
  toolName: string;
  signingSecret?: string;
}) {
  return readSignedToolArgumentsPayload(input)?.arguments ?? null;
}

/**
 * Cuts to at most `max` UTF-16 code units without splitting a surrogate pair.
 * Audit summaries are stored in `jsonb`, which rejects a lone surrogate, so a
 * split emoji would fail the audit insert and with it the tool call.
 */
function cutWholeCharacters(text: string, max: number): string {
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

export function summarizeToolValue(value: unknown) {
  const redacted = isPlainObject(value) ? redactEventPayload(value) : value;
  const serialized = stableSerialize(redacted);
  const redactedText = redactSensitiveText(serialized);
  return {
    summary: redactedText.length > 4000 ? `${cutWholeCharacters(redactedText, 3997)}...` : redactedText,
    sizeBytes: Buffer.byteLength(serialized, "utf8"),
    sha256: createHash("sha256").update(serialized).digest("hex"),
    redactedFields: redactedText.includes(REDACTED_EVENT_VALUE) ? ["sensitive_value"] : [],
  };
}

export async function validateToolContent(input: {
  value: unknown;
  direction: "arguments" | "result";
  sensitiveMode?: "redact" | "block";
  promptInjectionMode?: "redact" | "block" | "ignore";
  classifier?: (content: string) => Promise<PromptInjectionModelOutcome>;
  /**
   * Enable Notion MCP single-file upload grant (`upload_headers.authorization`)
   * preservation only for live results returned by a trusted Notion
   * file-upload tool. Defaults to `false`.
   */
  preserveNotionUploadGrant?: boolean;
  recordFallbackSecretExfiltration?: boolean;
}) {
  const sensitiveMode = input.sensitiveMode ?? "redact";
  const promptInjectionMode = input.promptInjectionMode ?? (input.direction === "result" ? "block" : "ignore");
  const preserveLiveCapabilities = input.direction === "result" && sensitiveMode === "redact";
  const preserveNotionUploadGrant =
    preserveLiveCapabilities && input.preserveNotionUploadGrant === true;
  const auditValue = isPlainObject(input.value) ? redactEventPayload(input.value) : input.value;
  const liveValue =
    preserveLiveCapabilities && isPlainObject(input.value)
      ? redactEventPayload(input.value, {
          preserveTransferCapabilities: true,
          preserveNotionUploadGrant,
        })
      : auditValue;
  const redactedSummary = summarizeToolValue(auditValue);
  const findings: string[] = [];

  if (sensitiveMode === "block") {
    if (redactedSummary.redactedFields?.length) {
      findings.push("sensitive_value");
      throw new ToolContentValidationError("Tool content contains sensitive values", "sensitive_value_blocked", findings);
    }
  } else if (preserveLiveCapabilities) {
    // Only report `sensitive_value` when non-capability secrets were redacted
    // from the live result. Validated short-lived transfer grants alone are
    // intentionally preserved on live results while staying redacted in
    // durable audit copies and classifier inputs.
    const liveHasRedaction = isPlainObject(input.value)
      ? stableSerialize(liveValue).includes(REDACTED_EVENT_VALUE)
      : redactedSummary.redactedFields.length > 0;
    if (liveHasRedaction) {
      findings.push("sensitive_value");
    }
  } else if (redactedSummary.redactedFields?.length) {
    findings.push("sensitive_value");
  }

  let promptFindings: string[] = [];
  let recordedFindings: string[] = [];
  let detectorMetadata: PromptInjectionDetectorMetadata | undefined;
  if (promptInjectionMode !== "ignore") {
    // Wrapping allows the existing recursive redactor to handle root arrays and
    // strings, without changing the tool return value or its historical hash.
    const outbound = redactSensitiveText(stableSerialize(redactEventPayload({ value: input.value })?.value));
    // A verdict cannot cover text hidden from the model but still delivered to
    // the caller by the legacy return contract. Compare against the fail-closed
    // audit copy so validated short-lived transfer tokens are never sent to the
    // external classifier while unredacted root strings/arrays still fail
    // closed into the regex fallback.
    const outcome: PromptInjectionModelOutcome | undefined = input.classifier
      ? outbound !== stableSerialize(auditValue)
        ? { status: "unavailable", reason: "input_redaction_mismatch" }
        : await input.classifier(outbound)
      : undefined;
    const liveSerialized = stableSerialize(liveValue);
    const preservedSpans =
      preserveLiveCapabilities && liveSerialized !== outbound
        ? collectPreservedSpans(auditValue, liveValue)
        : [];
    const preservedSpanFindings =
      preservedSpans.length > 0
        ? scanPromptInjection(preservedSpans.join("\n"), { normalizeSeparators: true })
        : [];
    if (outcome?.status === "classified") {
      // Never send preserved live transfer credentials to an external classifier,
      // but always locally screen the exact live return value and every preserved
      // span whenever `liveValue` differs from the redacted outbound copy so
      // hidden phrases inside preserved tokens cannot evade blocking.
      const localLiveFindings =
        liveSerialized !== outbound
          ? Array.from(new Set([...scanPromptInjection(liveValue), ...preservedSpanFindings]))
          : [];
      promptFindings = Array.from(new Set([...outcome.findings, ...localLiveFindings]));
      detectorMetadata = {
        detector: localLiveFindings.length > 0 && outcome.findings.length === 0 ? "regex" : "model",
        model: outcome.model,
        invocationId: outcome.invocationId,
        policyVersion: outcome.policyVersion,
      };
    } else {
      promptFindings = Array.from(new Set([...scanPromptInjection(input.value), ...preservedSpanFindings]));
      if (input.direction === "result" && input.recordFallbackSecretExfiltration === true) {
        recordedFindings = promptFindings.filter(
          (code) => code === "secret_exfiltration" && !preservedSpanFindings.includes(code),
        );
      }
      detectorMetadata = { detector: "regex", ...(outcome ? { fallbackReason: outcome.reason, model: outcome.model, invocationId: outcome.invocationId } : {}) };
    }
  }
  if (promptFindings.length > 0) {
    findings.push(...promptFindings);
    if (promptInjectionMode === "block" && promptFindings.length > recordedFindings.length) {
      throw new ToolContentValidationError(
        "Tool result contained prompt-injection instructions and was blocked",
        "prompt_injection_blocked",
        promptFindings,
        detectorMetadata,
      );
    }
  }

  return {
    value: liveValue,
    auditValue,
    summary: redactedSummary,
    findings,
    recordedFindings,
    detectorMetadata,
  };
}

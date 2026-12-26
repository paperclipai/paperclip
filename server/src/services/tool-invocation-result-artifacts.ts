import { and, eq } from "drizzle-orm";
import { toolInvocationResultArtifacts, toolInvocations, type Db } from "@paperclipai/db";
import { REDACTED_EVENT_VALUE, redactEventPayload, redactSensitiveText } from "../redaction.js";
import { TOOL_VALUE_SUMMARY_MAX_CHARS } from "./tool-content-guards.js";

// Leaf-level redaction keeps the stored text valid JSON. Text-level scans can
// swallow closing quotes, so the audit-text form is not a safe round-trip format.
// Keys can carry header text such as "Authorization: Bearer x"; scan them with
// the text redactor and replace changed keys with unique placeholders.
function redactKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactKeys);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>);
  const taken = new Set(entries.map(([k]) => k));
  let counter = 0;
  const out: Record<string, unknown> = {};
  for (const [key, child] of entries) {
    let safeKey = key;
    if (redactSensitiveText(key) !== key) {
      do {
        counter += 1;
        safeKey = counter === 1 ? REDACTED_EVENT_VALUE : `${REDACTED_EVENT_VALUE}_${counter}`;
      } while (taken.has(safeKey));
      taken.add(safeKey);
    }
    // The summary path redacts `"key": "value"` pairs in serialized text, which
    // catches keys such as "service.apiKey" that the anchored key matcher misses.
    // Probe the key with a neutral value so text already redacted in the real
    // value (e.g. "Bearer ***REDACTED***") is not scanned again and erased.
    const probe = JSON.stringify({ [key]: "probe-value-0123456789" });
    out[safeKey] =
      child !== null && typeof child !== "object" && redactSensitiveText(probe) !== probe
        ? REDACTED_EVENT_VALUE
        : redactKeys(child);
  }
  return out;
}

function redactedJsonText(value: unknown): string {
  const wrapped = redactEventPayload({ value });
  return JSON.stringify(redactKeys(wrapped?.value)) ?? "null";
}

export async function saveToolInvocationResultArtifact(
  db: Db,
  input: { companyId: string; invocationId: string; value: unknown },
): Promise<string | null> {
  const redactedText = redactedJsonText(input.value);
  if (redactedText.length <= TOOL_VALUE_SUMMARY_MAX_CHARS) return null;
  const [artifact] = await db
    .insert(toolInvocationResultArtifacts)
    .values({ companyId: input.companyId, invocationId: input.invocationId, content: redactedText })
    .onConflictDoUpdate({
      target: toolInvocationResultArtifacts.invocationId,
      set: { content: redactedText, createdAt: new Date() },
    })
    .returning({ id: toolInvocationResultArtifacts.id });
  return artifact?.id ?? null;
}

export async function takeToolInvocationResultArtifact(
  db: Db,
  invocation: { id: string; companyId: string; resultArtifactId: string | null },
): Promise<{ found: true; value: unknown } | { found: false }> {
  if (!invocation.resultArtifactId) return { found: false };
  const resultArtifactId = invocation.resultArtifactId;
  const artifact = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(toolInvocations)
      .set({ resultArtifactId: null })
      .where(and(eq(toolInvocations.id, invocation.id), eq(toolInvocations.resultArtifactId, resultArtifactId)))
      .returning({ id: toolInvocations.id });
    if (!claimed) return undefined;
    const [deleted] = await tx
      .delete(toolInvocationResultArtifacts)
      .where(and(
        eq(toolInvocationResultArtifacts.id, resultArtifactId),
        eq(toolInvocationResultArtifacts.invocationId, invocation.id),
        eq(toolInvocationResultArtifacts.companyId, invocation.companyId),
      ))
      .returning({ content: toolInvocationResultArtifacts.content });
    return deleted;
  });
  if (!artifact) return { found: false };
  try {
    return { found: true, value: JSON.parse(artifact.content) };
  } catch {
    return { found: true, value: artifact.content };
  }
}

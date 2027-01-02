/**
 * The provider confirmed that a retained sandbox no longer exists: its resume
 * reply named no provider lease and marked the lease expired. Resume never
 * acquires a replacement; callers decide what confirmed absence permits.
 */
export class RetainedSandboxAbsentError extends Error {
  /** The reply's workspace-sentinel result, when the provider reported a failed one. */
  readonly workspaceSentinel: string | null;

  constructor(workspaceSentinel?: string | null) {
    super("The provider confirmed the retained sandbox no longer exists. No replacement was acquired.");
    this.name = "RetainedSandboxAbsentError";
    this.workspaceSentinel = workspaceSentinel ?? null;
  }
}

/** A resume reply that confirms the sandbox is gone, as sandbox providers report it. */
export function resumeReplyConfirmsAbsence(reply: unknown): boolean {
  if (!reply || typeof reply !== "object") return false;
  const value = reply as { providerLeaseId?: unknown; metadata?: unknown };
  const metadata = value.metadata && typeof value.metadata === "object" ? value.metadata as Record<string, unknown> : {};
  return (value.providerLeaseId === null || value.providerLeaseId === undefined) && metadata.expired === true;
}

/**
 * The workspace-sentinel result a resume reply reported, unless it matched.
 * A failed sentinel means the provider found a sandbox whose workspace could
 * not be confirmed as the recorded one: that is an identity mismatch, not a
 * confirmed absence, and the sandbox may still exist and run.
 */
export function resumeReplyFailedSentinel(metadata: unknown): string | null {
  const sentinel = metadata && typeof metadata === "object"
    ? (metadata as Record<string, unknown>).workspaceSentinel : null;
  const result = sentinel && typeof sentinel === "object"
    ? (sentinel as Record<string, unknown>).result : null;
  return typeof result === "string" && result !== "matched" ? result : null;
}

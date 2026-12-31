import type { NativeSession } from "../../vendor/paperclip-runner/index.js";

/**
 * Warm sessions that are moving to their next run. The move ends with a new
 * connection of the runner to this server. A server that stops in between
 * leaves an identity change that no later server can adopt.
 */
const attachments = new Map<string, Set<Promise<void>>>();
const trackedSessions = new WeakSet<NativeSession>();
let closedForShutdown = false;

export const NATIVE_ATTACHMENT_SHUTDOWN_WAIT_MS = 8_000;

export function trackNativeRunAttachments(session: NativeSession, options: { needsServerListener: boolean; refused: () => Error }): void {
  if (!session.attachRun || trackedSessions.has(session)) return;
  trackedSessions.add(session);
  const attachRun = session.attachRun.bind(session);
  session.attachRun = async input => {
    if (closedForShutdown && options.needsServerListener) throw options.refused();
    const attachment = attachRun(input);
    const { runId } = input.identity;
    const running = attachments.get(runId) ?? new Set();
    attachments.set(runId, running.add(attachment));
    try { await attachment; } finally {
      running.delete(attachment);
      if (running.size === 0) attachments.delete(runId);
    }
  };
}

/** Waits, for at most `timeoutMs`, until no attachment of the run (or of any run) is in progress. */
export async function settleNativeRunAttachments(timeoutMs: number, runId?: string): Promise<boolean> {
  const pending = () => runId === undefined ? [...attachments.values()].flatMap(running => [...running]) : [...attachments.get(runId) ?? []];
  if (pending().length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => { expired = true; resolve(); }, timeoutMs);
  });
  try {
    while (!expired && pending().length > 0) await Promise.race([Promise.allSettled(pending()), deadline]);
  } finally { clearTimeout(timer); }
  return pending().length === 0;
}

/** Call before the HTTP listener closes: a local runner cannot reconnect after that. */
export async function closeNativeRunAttachmentsForShutdown(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // An attachment can start between the end of a wait and this check. Close
  // only in the same step that sees none, so none is left without the listener.
  while (await settleNativeRunAttachments(Math.max(0, deadline - Date.now())) && attachments.size > 0);
  closedForShutdown = true;
  return attachments.size === 0;
}

export function resetNativeRunAttachmentsForTests(): void {
  attachments.clear();
  closedForShutdown = false;
}

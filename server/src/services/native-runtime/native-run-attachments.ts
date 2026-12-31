import type { NativeSession } from "../../vendor/paperclip-runner/index.js";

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

export async function closeNativeRunAttachmentsForShutdown(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (await settleNativeRunAttachments(Math.max(0, deadline - Date.now())) && attachments.size > 0);
  closedForShutdown = true;
  return attachments.size === 0;
}

export function resetNativeRunAttachmentsForTests(): void {
  attachments.clear();
  closedForShutdown = false;
}

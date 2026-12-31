import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeSession } from "../../vendor/paperclip-runner/index.js";
import { closeNativeRunAttachmentsForShutdown, resetNativeRunAttachmentsForTests, settleNativeRunAttachments,
  trackNativeRunAttachments } from "./native-run-attachments.js";

function warmSession(needsServerListener: boolean) {
  const pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const attachRun = vi.fn(() => new Promise<void>((resolve, reject) => { pending.push({ resolve, reject }); }));
  const session = { attachRun } as unknown as NativeSession;
  const track = () => trackNativeRunAttachments(session, { needsServerListener, refused: () => new Error("server is stopping") });
  track();
  track();
  return { attachRun, pending, attach: (runId: string) => session.attachRun!({ identity: { runId } } as never) };
}

describe("warm run attachments at shutdown", () => {
  afterEach(() => resetNativeRunAttachmentsForTests());

  it("waits for an attachment in progress, whether it succeeds or fails", async () => {
    const first = warmSession(true), second = warmSession(true);
    const attached = first.attach("run-1"), failed = second.attach("run-2").catch((error: Error) => error.message);
    let closed = false;
    const closing = closeNativeRunAttachmentsForShutdown(10_000).finally(() => { closed = true; });
    first.pending[0]!.resolve();
    await attached;
    await new Promise(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    second.pending[0]!.reject(new Error("runner exited"));
    expect(await failed).toBe("runner exited");
    expect(await closing).toBe(true);
    expect(first.attachRun).toHaveBeenCalledTimes(1);
  });

  it("waits only for the named run, and not longer than the limit", async () => {
    const session = warmSession(true);
    const attached = session.attach("run-1");
    expect(await settleNativeRunAttachments(10_000, "run-2")).toBe(true);
    expect(await settleNativeRunAttachments(5, "run-1")).toBe(false);
    session.pending[0]!.resolve();
    await attached;
    expect(await settleNativeRunAttachments(5, "run-1")).toBe(true);
  });

  it("starts no attachment that needs the closed listener, but still starts a remote one", async () => {
    await closeNativeRunAttachmentsForShutdown(10_000);
    const local = warmSession(true), remote = warmSession(false);
    await expect(local.attach("run-1")).rejects.toThrow("server is stopping");
    expect(local.attachRun).not.toHaveBeenCalled();
    const attached = remote.attach("run-2");
    remote.pending[0]!.resolve();
    await expect(attached).resolves.toBeUndefined();
  });
});

import { removeNativeHarnessBackup } from "./native-harness-backup-cleanup.js";

/** The whole remote provider checkpoint of one close must finish within this time. */
export const NATIVE_HARNESS_BACKUP_DEADLINE_MS = 15 * 60_000;

export class NativeHarnessBackupDeadlineExceeded extends Error {
  constructor() {
    super("native_harness_backup_deadline_exceeded");
    this.name = "NativeHarnessBackupDeadlineExceeded";
  }
}

/**
 * Runs one checkpoint step under the close's deadline. A step cannot be
 * cancelled, so past the deadline it is abandoned: the close fails at once,
 * and the step removes its pending copy when it settles.
 */
export async function withinNativeHarnessBackupDeadline<T>(
  deadline: AbortSignal,
  step: () => Promise<T>,
  pendingRoot?: string,
): Promise<T> {
  if (deadline.aborted) throw new NativeHarnessBackupDeadlineExceeded();
  const running = step();
  let expire!: () => void;
  const expired = new Promise<never>((_, reject) => {
    expire = () => reject(new NativeHarnessBackupDeadlineExceeded());
  });
  deadline.addEventListener("abort", expire, { once: true });
  try {
    return await Promise.race([running, expired]);
  } catch (error) {
    if (error instanceof NativeHarnessBackupDeadlineExceeded && pendingRoot) {
      void running.then(() => undefined, () => undefined)
        .then(() => removeNativeHarnessBackup(pendingRoot))
        .catch(() => undefined);
    }
    throw error;
  } finally {
    deadline.removeEventListener("abort", expire);
  }
}

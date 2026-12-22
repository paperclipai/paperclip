export const NATIVE_HARNESS_RESTORE_PHASES = [
  "lookup", "download", "decrypt", "unpack", "provider_artifacts", "copy", "publish",
] as const;
export const NATIVE_HARNESS_RESTORE_LIMIT_CODES = [
  "native_harness_storage_restore_deadline_exceeded", "native_harness_storage_download_stalled",
] as const;

export type NativeHarnessRestorePhase = typeof NATIVE_HARNESS_RESTORE_PHASES[number];
export type NativeHarnessRestoreProgress = {
  phase: NativeHarnessRestorePhase;
  receivedBytes: number;
  byteSize: number | null;
};
export type NativeHarnessRestoreDiagnostic = NativeHarnessRestoreProgress & {
  limit: typeof NATIVE_HARNESS_RESTORE_LIMIT_CODES[number];
};

const phases: ReadonlySet<string> = new Set(NATIVE_HARNESS_RESTORE_PHASES);
const limits: ReadonlySet<string> = new Set(NATIVE_HARNESS_RESTORE_LIMIT_CODES);

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function attachNativeHarnessRestoreProgress(error: unknown, progress: NativeHarnessRestoreProgress): void {
  if (!(error instanceof Error) || !limits.has(error.message)) return;
  Object.assign(error, { nativeHarnessRestore: { ...progress } });
}

export function readNativeHarnessRestoreError(error: unknown): NativeHarnessRestoreDiagnostic | null {
  let candidate = error;
  for (let depth = 0; depth < 4 && candidate && typeof candidate === "object"; depth++) {
    try {
      const record = candidate as Record<string, unknown>;
      if (typeof record.message === "string" && limits.has(record.message) && record.nativeHarnessRestore) {
        const progress = record.nativeHarnessRestore as Record<string, unknown>;
        const receivedBytes = count(progress.receivedBytes);
        if (typeof progress.phase !== "string" || !phases.has(progress.phase) || receivedBytes === null) return null;
        return {
          limit: record.message as NativeHarnessRestoreDiagnostic["limit"],
          phase: progress.phase as NativeHarnessRestorePhase,
          receivedBytes,
          byteSize: count(progress.byteSize),
        };
      }
      candidate = record.cause;
    } catch {
      return null;
    }
  }
  return null;
}

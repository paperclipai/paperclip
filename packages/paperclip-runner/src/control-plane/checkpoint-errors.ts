export type NativeRunnerCheckpointErrorCode =
  | "native_runner_checkpoint_owner_lost"
  | "native_runner_checkpoint_retired"
  | "native_runner_checkpoint_binding_mismatch";

const CHECKPOINT_OWNERSHIP_LOSS_CODES: ReadonlySet<string> = new Set<NativeRunnerCheckpointErrorCode>([
  "native_runner_checkpoint_owner_lost",
  "native_runner_checkpoint_retired",
]);

export function nativeRunnerCheckpointError(
  code: NativeRunnerCheckpointErrorCode,
): Error & { code: NativeRunnerCheckpointErrorCode } {
  return Object.assign(new Error(code), { code });
}

export function isNativeRunnerCheckpointOwnershipLossCode(code: string): boolean {
  return CHECKPOINT_OWNERSHIP_LOSS_CODES.has(code);
}

import { createSshCommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/ssh";
import { MAX_REMOTE_DELIVERABLE_BYTES } from "./remote-deliverable-file.js";

/**
 * Compute stdout `maxBufferBytes` for a base64-encoded payload, including the
 * newlines added by standard 76-column `base64` line wrapping.
 */
export function nativeSshBase64MaxBufferBytes(rawMaxBytes: number): number {
  const encodedBytes = 4 * Math.ceil(rawMaxBytes / 3);
  const newlineBytes = Math.ceil(encodedBytes / 76) + 1;
  return encodedBytes + newlineBytes;
}

/** The command transport used by a native session on an operator-bound SSH host. */
export function createNativeSshCommandRunner(
  input: Pick<
    Parameters<typeof createSshCommandManagedRuntimeRunner>[0],
    "spec" | "defaultCwd" | "maxBufferBytes"
  >,
) {
  return createSshCommandManagedRuntimeRunner({
    ...input,
    // The verified reader returns base64. Bound the command output to one
    // maximum-size encoded file; the adapter's 1 MiB default truncates it.
    maxBufferBytes:
      input.maxBufferBytes ?? 4 * Math.ceil(MAX_REMOTE_DELIVERABLE_BYTES / 3),
  });
}

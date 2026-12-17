import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix, resolve } from "node:path";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";

/**
 * Without lease reuse, a run restores its saved session into its own new
 * sandbox. A restart before or during that restore hands the same run that
 * sandbox back as resumed, so the restore is still due. Only the same run's
 * bootstrap claim proves it.
 */
export function interruptedStartCanAwaitRestore(input: {
  acquisitionOutcome: "created" | "resumed" | "replacement" | null;
  restartClaim: { kind: string; runId: string } | null | undefined;
  runId: string;
  reusableLeaseConfigured: boolean | null | undefined;
}): boolean {
  return input.acquisitionOutcome === "resumed" && input.reusableLeaseConfigured === false
    && input.restartClaim?.kind === "bootstrap_incomplete" && input.restartClaim.runId === input.runId;
}

/**
 * Reads what a cut-off restore left in the sandbox: nothing, or only runner
 * files that are the backup's own. Returns null when anything else is there.
 * The runner directory is restored first, so half a restore can look complete.
 */
export async function readInterruptedRestore(input: {
  runner: Pick<CommandManagedRuntimeRunner, "execute">;
  remoteRuntimeRoot: string;
  remoteSessionRoot: string;
  remoteStateDirectory: string;
  backupRoot: string;
}): Promise<"absent" | "partial_backup" | null> {
  // `set -e` ignores a failed check before the last `&&`, so each group exits by itself.
  // Prints "absent", or the size, digest and path of each runner file. The
  // child launcher creates the diagnostics directory before its marker.
  const probe = await input.runner.execute({
    command: "sh",
    args: ["-c",
      'set -eu; test -d "$1" && test ! -L "$1" && test -r "$1" && test -x "$1" || exit 1; '
      + 'parent=$(dirname -- "$2"); if test -e "$parent" || test -L "$parent"; then test -d "$parent" && test ! -L "$parent" || exit 1; fi; '
      + 'if test ! -e "$2" && test ! -L "$2"; then echo absent; exit 0; fi; '
      + 'test -d "$2" && test ! -L "$2" || exit 1; for path in "$2/authority-epochs" "$2/diagnostics"; do if test -e "$path" || test -L "$path"; then exit 1; fi; done; '
      + 'find "$2" \\( -name runner-state.json -o -name runner-process.identity \\) -exec sh -c \'set -eu; for file do test -f "$file" && test ! -L "$file" || exit 1; '
      + 'size=$(wc -c < "$file" | tr -d " "); if command -v sha256sum >/dev/null 2>&1; then digest=$(sha256sum < "$file"); else digest=$(shasum -a 256 < "$file"); fi; '
      + 'printf "%s %s %s\\n" "$size" "${digest%% *}" "$file"; done\' sh {} +; echo present',
      "paperclip-runner-interrupted-restore", input.remoteRuntimeRoot, input.remoteSessionRoot],
    bypassSession: true,
    timeoutMs: 10_000,
  }).catch(() => null);
  if (probe?.exitCode !== 0 || probe.timedOut) return null;
  const lines = probe.stdout.trim().split("\n");
  if (lines.length === 1 && lines[0] === "absent") return "absent";
  if (lines.pop() !== "present") return null;
  for (const line of lines) {
    const [size, digest, path] = /^(\d+) ([0-9a-f]{64}) (.+)$/.exec(line)?.slice(1) ?? [];
    const name = path && posix.dirname(path) === input.remoteStateDirectory ? posix.basename(path) : null;
    const saved = name ? await readFile(resolve(input.backupRoot, "runner", name)).catch(() => null) : null;
    // A copy that stopped midway holds the first part of the saved file.
    if (!saved || Number(size) > saved.length
      || createHash("sha256").update(saved.subarray(0, Number(size))).digest("hex") !== digest) return null;
  }
  return "partial_backup";
}

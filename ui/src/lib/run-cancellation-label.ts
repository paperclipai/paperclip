export function runCancellationLabel(input: { grokWork?: boolean; duetWork?: boolean; isFailed: boolean; isPending: boolean }): string {
  if (input.grokWork) return input.isPending ? "Stopping Paperclip work…" : "Stop Paperclip work";
  if (input.isFailed || input.duetWork) return input.isPending ? "Stopping…" : "Stop";
  return input.isPending ? "Cancelling…" : "Cancel";
}

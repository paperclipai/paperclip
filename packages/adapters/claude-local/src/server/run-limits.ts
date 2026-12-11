export const DEFAULT_CLAUDE_MAX_RUN_TIMEOUT_SEC = 90 * 60;

export function resolveClaudeRunTimeoutSec(timeoutSec: number): number {
  return Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec : DEFAULT_CLAUDE_MAX_RUN_TIMEOUT_SEC;
}

export function signalClaudeChild(
  target: { pid: number | null; processGroupId: number | null },
  signal: NodeJS.Signals,
): boolean {
  if (process.platform !== "win32" && target.processGroupId && target.processGroupId > 0) {
    try {
      process.kill(-target.processGroupId, signal);
      return true;
    } catch {
    }
  }
  if (target.pid && target.pid > 0) {
    try {
      process.kill(target.pid, signal);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

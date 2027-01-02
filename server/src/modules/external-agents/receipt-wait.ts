import type { ExternalProviderOperation } from "../../vendor/paperclip-runner/index.js";

export const RECEIPT_RECOVERY_INTERVAL_MS = 2_000;
export const CONNECTED_RECEIPT_WAIT_MS = 12_000;
const DEFAULT_RECEIPT_WAIT_MS = 1_500;
const REMOTE_RECEIPT_WAIT_MS = RECEIPT_RECOVERY_INTERVAL_MS + 500;

type ReceiptWait = Readonly<{
  windowMs: number;
  observeSignals: boolean;
  stopOnDisconnect: boolean;
  finalRead: boolean;
  intervalMs: (elapsedMs: number, attempt: number) => number;
}>;

const standard: ReceiptWait = {
  windowMs: DEFAULT_RECEIPT_WAIT_MS,
  observeSignals: false,
  stopOnDisconnect: false,
  finalRead: false,
  intervalMs: () => 50,
};
const connected: ReceiptWait = {
  windowMs: CONNECTED_RECEIPT_WAIT_MS,
  observeSignals: true,
  stopOnDisconnect: true,
  finalRead: true,
  intervalMs: elapsed => elapsed >= 400 ? 550 : 50,
};
const localMuse: ReceiptWait = { ...standard, observeSignals: true, intervalMs: () => 250 };
const remote: ReceiptWait = {
  ...standard,
  windowMs: REMOTE_RECEIPT_WAIT_MS,
  intervalMs: (_, attempt) => Math.min(50 * 2 ** attempt, 250),
};
const remoteDotReply: ReceiptWait = { ...remote, finalRead: true };

export function receiptWaitPolicy(input: {
  provider: "muse" | "openai_dot" | "grok_bot" | "claude_duet" | null | undefined;
  action: ExternalProviderOperation["action"];
  controller: "connected" | "disconnected" | "remote";
  waitForDotReply?: boolean;
  deadline?: number;
}): ReceiptWait {
  const { provider, controller, action } = input;
  if (provider === "muse") return controller === "remote" ? remote : localMuse;
  if (provider === "openai_dot" && input.waitForDotReply) {
    if (controller === "remote") return remoteDotReply;
    return controller === "connected" ? connected : standard;
  }
  if (provider === "grok_bot" && controller === "connected" &&
      (action === "accept" || action === "tool" || (action === "finish" && input.deadline !== undefined))) {
    return connected;
  }
  return standard;
}

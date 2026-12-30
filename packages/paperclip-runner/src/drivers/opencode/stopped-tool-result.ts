import { randomBytes } from "node:crypto";

export const OPEN_CODE_STOP_RECEIPT = "paperclip.stopReceipt";

export type OpenCodeToolStop =
  | { source: "dispatch"; receipt?: string }
  | { source: "provider"; receipt: string };

export class OpenCodeFailedToolResult {
  constructor(readonly content: unknown) {}
}

export class OpenCodeStoppedToolResult {
  readonly receipt = randomBytes(16).toString("hex");
  constructor(readonly content: unknown) {}
}

export class OpenCodeStoppedToolError extends Error {
  override name = "OpenCodeStoppedToolError";
}

export function isOpenCodeStoppedToolReply(reply: Record<string, unknown>): boolean {
  return reply.success === false && reply.outcome === "cancelled";
}

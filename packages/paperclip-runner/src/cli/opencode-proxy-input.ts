export { enqueueSerialInput as enqueueOpenCodeProxyInput } from "./serial-input-queue.js";

import { PRP_BLOCK_TOOL_NAME, PRP_COMPLETION_TOOL_NAME } from "../contracts/completion-result.js";
import type { OpenCodeCompletionFeedback } from "../drivers/opencode/opencode-server-driver.js";
import { isOpenCodeStoppedToolReply, OpenCodeStoppedToolError } from "../drivers/opencode/stopped-tool-result.js";

/**
 * The Runner ends the whole session when a provider calls a tool that the
 * controller did not authorize. So offer the completion tools only when the
 * controller's catalog has them. An account test runs with an empty catalog.
 */
export function openCodeProxyOffersCompletionTools(declared: unknown): boolean {
  return !Array.isArray(declared) || declared.some(tool =>
    tool?.name === PRP_COMPLETION_TOOL_NAME || tool?.name === PRP_BLOCK_TOOL_NAME);
}

/** Preserve the exact call binding and the controller's acceptance/rejection. */
export function openCodeProxyCompletionFeedback(
  request: (method: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
): OpenCodeCompletionFeedback {
  return async (result, { signal, ...call }) => {
    // The signal withdraws a still-queued request; it is never sent as data.
    const response = await request("item/tool/call", { ...call, arguments: result }, signal);
    if (!response || typeof response !== "object" || Array.isArray(response))
      throw new Error("Completion controller returned an invalid response");
    const value = response as Record<string, unknown>;
    const items = Array.isArray(value.contentItems) ? value.contentItems : [];
    const feedback = items.flatMap(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const entry = item as Record<string, unknown>;
      return entry.type === "inputText" && typeof entry.text === "string" ? [entry.text] : [];
    }).join("\n");
    if (isOpenCodeStoppedToolReply(value))
      throw new OpenCodeStoppedToolError(feedback || "Completion report rejected by the controller");
    if (value.success === false) throw new Error(feedback || "Completion report rejected by the controller");
    if (value.success !== true || !feedback.trim())
      throw new Error("Completion controller omitted accepted feedback");
    return feedback;
  };
}

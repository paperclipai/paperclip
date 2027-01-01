import { createHash } from "node:crypto";
import { z } from "zod";
import { externalOperationDigest } from "../../vendor/paperclip-runner/index.js";
import { directChatReplyReportSchema } from "./direct-chat-reply.js";

export const dotShortReply = {
  name: "paperclip_dot_accept_and_reply",
  description: "Explicitly accept an offered compact operator chat and save a short text answer to that chat. " +
    "Only when the message needs no tools, approval, files or other action. Use its exact completion contract. " +
    "Send the completed paperclip_finish report, a stable reportRequestId and a different finish requestId. " +
    "On a lost response retry identically. For pending check paperclip_dot_operation_status with the returned ID. " +
    "For feedback_required use paperclip_dot_finish with the same IDs, revised report and feedbackReceipts.",
  schema: z.object({
    assignmentId: z.uuid(), requestId: z.uuid(), reportRequestId: z.uuid(),
    report: directChatReplyReportSchema.refine(report => Buffer.byteLength(report.arguments.summary) <= 8192 &&
      report.arguments.completionClaim.criteria.length > 0, "Use separate acceptance for work outside the short reply contract."),
  }).strict(),
};

export function dotReplyAcceptanceId(input: z.infer<typeof dotShortReply.schema>) {
  const bytes = createHash("sha256").update(JSON.stringify([
    "dot-short-reply-v1", input.assignmentId.toLowerCase(), input.requestId.toLowerCase(),
    input.reportRequestId.toLowerCase(), externalOperationDigest("tool", input.report),
  ])).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

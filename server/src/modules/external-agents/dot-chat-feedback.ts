import { createHash } from "node:crypto";
import { redactSensitiveText } from "../../redaction.js";
import type { unreadExternalChatFeedback } from "../../services/dot-assignment-follow-up.js";
import { redactPaperclipSemanticValue } from "../../vendor/paperclip-runner/index.js";

type Feedback = Awaited<ReturnType<typeof unreadExternalChatFeedback>>[number];
const inlineLimit = 8;
const inlineBytes = 8 * 1024;

export const dotFeedbackReceiptLimit = 50;

export function dotFeedbackReceipt(assignmentId: string, { id, body, updatedAt }: Feedback) {
  return createHash("sha256").update(JSON.stringify(["dot-feedback-v1", assignmentId, id, body, updatedAt.toISOString()])).digest("base64url");
}

export function dotFeedbackComment(assignmentId: string, feedback: Feedback, maxBytes: number) {
  const { id, body, updatedAt, plainText } = feedback;
  if (!plainText || Buffer.byteLength(body) > maxBytes ||
    redactSensitiveText(body) !== body || redactPaperclipSemanticValue(body) !== body) return null;
  return { id, body, updatedAt: updatedAt.toISOString(), receipt: dotFeedbackReceipt(assignmentId, feedback) };
}

export function dotFeedbackRequired(assignmentId: string, feedback: Feedback[]) {
  const comments = feedback.length <= inlineLimit
    ? feedback.map(comment => dotFeedbackComment(assignmentId, comment, 4 * 1024)) : [];
  if (comments.length && comments.every(comment => comment !== null) && Buffer.byteLength(JSON.stringify(comments)) <= inlineBytes) {
    return { status: "feedback_required", comments,
      message: "Incorporate these corrections, then retry the same report request with their receipts in feedbackReceipts. No history read is needed." };
  }
  return { status: "feedback_required", commentIds: feedback.slice(0, dotFeedbackReceiptLimit).map(comment => comment.id),
    message: "Use paperclip_dot_read_feedback for the listed comments, then retry the same report with their receipts. If exact feedback is unavailable, keep it unread and use the standard follow-up workflow." };
}

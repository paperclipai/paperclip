import { createHash } from "node:crypto";
import { redactSensitiveText } from "../../redaction.js";
import type { unreadExternalChatFeedback } from "../../services/dot-assignment-follow-up.js";
import { redactPaperclipSemanticValue } from "../../vendor/paperclip-runner/index.js";

type Feedback = Awaited<ReturnType<typeof unreadExternalChatFeedback>>[number];
const inlineLimit = 8;
const inlineBytes = 8 * 1024;
const singleReadBytes = 16 * 1024;
const pageCodeUnits = 2_000;
const maxReadableBytes = 128 * 1024;

export const dotFeedbackReceiptLimit = 50;
export const dotFeedbackCursorPattern = /^[1-9]\d{0,5}\.[A-Za-z0-9_-]{43}$/;
export const dotFeedbackDeferredMessage = "Paperclip will preserve these corrections for the next assignment and withhold the current reply. Submit the normal report and finish this assignment.";

export function dotFeedbackReceipt(assignmentId: string, { id, body, updatedAt }: Feedback) {
  return createHash("sha256").update(JSON.stringify(["dot-feedback-v1", assignmentId, id, body, updatedAt.toISOString()])).digest("base64url");
}

function canReadDotFeedback({ body, plainText }: Feedback) {
  return plainText && Buffer.byteLength(body) <= maxReadableBytes &&
    redactSensitiveText(body) === body && redactPaperclipSemanticValue(body) === body;
}

export function dotFeedbackNeedsNextTurn(feedback: Feedback[]) {
  return feedback.length > dotFeedbackReceiptLimit || feedback.some(comment => !canReadDotFeedback(comment));
}

function dotFeedbackCursor(receipt: string, offset: number) {
  const digest = createHash("sha256").update(`dot-feedback-page-v1:${receipt}:${offset}`).digest("base64url");
  return `${offset}.${digest}`;
}

export function readDotFeedbackPage(assignmentId: string, feedback: Feedback, cursor?: string) {
  if (!canReadDotFeedback(feedback)) return null;
  const { id, body, updatedAt } = feedback;
  const receipt = dotFeedbackReceipt(assignmentId, feedback);
  if (Buffer.byteLength(body) <= singleReadBytes) {
    return cursor ? null : { comment: { id, body, updatedAt: updatedAt.toISOString(), receipt } };
  }
  const offset = cursor ? Number(cursor.split(".")[0]) : 0;
  if (cursor && (offset >= body.length || dotFeedbackCursor(receipt, offset) !== cursor)) return null;
  let end = Math.min(offset + pageCodeUnits, body.length);
  const last = body.charCodeAt(end - 1);
  if (end < body.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
  const complete = end === body.length;
  return {
    comment: { id, body: body.slice(offset, end), updatedAt: updatedAt.toISOString(), offset, ...(complete ? { receipt } : {}) },
    nextCursor: complete ? null : dotFeedbackCursor(receipt, end),
  };
}

export function dotFeedbackRequired(assignmentId: string, feedback: Feedback[], provider = "openai_dot") {
  const comments = feedback.length <= inlineLimit
    && feedback.every(comment => Buffer.byteLength(comment.body) <= 4 * 1024 && canReadDotFeedback(comment))
    ? feedback.map(comment => ({ id: comment.id, body: comment.body, updatedAt: comment.updatedAt.toISOString(),
      receipt: dotFeedbackReceipt(assignmentId, comment) })) : [];
  if (comments.length && Buffer.byteLength(JSON.stringify(comments)) <= inlineBytes) {
    return { status: "feedback_required", comments, message: "Incorporate these corrections, then retry the same report request with their receipts in feedbackReceipts. No history read is needed." };
  }
  return { status: "feedback_required", commentIds: feedback.slice(0, dotFeedbackReceiptLimit).map(comment => comment.id),
    message: `Use ${provider === "claude_duet" ? "paperclip_duet" : "paperclip_dot"}_read_feedback for the listed comments. Follow each nextCursor until you receive the final receipt. Incorporate each complete correction, then retry the same report with their receipts.` };
}

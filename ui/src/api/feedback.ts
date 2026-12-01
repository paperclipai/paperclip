import { api } from "./client";

export interface FeedbackAttachmentInput {
  name: string;
  contentType: string;
  dataBase64: string;
}

export interface FeedbackInput {
  body: string;
  pageUrl: string;
  pageTitle?: string;
  userAgent?: string;
  viewport?: string;
  attachments: FeedbackAttachmentInput[];
}

export type FeedbackResult =
  | { status: "filed"; id: string; identifier: string; url: string }
  | { status: "saved"; id: string; message: string };

export const feedbackApi = {
  send: (input: FeedbackInput) => api.post<FeedbackResult>("/feedback", input),
};

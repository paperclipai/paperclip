import type {
  ChatShare,
  ChatShareRecipientCheck,
  CheckChatShareRecipientsInput,
  CreateChatShareInput,
  ReceivedChatShare,
  ReceivedChatSharesPage,
  SentChatSharesPage,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export const chatSharesApi = {
  checkRecipients: (companyId: string, input: CheckChatShareRecipientsInput) =>
    api.post<ChatShareRecipientCheck>(`/companies/${companyId}/chat-shares/check-recipients`, input),
  create: (companyId: string, input: CreateChatShareInput) =>
    api.post<ChatShare>(`/companies/${companyId}/chat-shares`, input),
  /** One page of received shares, newest first. Pass the previous page's `nextBefore` for the next one. */
  listReceivedPage: (companyId: string, before?: string | null, options?: RequestOptions) =>
    api.get<ReceivedChatSharesPage>(
      `/companies/${companyId}/chat-shares/received${before ? `?before=${encodeURIComponent(before)}` : ""}`,
      options,
    ),
  /** One page of the shares the caller sent, newest first. */
  listSentPage: (companyId: string, before?: string | null, options?: RequestOptions) =>
    api.get<SentChatSharesPage>(
      `/companies/${companyId}/chat-shares/sent${before ? `?before=${encodeURIComponent(before)}` : ""}`,
      options,
    ),
  markUnread: (companyId: string, shareId: string) =>
    api.delete<{ readAt: null }>(`/companies/${companyId}/chat-shares/${shareId}/read`),
  get: (companyId: string, shareId: string, options?: RequestOptions) =>
    api.get<ReceivedChatShare>(`/companies/${companyId}/chat-shares/${shareId}`, options),
  markRead: (companyId: string, shareId: string) =>
    api.post<{ readAt: string }>(`/companies/${companyId}/chat-shares/${shareId}/read`, {}),
};

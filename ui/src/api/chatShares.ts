import type {
  ChatShare,
  ChatShareRecipientCheck,
  CheckChatShareRecipientsInput,
  CreateChatShareInput,
  ReceivedChatShare,
} from "@paperclipai/shared";
import { api } from "./client";

export const chatSharesApi = {
  checkRecipients: (companyId: string, input: CheckChatShareRecipientsInput) =>
    api.post<ChatShareRecipientCheck>(`/companies/${companyId}/chat-shares/check-recipients`, input),
  create: (companyId: string, input: CreateChatShareInput) =>
    api.post<ChatShare>(`/companies/${companyId}/chat-shares`, input),
  listReceived: (companyId: string) => api.get<ReceivedChatShare[]>(`/companies/${companyId}/chat-shares/received`),
  get: (companyId: string, shareId: string) => api.get<ReceivedChatShare>(`/companies/${companyId}/chat-shares/${shareId}`),
  markRead: (companyId: string, shareId: string) =>
    api.post<{ readAt: string }>(`/companies/${companyId}/chat-shares/${shareId}/read`, {}),
};

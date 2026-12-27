import type {
  ChatShare,
  ChatShareRecipientCheck,
  CheckChatShareRecipientsInput,
  CreateChatShareInput,
  ReceivedChatShare,
  ReceivedChatShareSummary,
  ReceivedChatSharesPage,
} from "@paperclipai/shared";
import { api } from "./client";

const RECEIVED_MAX_PAGES = 20;

export const chatSharesApi = {
  checkRecipients: (companyId: string, input: CheckChatShareRecipientsInput) =>
    api.post<ChatShareRecipientCheck>(`/companies/${companyId}/chat-shares/check-recipients`, input),
  create: (companyId: string, input: CreateChatShareInput) =>
    api.post<ChatShare>(`/companies/${companyId}/chat-shares`, input),
  listReceivedPage: (companyId: string, before?: string | null) =>
    api.get<ReceivedChatSharesPage>(
      `/companies/${companyId}/chat-shares/received${before ? `?before=${encodeURIComponent(before)}` : ""}`,
    ),
  /**
   * Every received share, newest first. The server pages the list, so this
   * follows the cursor until it runs out; the rows carry no shared content.
   */
  listReceived: async (companyId: string): Promise<ReceivedChatShareSummary[]> => {
    const byId = new Map<string, ReceivedChatShareSummary>();
    let before: string | null = null;
    for (let page = 0; page < RECEIVED_MAX_PAGES; page += 1) {
      const result: ReceivedChatSharesPage = await chatSharesApi.listReceivedPage(companyId, before);
      for (const share of result.shares) if (!byId.has(share.id)) byId.set(share.id, share);
      if (!result.nextBefore || result.nextBefore === before) break;
      before = result.nextBefore;
    }
    return [...byId.values()];
  },
  get: (companyId: string, shareId: string) => api.get<ReceivedChatShare>(`/companies/${companyId}/chat-shares/${shareId}`),
  markRead: (companyId: string, shareId: string) =>
    api.post<{ readAt: string }>(`/companies/${companyId}/chat-shares/${shareId}/read`, {}),
};

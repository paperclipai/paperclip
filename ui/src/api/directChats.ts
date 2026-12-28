import type { DirectChatMessage, DirectChatSummary, DirectChatThread, SendDirectChatMessageInput } from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

const base = (companyId: string) => `/companies/${companyId}/direct-chats`;
const withPerson = (companyId: string, userId: string) => `${base(companyId)}/${encodeURIComponent(userId)}`;

/** Conversations between two people. Part of Chat sharing. */
export const directChatsApi = {
  list: (companyId: string) => api.get<DirectChatSummary[]>(base(companyId)),
  /** One page of the conversation with a person, oldest first. Pass the previous page's `nextBefore` for older messages. */
  getThread: (companyId: string, userId: string, before?: string | null, options?: RequestOptions) =>
    api.get<DirectChatThread>(`${withPerson(companyId, userId)}${before ? `?before=${encodeURIComponent(before)}` : ""}`, options),
  send: (companyId: string, userId: string, input: SendDirectChatMessageInput) =>
    api.post<DirectChatMessage>(`${withPerson(companyId, userId)}/messages`, input),
  /** Reads the conversation up to `through`, the time of the newest message on screen; up to now without it. */
  markRead: (companyId: string, userId: string, through?: string) =>
    api.post<{ changed: boolean }>(`${withPerson(companyId, userId)}/read`, through ? { through } : {}),
};

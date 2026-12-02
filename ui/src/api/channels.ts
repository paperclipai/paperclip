import type {
  Channel,
  ChannelThread,
  ChannelThreadDetail,
  ChannelThreadsInboxCursor,
  ChannelThreadsInboxPage,
  ChannelTimelineEntry,
  CreateChannel,
  CreateChannelThread,
  PostChannelThreadMessage,
  UpdateChannel,
  UpdateChannelThread,
  UpdateChannelThreadState,
} from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

const enc = encodeURIComponent;

export type ChannelMentionAgent = { id: string; name: string; icon: string | null };

export const channelsApi = {
  list: (companyId: string, options?: RequestOptions) =>
    api.get<Channel[]>(`/companies/${enc(companyId)}/channels`, options),
  get: (channelId: string, options?: RequestOptions) =>
    api.get<Channel>(`/channels/${enc(channelId)}`, options),
  create: (companyId: string, payload: CreateChannel) =>
    api.post<Channel>(`/companies/${enc(companyId)}/channels`, payload),
  update: (channelId: string, payload: UpdateChannel) =>
    api.patch<Channel>(`/channels/${enc(channelId)}`, payload),
  archive: (channelId: string) => api.delete<{ ok: true }>(`/channels/${enc(channelId)}`),
  join: (channelId: string) => api.post<Channel>(`/channels/${enc(channelId)}/join`, {}),
  leave: (channelId: string) => api.post<{ ok: true }>(`/channels/${enc(channelId)}/leave`, {}),
  agents: (channelId: string, options?: RequestOptions) =>
    api.get<ChannelMentionAgent[]>(`/channels/${enc(channelId)}/agents`, options),

  threads: (companyId: string, query: { channelId: string } | { view: "unread" | "saved" }, options?: RequestOptions) => {
    const qs = "channelId" in query ? `channelId=${enc(query.channelId)}` : `view=${query.view}`;
    return api.get<ChannelThread[]>(`/companies/${enc(companyId)}/channel-threads?${qs}`, options);
  },
  threadsInbox: (companyId: string, cursor?: ChannelThreadsInboxCursor, options?: RequestOptions) => {
    const params = new URLSearchParams({ view: "inbox" });
    if (cursor) {
      params.set("before", cursor.before);
      params.set("beforeId", cursor.beforeId);
    }
    return api.get<ChannelThreadsInboxPage>(`/companies/${enc(companyId)}/channel-threads?${params}`, options);
  },
  timeline: (companyId: string, channelId: string, options?: RequestOptions) =>
    api.get<ChannelTimelineEntry[]>(`/companies/${enc(companyId)}/channel-threads?view=timeline&channelId=${enc(channelId)}`, options),
  markAllRead: (companyId: string) =>
    api.post<{ count: number }>(`/companies/${enc(companyId)}/channel-threads/read-all`, {}),
  createThread: (channelId: string, payload: CreateChannelThread) =>
    api.post<ChannelThreadDetail>(`/channels/${enc(channelId)}/threads`, payload),
  thread: (threadId: string, options?: RequestOptions) =>
    api.get<ChannelThreadDetail>(`/channel-threads/${enc(threadId)}`, options),
  updateThread: (threadId: string, payload: UpdateChannelThread) =>
    api.patch<ChannelThreadDetail>(`/channel-threads/${enc(threadId)}`, payload),
  setThreadState: (threadId: string, payload: UpdateChannelThreadState) =>
    api.put<{ ok: true }>(`/channel-threads/${enc(threadId)}/state`, payload),
  postMessage: (threadId: string, payload: PostChannelThreadMessage) =>
    api.post<{ id: string }>(`/channel-threads/${enc(threadId)}/messages`, payload),
};

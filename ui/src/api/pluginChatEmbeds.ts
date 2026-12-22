import type { IssuePluginChatEmbed } from "@paperclipai/shared";
import { api } from "./client";

export const pluginChatEmbedsApi = {
  list: (issueId: string, options?: { signal?: AbortSignal; cache?: RequestCache }) =>
    api.get<IssuePluginChatEmbed[]>(`/issues/${encodeURIComponent(issueId)}/plugin-chat-embeds`, {
      cache: "no-store",
      ...options,
    }),
};

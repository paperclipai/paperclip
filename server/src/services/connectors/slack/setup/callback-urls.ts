import { paperclipCallbackUrl } from "../../../../middleware/base-path.js";

export function slackChatOAuthCallbackUrl(origin: string): string {
  return paperclipCallbackUrl("/api/chat-slack/oauth/callback", origin);
}

export function slackManagedOAuthCallbackUrl(origin: string): string {
  return paperclipCallbackUrl("/api/chat-slack/managed/oauth/callback", origin);
}

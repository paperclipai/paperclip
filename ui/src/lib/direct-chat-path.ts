/** The conversation with a person; `shareId` opens it at that share. */
export function directChatPath(userId: string, shareId?: string): string {
  return `/chats/people/${encodeURIComponent(userId)}${shareId ? `?share=${encodeURIComponent(shareId)}` : ""}`;
}

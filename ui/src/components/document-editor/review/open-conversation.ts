interface OpenConversation {
  threadId: string | null;
  isPanelOpen: boolean;
}

const CLOSED: OpenConversation = { threadId: null, isPanelOpen: false };
const storageKey = (documentRef: string) => `paperclip:document-conversation:${documentRef}`;

export function readOpenConversation(documentRef: string | undefined): OpenConversation {
  if (!documentRef) return CLOSED;
  try {
    return { ...CLOSED, ...JSON.parse(sessionStorage.getItem(storageKey(documentRef)) ?? "{}") };
  } catch {
    return CLOSED;
  }
}

export function storeOpenConversation(documentRef: string | undefined, conversation: OpenConversation) {
  if (!documentRef) return;
  try {
    if (conversation.threadId || conversation.isPanelOpen) sessionStorage.setItem(storageKey(documentRef), JSON.stringify(conversation));
    else sessionStorage.removeItem(storageKey(documentRef));
  } catch {
    return;
  }
}

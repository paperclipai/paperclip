import type {
  AcceptedDocumentSuggestion,
  DocumentAnnotationAnchorSelector,
  DocumentAnnotationCommentReactionName,
  DocumentAnnotationThreadStatus,
  DocumentAnnotationThreadWithComments,
  DocumentSuggestionPatch,
} from "@paperclipai/shared";
import type { AvatarAgent } from "@/components/AgentAvatar";

export type DocumentEditorMode = "editing" | "suggesting" | "viewing";

export interface DocumentAuthor {
  name: string;
  kind: "agent" | "user";
  agent?: AvatarAgent;
  imageUrl?: string | null;
}

export interface AskAgentOption {
  id: string;
  name: string;
  agent: AvatarAgent;
}

export interface AskAgentController {
  agents: readonly AskAgentOption[];
  defaultAgentId: string | null;
  send: (input: { agentId: string; threadId: string; body: string; quote: string | null }) => Promise<void>;
}

export interface DocumentReviewController {
  threads: readonly DocumentAnnotationThreadWithComments[];
  currentUserId: string | null;
  disabledReason?: string | null;
  createComment: (input: {
    selector: DocumentAnnotationAnchorSelector | null;
    body: string;
  }) => Promise<DocumentAnnotationThreadWithComments>;
  reply: (threadId: string, body: string) => Promise<void>;
  setStatus: (threadId: string, status: DocumentAnnotationThreadStatus) => Promise<void>;
  toggleReaction: (
    threadId: string,
    commentId: string,
    reaction: DocumentAnnotationCommentReactionName,
    present: boolean,
  ) => void;
  createSuggestion?: (patch: DocumentSuggestionPatch) => Promise<DocumentAnnotationThreadWithComments>;
  updateSuggestion?: (threadId: string, patch: DocumentSuggestionPatch) => Promise<void>;
  decideSuggestion?: (threadId: string, outcome: "rejected" | "withdrawn") => Promise<void>;
  acceptSuggestions?: (suggestions: AcceptedDocumentSuggestion[], markdown: string) => Promise<boolean>;
  copyThreadLink?: (threadId: string) => void;
  resolveAuthor: (actor: { agentId: string | null; userId: string | null }) => DocumentAuthor;
  askAgent?: AskAgentController;
}

export type ThreadFilter = "open" | "resolved" | "all";

export function threadKind(thread: DocumentAnnotationThreadWithComments): "comment" | "document" | "suggestion" {
  return thread.kind ?? "comment";
}

export function isOwnThread(thread: DocumentAnnotationThreadWithComments, userId: string | null): boolean {
  return userId !== null && thread.createdByUserId === userId;
}

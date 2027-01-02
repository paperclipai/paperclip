import type {
  AcceptedDocumentSuggestion,
  DocumentAnnotationAnchorSelector,
  DocumentAnnotationComment,
  DocumentAnnotationCommentReactionName,
  DocumentAnnotationThreadStatus,
  DocumentAnnotationThreadWithComments,
  DocumentSuggestionPatch,
} from "@paperclipai/shared";
import type { AvatarAgent } from "@/components/AgentAvatar";
import type { AgentRecipient } from "@/components/AgentRecipientPicker";

export type DocumentEditorMode = "editing" | "suggesting" | "viewing";

export interface DocumentAuthor {
  name: string;
  kind: "agent" | "user";
  agent?: AvatarAgent;
  imageUrl?: string | null;
}

export interface AskAgentController {
  agents: readonly AgentRecipient[];
  defaultAgentId: string | null;
  address: (agentId: string, body: string) => string;
  send: (thread: DocumentAnnotationThreadWithComments, comment: DocumentAnnotationComment) => Promise<void>;
  unsentCommentIds: ReadonlySet<string>;
  chatHref: (agentId: string) => string;
}

export interface DocumentReviewController {
  threads: readonly DocumentAnnotationThreadWithComments[];
  currentUserId: string | null;
  disabledReason?: string | null;
  changesOwnThreadsOnly?: boolean;
  createComment: (input: {
    selector: DocumentAnnotationAnchorSelector | null;
    body: string;
    askedAgentId?: string;
  }) => Promise<DocumentAnnotationThreadWithComments>;
  reply: (threadId: string, body: string, askedAgentId?: string) => Promise<DocumentAnnotationComment>;
  refreshDocument?: () => Promise<void>;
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

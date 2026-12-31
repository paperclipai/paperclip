import { useCallback, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  buildAgentMentionHref,
  type Agent,
  type DocumentAnnotationThreadWithComments,
  type DocumentSuggestionPatch,
  type IssueDocument,
  AcceptedDocumentSuggestion,
} from "@paperclipai/shared";
import { documentAnnotationsApi, type DocumentAnnotationTarget } from "@/api/document-annotations";
import { useCopyAnnotationLink } from "@/components/DocumentAnnotationPanel";
import type { DocumentReviewController, EarlierComment } from "@/components/document-editor/review/types";
import { toMinichatPageContextPayload } from "@/components/minichat/types";
import { useOptionalToastActions } from "@/context/ToastContext";
import { useSendToAgentChat } from "@/hooks/useAgentChatNavigation";
import { useDocumentAnnotationMutations } from "@/hooks/useDocumentAnnotationMutations";
import { isAgentTaskTarget, type CompanyUserProfile } from "@/lib/company-members";
import { buildDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { documentAnnotationsQuery } from "@/lib/document-annotations-query";
import { queryKeys } from "@/lib/queryKeys";
import { agentRouteRef } from "@/lib/utils";

const MAX_QUOTE_LENGTH = 600;
const MAX_EARLIER_COMMENTS = 5;

type ReviewAgent = Pick<Agent, "id" | "name"> & Partial<Pick<Agent, "icon" | "appearance">>;

function quoteLines(quote: string): string {
  const text = quote.length > MAX_QUOTE_LENGTH ? `${quote.slice(0, MAX_QUOTE_LENGTH).trimEnd()}…` : quote;
  return text.split("\n").map((line) => `> ${line}`).join("\n");
}

export function buildDocumentMessage({ body, quote, earlier }: {
  body: string;
  quote: string | null;
  earlier: readonly EarlierComment[];
}): string {
  return [
    ...(quote ? [quoteLines(quote)] : []),
    ...earlier.slice(-MAX_EARLIER_COMMENTS).map((comment) => quoteLines(`**${comment.author}:** ${comment.body}`)),
    body,
  ].join("\n\n");
}

export function useIssueDocumentReview({
  companyId,
  issueId,
  taskRef,
  documentKey,
  title,
  getDocument,
  agents,
  agentMap,
  userProfileMap,
  defaultAgentId,
  linkPathname,
  acceptSuggestions,
}: {
  companyId: string;
  issueId: string;
  taskRef: string | null;
  documentKey: string;
  title: string;
  getDocument: () => Pick<IssueDocument, "latestRevisionId" | "latestRevisionNumber">;
  agents: readonly Agent[];
  agentMap?: ReadonlyMap<string, ReviewAgent>;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile>;
  defaultAgentId: string | null;
  linkPathname?: string;
  acceptSuggestions?: (suggestions: AcceptedDocumentSuggestion[], markdown: string) => Promise<boolean>;
}): DocumentReviewController {
  const queryClient = useQueryClient();
  const sendToAgentChat = useSendToAgentChat(companyId);
  const pushToast = useOptionalToastActions()?.pushToast;
  const [lastAgentId, setLastAgentId] = useState<string | null>(null);
  const target = useMemo<DocumentAnnotationTarget>(
    () => ({ kind: "issue", issueId, documentKey }),
    [documentKey, issueId],
  );
  const queryKey = useMemo(
    () => queryKeys.issues.documentAnnotations(issueId, documentKey, "all"),
    [documentKey, issueId],
  );
  const { data: threads } = useQuery(documentAnnotationsQuery(target));
  const { addReply, updateStatus, toggleReaction, currentUser } = useDocumentAnnotationMutations({
    target,
    baseRevisionId: null,
    baseRevisionNumber: 0,
    pendingAnchor: null,
    onFocusThread: () => undefined,
  });
  const copyLink = useCopyAnnotationLink(linkPathname);
  const latest = useRef({ getDocument, acceptSuggestions });
  latest.current = { getDocument, acceptSuggestions };

  const updateThreads = useCallback(
    async (update: (current: DocumentAnnotationThreadWithComments[]) => DocumentAnnotationThreadWithComments[]) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<DocumentAnnotationThreadWithComments[]>(queryKey, (current) => update(current ?? []));
      void queryClient.invalidateQueries({ queryKey });
    },
    [queryClient, queryKey],
  );

  const askableAgents = useMemo(() => agents.filter(isAgentTaskTarget), [agents]);
  const canAccept = Boolean(acceptSuggestions);

  return useMemo<DocumentReviewController>(() => {
    const createThread = async (
      input: Pick<Parameters<typeof documentAnnotationsApi.create>[2], "kind" | "selector" | "suggestion" | "body">,
    ) => {
      const { latestRevisionId, latestRevisionNumber } = latest.current.getDocument();
      if (!latestRevisionId) throw new Error("Save the document first, then try again.");
      const thread = await documentAnnotationsApi.create(issueId, documentKey, {
        baseRevisionId: latestRevisionId,
        baseRevisionNumber: latestRevisionNumber,
        ...input,
      });
      await updateThreads((current) => [...current.filter(({ id }) => id !== thread.id), thread]);
      return thread;
    };
    const updateThread = async (
      threadId: string,
      payload: Parameters<typeof documentAnnotationsApi.updateThreadForTarget>[2],
    ) => {
      const saved = await documentAnnotationsApi.updateThreadForTarget(target, threadId, payload);
      await updateThreads((current) =>
        current.map((thread) => (thread.id === threadId ? { ...saved, comments: thread.comments } : thread)));
    };
    return {
      threads: threads ?? [],
      currentUserId: currentUser.id,
      createComment: ({ selector, body }) =>
        createThread(selector ? { kind: "comment", selector, body } : { kind: "document", body }),
      reply: async (threadId, body) => {
        await addReply.mutateAsync({ threadId, body });
      },
      setStatus: async (threadId, status) => {
        await updateStatus.mutateAsync({ threadId, status });
      },
      toggleReaction: (threadId, commentId, reaction, present) =>
        toggleReaction.mutate({ threadId, commentId, reaction, present }),
      ...(canAccept
        ? {
          createSuggestion: (suggestion: DocumentSuggestionPatch) => createThread({ kind: "suggestion", suggestion }),
          updateSuggestion: (threadId: string, suggestion: DocumentSuggestionPatch) => updateThread(threadId, { suggestion }),
          decideSuggestion: (threadId: string, suggestionOutcome: "rejected" | "withdrawn") =>
            updateThread(threadId, { suggestionOutcome }),
          acceptSuggestions: (suggestions: AcceptedDocumentSuggestion[], markdown: string) =>
            latest.current.acceptSuggestions!(suggestions, markdown),
        }
        : {}),
      copyThreadLink: (threadId) => copyLink(documentKey, threadId),
      resolveAuthor: ({ agentId, userId }) => {
        if (agentId) {
          const agent = agentMap?.get(agentId) ?? agents.find(({ id }) => id === agentId);
          return { name: agent?.name ?? agentId.slice(0, 8), kind: "agent", agent: agent ?? { id: agentId } };
        }
        const profile = userId ? userProfileMap?.get(userId) : undefined;
        const own = userId !== null && userId === currentUser.id;
        return {
          name: profile?.label ?? (own ? currentUser.name : userId === "local-board" ? "Local user" : userId?.slice(0, 8) ?? "System"),
          kind: "user",
          imageUrl: profile?.image ?? (own ? currentUser.image : null),
        };
      },
      ...(askableAgents.length > 0
        ? {
          askAgent: {
            agents: askableAgents.map((agent) => ({
              id: agent.id, name: agent.name, title: agent.title, status: agent.status, avatar: agent,
            })),
            defaultAgentId: askableAgents.some(({ id }) => id === lastAgentId) ? lastAgentId : defaultAgentId,
            address: (agentId, body) => {
              const agent = askableAgents.find(({ id }) => id === agentId);
              return agent ? `[@${agent.name}](${buildAgentMentionHref(agent.id, agent.icon ?? null)}) ${body}` : body;
            },
            send: async ({ agentId, threadId, ...message }) => {
              const agent = askableAgents.find(({ id }) => id === agentId);
              if (!agent) throw new Error("This agent can't take new work.");
              setLastAgentId(agentId);
              const request = {
                agentId,
                body: buildDocumentMessage(message),
                clientRequestId: crypto.randomUUID(),
                pageContext: toMinichatPageContextPayload({
                  kind: "document",
                  kindLabel: "Document",
                  entityTitle: title,
                  entityId: issueId,
                  pageUrl: `${linkPathname ?? window.location.pathname}${buildDocumentAnnotationHash({ documentKey, threadId, commentId: null })}`,
                  params: [
                    ...(taskRef ? [{ label: "Task", value: taskRef, mono: true }] : []),
                    { label: "Document", value: documentKey, mono: true },
                    { label: "Comment thread", value: threadId, mono: true },
                  ],
                }),
              };
              const deliver = async () => {
                try {
                  await sendToAgentChat(request);
                  pushToast?.({
                    tone: "success",
                    title: `Sent to ${agent.name}`,
                    action: { label: "Open chat", href: `/chats/${encodeURIComponent(agentRouteRef(agent))}` },
                  });
                } catch {
                  pushToast?.({
                    tone: "error",
                    title: `Your comment was not sent to ${agent.name}`,
                    body: "The comment is saved on the document.",
                    ttlMs: 15_000,
                    action: { label: "Try again", onClick: () => void deliver() },
                  });
                }
              };
              await deliver();
            },
          },
        }
        : {}),
    };
  }, [
    addReply.mutateAsync,
    agentMap,
    agents,
    askableAgents,
    canAccept,
    copyLink,
    currentUser,
    defaultAgentId,
    documentKey,
    issueId,
    linkPathname,
    lastAgentId,
    pushToast,
    sendToAgentChat,
    target,
    taskRef,
    threads,
    title,
    toggleReaction.mutate,
    updateStatus.mutateAsync,
    updateThreads,
    userProfileMap,
  ]);
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { openQuestions, questionText, threadQuote } from "@/components/document-editor/review/thread-text";
import type { DocumentReviewController } from "@/components/document-editor/review/types";
import { toMinichatPageContextPayload, type MinichatPageContext } from "@/components/minichat/types";
import { useSendToAgentChat } from "@/hooks/useAgentChatNavigation";
import { useDocumentAnnotationMutations } from "@/hooks/useDocumentAnnotationMutations";
import { isAgentTaskTarget, type CompanyUserProfile } from "@/lib/company-members";
import { buildDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { documentAnnotationsQuery, documentAnnotationsQueryKey } from "@/lib/document-annotations-query";
import { agentRouteRef } from "@/lib/utils";

const MAX_QUOTE_LENGTH = 600;
const DOCUMENT_RENDER_MS = 50;
const QUESTION_POLL_MS = 2_500;
const AUTOMATIC_SEND_MS = 10 * 60_000;

type ReviewAgent = Pick<Agent, "id" | "name"> & Partial<Pick<Agent, "icon" | "appearance">>;

function quoteLines(quote: string): string {
  const text = quote.length > MAX_QUOTE_LENGTH ? `${quote.slice(0, MAX_QUOTE_LENGTH).trimEnd()}…` : quote;
  return text.split("\n").map((line) => `> ${line}`).join("\n");
}

export function buildDocumentMessage(body: string, quote: string | null): string {
  const text = questionText(body);
  return quote ? `${quoteLines(quote)}\n\n${text}` : text;
}

export function useDocumentReview({
  companyId,
  target,
  context,
  title,
  getDocument,
  refreshDocument,
  agents,
  agentMap,
  userProfileMap,
  defaultAgentId,
  linkPathname,
  acceptSuggestions,
  canSuggest = Boolean(acceptSuggestions),
  changesOwnThreadsOnly = false,
}: {
  companyId: string;
  target: DocumentAnnotationTarget;
  context: { entityId: string; params: NonNullable<MinichatPageContext["params"]> };
  title: string;
  getDocument: () => Pick<IssueDocument, "latestRevisionId" | "latestRevisionNumber">;
  refreshDocument: () => Promise<void>;
  agents: readonly Agent[];
  agentMap?: ReadonlyMap<string, ReviewAgent>;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile>;
  defaultAgentId: string | null;
  linkPathname?: string;
  canSuggest?: boolean;
  changesOwnThreadsOnly?: boolean;
  acceptSuggestions?: (suggestions: AcceptedDocumentSuggestion[], markdown: string) => Promise<boolean>;
}): DocumentReviewController {
  const queryClient = useQueryClient();
  const sendToAgentChat = useSendToAgentChat(companyId);
  const [lastAgentId, setLastAgentId] = useState<string | null>(null);
  const { documentKey } = target;
  const queryKey = useMemo(() => documentAnnotationsQueryKey(target), [target]);
  const attemptedCommentIds = useRef(new Set<string>());
  const [unsentCommentIds, setUnsentCommentIds] = useState<ReadonlySet<string>>(new Set());
  const { data: threads } = useQuery({
    ...documentAnnotationsQuery(target),
    refetchInterval: ({ state }) =>
      state.data?.some((thread) => openQuestions(thread).some((question) => question.state === "working"))
        ? QUESTION_POLL_MS
        : false,
  });
  const { addReply, updateStatus, toggleReaction, currentUser } = useDocumentAnnotationMutations({
    target,
    baseRevisionId: null,
    baseRevisionNumber: 0,
    pendingAnchor: null,
    onFocusThread: () => undefined,
  });
  const copyLink = useCopyAnnotationLink(linkPathname);
  const latest = useRef({ getDocument, acceptSuggestions, refreshDocument, context });
  latest.current = { getDocument, acceptSuggestions, refreshDocument, context };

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

  const review = useMemo<DocumentReviewController>(() => {
    const createThread = async (
      input: Pick<Parameters<typeof documentAnnotationsApi.createForTarget>[1], "kind" | "selector" | "suggestion" | "body" | "askedAgentId">,
    ) => {
      const { latestRevisionId, latestRevisionNumber } = latest.current.getDocument();
      if (!latestRevisionId) throw new Error("Save the document first, then try again.");
      const thread = await documentAnnotationsApi.createForTarget(target, {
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
      changesOwnThreadsOnly,
      createComment: ({ selector, body, askedAgentId }) =>
        createThread(selector ? { kind: "comment", selector, body, askedAgentId } : { kind: "document", body, askedAgentId }),
      reply: (threadId, body, askedAgentId) => addReply.mutateAsync({ threadId, body, askedAgentId }),
      refreshDocument: async () => {
        await latest.current.refreshDocument();
        await new Promise((resolve) => setTimeout(resolve, DOCUMENT_RENDER_MS));
      },
      setStatus: async (threadId, status) => {
        await updateStatus.mutateAsync({ threadId, status });
      },
      toggleReaction: (threadId, commentId, reaction, present) =>
        toggleReaction.mutate({ threadId, commentId, reaction, present }),
      ...(canSuggest
        ? {
          createSuggestion: (suggestion: DocumentSuggestionPatch) => createThread({ kind: "suggestion", suggestion }),
          updateSuggestion: (threadId: string, suggestion: DocumentSuggestionPatch) => updateThread(threadId, { suggestion }),
          decideSuggestion: (threadId: string, suggestionOutcome: "rejected" | "withdrawn") =>
            updateThread(threadId, { suggestionOutcome }),
        }
        : {}),
      ...(canAccept
        ? {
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
            unsentCommentIds,
            chatHref: (agentId) => {
              const agent = askableAgents.find(({ id }) => id === agentId);
              return `/chats/${encodeURIComponent(agent ? agentRouteRef(agent) : agentId)}`;
            },
            send: async (thread, comment) => {
              const agentId = comment.askedAgentId!;
              setLastAgentId(agentId);
              attemptedCommentIds.current.add(comment.id);
              const setUnsent = (isUnsent: boolean) => setUnsentCommentIds((current) => {
                const next = new Set([...current].filter((id) => id !== comment.id));
                return isUnsent ? next.add(comment.id) : next;
              });
              setUnsent(false);
              try {
                await sendToAgentChat({
                  agentId,
                  body: buildDocumentMessage(comment.body, threadQuote(thread)),
                  clientRequestId: comment.id,
                  pageContext: toMinichatPageContextPayload({
                    kind: "document",
                    kindLabel: "Document",
                    entityTitle: title,
                    entityId: latest.current.context.entityId,
                    documentCommentId: comment.id,
                    pageUrl: `${linkPathname ?? window.location.pathname}${buildDocumentAnnotationHash({ documentKey, threadId: thread.id, commentId: null })}`,
                    params: [
                      ...latest.current.context.params,
                      { label: "Document", value: documentKey, mono: true },
                    ],
                  }),
                });
              } catch {
                setUnsent(true);
              }
              void queryClient.invalidateQueries({ queryKey });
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
    changesOwnThreadsOnly,
    canAccept,
    canSuggest,
    copyLink,
    currentUser,
    defaultAgentId,
    documentKey,
    linkPathname,
    lastAgentId,
    queryClient,
    queryKey,
    sendToAgentChat,
    target,
    threads,
    title,
    unsentCommentIds,
    toggleReaction.mutate,
    updateStatus.mutateAsync,
    updateThreads,
    userProfileMap,
  ]);

  const { askAgent } = review;
  useEffect(() => {
    if (!askAgent || !currentUser.id) return;
    for (const thread of threads ?? []) {
      for (const { comment, state } of openQuestions(thread)) {
        if (state !== "unsent" || comment.authorUserId !== currentUser.id || attemptedCommentIds.current.has(comment.id)) continue;
        if (Date.now() - new Date(comment.createdAt).getTime() < AUTOMATIC_SEND_MS) void askAgent.send(thread, comment);
      }
    }
  }, [askAgent, currentUser.id, threads]);

  return review;
}

import { useCallback, useMemo, useRef } from "react";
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
import { issuesApi } from "@/api/issues";
import { useCopyAnnotationLink } from "@/components/DocumentAnnotationPanel";
import type { DocumentReviewController } from "@/components/document-editor/review/types";
import { useDocumentAnnotationMutations } from "@/hooks/useDocumentAnnotationMutations";
import { isAgentTaskTarget, type CompanyUserProfile } from "@/lib/company-members";
import { buildDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { documentAnnotationsQuery } from "@/lib/document-annotations-query";
import { queryKeys } from "@/lib/queryKeys";

const MAX_QUOTE_LENGTH = 600;

type ReviewAgent = Pick<Agent, "id" | "name"> & Partial<Pick<Agent, "icon" | "appearance">>;

function quoteLines(quote: string): string {
  const text = quote.length > MAX_QUOTE_LENGTH ? `${quote.slice(0, MAX_QUOTE_LENGTH).trimEnd()}…` : quote;
  return text.split("\n").map((line) => `> ${line}`).join("\n");
}

export function buildDocumentQuestion({
  agent,
  body,
  quote,
  title,
  href,
  isOpenTask,
}: {
  agent: { id: string; name: string; icon?: string | null };
  body: string;
  quote: string | null;
  title: string;
  href: string;
  isOpenTask: boolean;
}): string {
  const label = title.replace(/[[\]\\]/g, "\\$&");
  return [
    `[@${agent.name}](${buildAgentMentionHref(agent.id, agent.icon ?? null)}) ${body}`,
    ...(quote ? [quoteLines(quote)] : []),
    `Asked in a comment on [${label}](${href}). Reply in that comment, and ask anything back there too. In the task chat, only say that you replied.`,
    ...(isOpenTask ? ["Answering this does not finish the task, so do not mark the task as done."] : []),
  ].join("\n\n");
}

export function useIssueDocumentReview({
  issueId,
  documentKey,
  title,
  getDocument,
  agents,
  agentMap,
  userProfileMap,
  defaultAgentId,
  isOpenTask,
  linkPathname,
  acceptSuggestions,
}: {
  issueId: string;
  documentKey: string;
  title: string;
  getDocument: () => Pick<IssueDocument, "latestRevisionId" | "latestRevisionNumber">;
  agents: readonly Agent[];
  agentMap?: ReadonlyMap<string, ReviewAgent>;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile>;
  defaultAgentId: string | null;
  isOpenTask: boolean;
  linkPathname?: string;
  acceptSuggestions?: (suggestions: AcceptedDocumentSuggestion[], markdown: string) => Promise<boolean>;
}): DocumentReviewController {
  const queryClient = useQueryClient();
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
            agents: askableAgents.map((agent) => ({ id: agent.id, name: agent.name, agent })),
            defaultAgentId,
            send: async ({ agentId, threadId, body, quote }) => {
              const agent = askableAgents.find(({ id }) => id === agentId);
              if (!agent) throw new Error("This agent can't take new work.");
              const hash = buildDocumentAnnotationHash({ documentKey, threadId, commentId: null });
              await issuesApi.addComment(issueId, buildDocumentQuestion({
                agent,
                body,
                quote,
                title,
                href: `${linkPathname ?? window.location.pathname}${hash}`,
                isOpenTask,
              }));
              void queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueId) });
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
    queryClient,
    target,
    isOpenTask,
    threads,
    title,
    toggleReaction.mutate,
    updateStatus.mutateAsync,
    updateThreads,
    userProfileMap,
  ]);
}
